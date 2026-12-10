// Step 20: the two billing tools.
//
//   get_my_plan   anyone in the company: plan, this month's usage, the limit,
//                 when it resets, and (only where promotion is allowed) how to upgrade.
//   upgrade_plan  admins only: creates a Stripe Checkout session for THIS
//                 company on the server and sends the person to Stripe's page
//                 with a URL-mode elicitation. Card details never pass through
//                 the chat, a form or a widget. The plan changes ONLY when the
//                 verified Stripe webhook says so; this tool never changes it.
//
// Neither tool is counted against the limit (billing/gate.ts), so a company
// that reached its limit can still see why and still upgrade.
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auditToolCall } from "../audit";
import { CONFIRMATION_TTL_SECONDS, confirmationBinding } from "../confirmations";
import type { TenantContext } from "../tenant";
import { requireToolScopes } from "../tool-scopes";
import { billingStore, stripePrices, upgradePromotionOn } from "./config";
import { getMyPlanOutputSchema } from "./schemas";
import { WIDGETS, widgetMeta } from "../ui/widgets";
import { billingPeriod, PLANS, periodResetsAt, type PaidPlanId } from "./plans";
import { BillingConfigError, createCheckoutSession, requireTestKey } from "./stripe";
import { meterFor } from "./usage-client";

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export const upgradePlanInputSchema = z.strictObject({
  plan: z.enum(["pro", "team"]).describe('The plan to buy: "pro" or "team".'),
});

export const upgradePlanOutputSchema = z.object({
  plan: z.enum(["pro", "team"]),
  checkout_url: z.string().nullable().describe("Stripe Checkout page to open in a browser (null on the retry after it was opened)."),
  plan_changes_after: z.literal("stripe_webhook"),
});

type UpgradeState = { orgId: string; userId: string; tool: "upgrade_plan"; plan: PaidPlanId };

function supportsUrlElicitation(mcp: ServerContext): boolean {
  const envelope = mcp.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { url?: unknown } } | undefined;
  return capabilities?.elicitation?.url != null;
}

/** The deps the tools need. Production passes the write limit; tests may pass a fake Stripe fetch. */
export type BillingToolDeps = {
  /** The step 11 per-user write limit: it also caps how many Checkout sessions one person can create. */
  checkWriteLimit: (ctx: TenantContext, tool: string) => Promise<CallToolResult | null>;
  fetchImpl?: typeof fetch;
};

export function registerBillingTools(server: McpServer, ctx: TenantContext, deps: BillingToolDeps): void {
  server.registerTool(
    "get_my_plan",
    {
      title: "Get my plan and usage",
      description:
        "Show YOUR company's plan, how many tool calls it has used this month, its monthly limit and when the count resets. Use it when a call was refused for the monthly limit, or when the user asks about their plan or usage. Never counts against the limit.",
      inputSchema: z.strictObject({}),
      outputSchema: getMyPlanOutputSchema,
      annotations: { title: "Get my plan and usage", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("get_my_plan"),
      // The plan and usage card. A host without MCP Apps shows the text instead.
      _meta: widgetMeta(WIDGETS.planStatus),
    },
    async () => {
      try {
        const now = new Date();
        const period = billingPeriod(now);
        const plan = await billingStore().planOf(ctx);
        const used = await meterFor(ctx).usage(period);
        const remaining = Math.max(0, plan.monthlyToolCalls - used);
        const promotion = upgradePromotionOn();
        const canGoHigher = plan.id === "free";
        let how: string | null = null;
        if (promotion && canGoHigher) {
          how =
            ctx.role === "admin"
              ? "Call upgrade_plan with plan pro or team. It opens Stripe Checkout in your browser; the plan changes when Stripe confirms the payment."
              : "Ask an admin of your company to upgrade (they can use upgrade_plan).";
        }
        const structured = {
          plan_id: plan.id,
          plan_name: plan.name,
          period,
          monthly_limit: plan.monthlyToolCalls,
          used,
          remaining,
          resets_at: periodResetsAt(now),
          upgrade: { available: promotion && canGoHigher, how },
        };
        const text =
          `Plan: ${plan.name}. Used ${used.toLocaleString("en-US")} of ${plan.monthlyToolCalls.toLocaleString("en-US")} tool calls in ${period} ` +
          `(${remaining.toLocaleString("en-US")} left); the count resets at ${structured.resets_at} UTC.` +
          (how ? ` ${how}` : "");
        auditToolCall(ctx, "get_my_plan", "ok");
        return { content: [{ type: "text", text }], structuredContent: structured };
      } catch (error) {
        console.error("tool failed", { tool: "get_my_plan", requestId: ctx.requestId, errorName: error instanceof Error ? error.name : typeof error });
        auditToolCall(ctx, "get_my_plan", "error");
        return toolError("The plan could not be read right now. Try again in a moment.");
      }
    },
  );

  // ChatGPT directory listing mode (UPGRADE_PROMOTION "off"): the upgrade tool is
  // not even listed, so nothing offers a purchase. Limits are still enforced.
  if (!upgradePromotionOn()) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company plan",
      description:
        'Admin only. Start an upgrade of YOUR company to the "pro" or "team" plan. The server creates a Stripe Checkout page (test mode) and asks the client to open it in the browser; payment happens only on Stripe\'s page, never in the chat. The plan changes when Stripe confirms the payment, so call get_my_plan afterwards to see it. Members who are not admins get a permission error.',
      inputSchema: upgradePlanInputSchema,
      outputSchema: upgradePlanOutputSchema,
      annotations: { title: "Upgrade the company plan", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      scopeChallenge: requireToolScopes("upgrade_plan"),
    },
    async (args, mcp) => {
      const wireState = mcp.mcpReq.requestState<string>();
      // The first call creates a Checkout session, so it uses the write limit.
      // The retry only verifies the sealed state and creates nothing.
      if (typeof wireState !== "string") {
        const limited = await deps.checkWriteLimit(ctx, "upgrade_plan");
        if (limited) return limited;
      }
      // The role was read from D1 for THIS request, never from the token or the arguments.
      if (ctx.role !== "admin") {
        auditToolCall(ctx, "upgrade_plan", "denied");
        return toolError("Forbidden (403): upgrade_plan is only for company admins, and your role is member. Ask an admin of your company to upgrade.");
      }
      const secret = env.CONFIRMATION_HMAC_SECRET;
      if (typeof secret !== "string" || new TextEncoder().encode(secret).byteLength < 32) {
        auditToolCall(ctx, "upgrade_plan", "error");
        return toolError("Upgrades are not configured on this server (no state-sealing key), so nothing was started.");
      }
      const codec = createRequestStateCodec<UpgradeState>({
        key: secret,
        ttlSeconds: CONFIRMATION_TTL_SECONDS,
        bind: () => confirmationBinding(ctx, "upgrade_plan", args),
      });

      // ---------- retry after the browser page was opened ----------
      if (typeof wireState === "string") {
        let state: UpgradeState | null = null;
        try {
          state = await codec.verify(wireState, mcp);
        } catch {
          state = null;
        }
        if (state === null || state.orgId !== ctx.orgId || state.userId !== ctx.userId || state.tool !== "upgrade_plan" || state.plan !== args.plan) {
          auditToolCall(ctx, "upgrade_plan", "denied");
          return toolError("This upgrade state is not valid: it may have expired, been changed, or belong to another person or company. Nothing was started. Call upgrade_plan again.");
        }
        const answer = inputResponse(mcp.mcpReq.inputResponses, "checkout");
        if (answer.kind !== "elicit" || answer.action !== "accept") {
          auditToolCall(ctx, "upgrade_plan", "denied");
          return toolError("The Checkout page was not opened, so nothing was bought and the plan is unchanged.");
        }
        auditToolCall(ctx, "upgrade_plan", "ok");
        return {
          content: [
            {
              type: "text",
              text: `Stripe Checkout for the ${PLANS[args.plan].name} plan was opened in the browser. The plan changes only when Stripe confirms the payment; call get_my_plan to check.`,
            },
          ],
          structuredContent: { plan: args.plan, checkout_url: null, plan_changes_after: "stripe_webhook" },
        };
      }

      // ---------- first call: create the Checkout session ----------
      try {
        const current = await billingStore().planOf(ctx);
        // Only Free can buy through Checkout. A second Checkout on a paid plan
        // would start a SECOND subscription and bill the company twice.
        if (current.id !== "free") {
          auditToolCall(ctx, "upgrade_plan", "denied");
          return toolError(`Your company already has a ${current.name} subscription. Changing it is done on the existing Stripe subscription (not available in this app yet), so no new Checkout was started.`);
        }
        const priceId = stripePrices()[args.plan];
        if (!priceId) throw new BillingConfigError(`No Stripe test price is configured for the ${args.plan} plan.`);
        const secretKey = requireTestKey(env.STRIPE_SECRET_KEY);
        const base = env.BETTER_AUTH_URL.replace(/\/+$/, "");
        const session = await createCheckoutSession(
          { secretKey, priceId, successUrl: `${base}/billing/done`, cancelUrl: `${base}/billing/cancelled` },
          deps.fetchImpl,
        );
        // Recorded against the VERIFIED company before the person pays; the
        // webhook finds the company from this record only.
        await billingStore().recordCheckout(ctx, args.plan, session.id);
        auditToolCall(ctx, "upgrade_plan", "ok");

        const message = `Open Stripe Checkout to buy the ${PLANS[args.plan].name} plan ($${PLANS[args.plan].priceUsdMonthly}/month, Stripe TEST mode). Payment happens on Stripe's page; your plan changes when Stripe confirms it.`;
        if (supportsUrlElicitation(mcp)) {
          const token = await codec.mint({ orgId: ctx.orgId, userId: ctx.userId, tool: "upgrade_plan", plan: args.plan }, mcp);
          return inputRequired({
            requestState: token,
            inputRequests: { checkout: inputRequired.elicitUrl({ message, url: session.url }) },
          });
        }
        // Fallback for clients without URL elicitation: the plain link, to open outside the chat.
        return {
          content: [{ type: "text", text: `${message}\n\nOpen this link in your browser: ${session.url}` }],
          structuredContent: { plan: args.plan, checkout_url: session.url, plan_changes_after: "stripe_webhook" },
        };
      } catch (error) {
        auditToolCall(ctx, "upgrade_plan", "error");
        if (error instanceof BillingConfigError) return toolError(`${error.message} Nothing was started. Ask the server administrator to finish the Stripe test-mode setup.`);
        console.error("tool failed", { tool: "upgrade_plan", requestId: ctx.requestId, errorName: error instanceof Error ? error.name : typeof error });
        return toolError("Stripe Checkout could not be started right now, so nothing was charged or changed. Try again in a moment.");
      }
    },
  );
}
