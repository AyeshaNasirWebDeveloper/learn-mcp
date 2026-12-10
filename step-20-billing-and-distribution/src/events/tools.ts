// Step 16: the fallback tool and the subscription tools.
//
// list_recent_events is the fallback for clients without the Events extension:
// it returns the same events (newest first) for the caller's company only.
//
// The three subscription tools let a person set up a webhook from any client,
// including one that does not speak the extension yet. The protocol-level
// events/subscribe is in extension.ts; both use the same storage and checks.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toSafeError, type TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import type { WriteLimitCheck } from "../order-tools";
import { listRecentEvents } from "./service";
import { listRecentEventsInputSchema, listRecentEventsOutputSchema } from "./schemas";
import { deleteSubscriptionById, listSubscriptions, upsertWebhookSubscription } from "./subscriptions";
import { requireToolScopes } from "../tool-scopes";
import { confirmationTokenField, requireConfirmation } from "../confirmations";
import { auditToolCall } from "../audit";

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

const quote = (value: unknown): string => JSON.stringify(String(value));

/** A fresh Standard Webhooks secret (whsec_ + base64 of 32 random bytes). */
export function newWebhookSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `whsec_${btoa(binary)}`;
}

const subscribeInputSchema = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  event_type: z.enum(["order.created", "sales.threshold_reached", "all"]).default("all"),
  ttl_hours: z.number().int().min(1).max(24).default(24),
});
const subscribeOutputSchema = z.object({
  subscription_id: z.string(),
  event_type: z.string(),
  url: z.string(),
  secret: z.string(),
  refresh_before: z.string().nullable(),
});
const unsubscribeInputSchema = z.strictObject({ subscription_id: z.string().uuid(), confirmation_token: confirmationTokenField });
const unsubscribeOutputSchema = z.object({ removed: z.boolean() });
const listSubscriptionsOutputSchema = z.object({
  subscriptions: z.array(
    z.object({
      subscription_id: z.string(),
      event_type: z.string(),
      url: z.string(),
      refresh_before: z.string().nullable(),
    }),
  ),
});

export function registerEventTools(server: McpServer, identity: TenantContext, db: TenantDb, checkWriteLimit: WriteLimitCheck): void {
  server.registerTool(
    "list_recent_events",
    {
      title: "List recent events",
      description:
        "Fallback for clients without native MCP Events support. Lists recent business events for YOUR company, newest first: order.created (order id, date, customer name, total) and sales.threshold_reached (month, monthly sales, threshold). Every event has a unique event_id, so a client can ignore a copy it has already seen.",
      inputSchema: listRecentEventsInputSchema,
      outputSchema: listRecentEventsOutputSchema,
      annotations: { title: "List recent events", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("list_recent_events"),
    },
    async ({ limit, event_type }) => {
      try {
        const typeFilter = event_type === "all" ? null : event_type;
        const events = await listRecentEvents(db, identity.orgId, limit, typeFilter);
        const text =
          events.length === 0
            ? "No recent events found."
            : `${events.length} event(s):\n` +
              events.map((e) => `- [${e.event_type}] ID: ${e.event_id} at ${e.created_at} (status: ${e.status})`).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { events } };
      } catch (error) {
        const safe = toSafeError(error);
        return toolError(`${safe.message} Try again in a moment.`);
      }
    },
  );

  server.registerTool(
    "subscribe_to_events",
    {
      title: "Subscribe a webhook to events",
      description:
        "Register an https webhook for YOUR company that receives events as they happen. event_type is order.created, sales.threshold_reached, or all. The server generates and returns a signing secret (whsec_...); keep it, because every delivery is signed with it. Deliveries stop after refresh_before unless this tool is called again. Only https URLs on public hosts are accepted; local and private addresses are refused.",
      inputSchema: subscribeInputSchema,
      outputSchema: subscribeOutputSchema,
      annotations: { title: "Subscribe a webhook to events", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      scopeChallenge: requireToolScopes("subscribe_to_events"),
    },
    async ({ url, event_type, ttl_hours }) => {
      try {
        const limited = await checkWriteLimit(identity, "subscribe_to_events");
        if (limited) return limited;
        const secret = newWebhookSecret();
        const stored = await upsertWebhookSubscription(db, identity, event_type === "all" ? "*" : event_type, url, secret, ttl_hours * 3_600_000);
        const text = `Subscribed ${quote(stored.target_url)} to ${stored.event_type} events until ${stored.refresh_before}. Signing secret: ${secret} (store it; it is shown only here).`;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            subscription_id: stored.id,
            event_type: stored.event_type,
            url: stored.target_url,
            secret,
            refresh_before: stored.refresh_before,
          },
        };
      } catch (error) {
        return toolError(`${error instanceof Error ? error.message : "The subscription could not be saved."} Nothing was changed.`);
      }
    },
  );

  server.registerTool(
    "unsubscribe_from_events",
    {
      title: "Remove an event webhook",
      description: "Remove one of YOUR company's event webhook subscriptions by its subscription_id (from subscribe_to_events or list_event_subscriptions).",
      inputSchema: unsubscribeInputSchema,
      outputSchema: unsubscribeOutputSchema,
      annotations: { title: "Remove an event webhook", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("unsubscribe_from_events"),
    },
    async (args, mcpCtx) => {
      const { subscription_id } = args;
      const gate = await requireConfirmation(mcpCtx, identity, {
        tool: "unsubscribe_from_events",
        summary: `This removes event webhook ${subscription_id}. Your company stops receiving those events there immediately.`,
        phrase: subscription_id,
      }, args);
      if (gate.kind === "stopped") return gate.result;
      try {
        const limited = await checkWriteLimit(identity, "unsubscribe_from_events");
        if (limited) return limited;
        const removed = await deleteSubscriptionById(db, identity, subscription_id);
        return {
          content: [{ type: "text", text: removed ? "Subscription removed." : "No subscription with that id was found in your company." }],
          structuredContent: { removed },
        };
      } catch (error) {
        const safe = toSafeError(error);
        return toolError(`${safe.message} Try again in a moment.`);
      }
    },
  );

  server.registerTool(
    "list_event_subscriptions",
    {
      title: "List event webhook subscriptions",
      description: "List YOUR company's event webhook subscriptions: what each listens for, where it delivers, and when it must be refreshed. The signing secret is never returned.",
      inputSchema: z.strictObject({}),
      outputSchema: listSubscriptionsOutputSchema,
      annotations: { title: "List event webhook subscriptions", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("list_event_subscriptions"),
    },
    async () => {
      try {
        const subscriptions = await listSubscriptions(db, identity);
        const lines = subscriptions.map(
          (s) => `- ${s.id} | ${s.event_type} | ${quote(s.target_url)} | refresh before ${s.refresh_before ?? "no expiry"}`,
        );
        const text =
          subscriptions.length === 0
            ? "Your company has no event webhook subscriptions."
            : `${subscriptions.length} subscription(s):\n${lines.join("\n")}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            subscriptions: subscriptions.map((s) => ({
              subscription_id: s.id,
              event_type: s.event_type,
              url: s.target_url,
              refresh_before: s.refresh_before,
            })),
          },
        };
      } catch (error) {
        const safe = toSafeError(error);
        return toolError(`${safe.message} Try again in a moment.`);
      }
    },
  );
}
