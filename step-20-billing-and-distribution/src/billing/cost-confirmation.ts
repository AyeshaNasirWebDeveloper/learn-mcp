// Step 20: ask before an operation that uses a large share of the month's calls.
//
// A bulk import is charged 1 call per 10 rows (the call itself is one of them,
// counted by the gate). When the cost is at least CONFIRM_SHARE of the plan's
// monthly limit, the person must confirm first, through the step 16 helper:
// a form that states the cost (or the two-call fallback), sealed to this
// company, user, tool, arguments and an expiry. Nothing about payment is ever
// asked for. On top of the seal, each confirmation is accepted only ONCE.
import type { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { CONFIRMATION_TTL_SECONDS, requireConfirmation } from "../confirmations";
import type { TenantContext } from "../tenant";
import { billingStore } from "./config";
import { billingPeriod, periodResetsAt } from "./plans";
import { meterFor } from "./usage-client";

export const ROWS_PER_CALL = 10;
export const CONFIRM_SHARE = 0.1;

export function importCallCost(rows: number): number {
  return Math.max(1, Math.ceil(rows / ROWS_PER_CALL));
}

const stopped = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Confirms (when the share is large) and then charges the extra calls. Returns
 * null when the operation may run, or the result to return instead. Nothing is
 * charged beyond the gate's one call unless the operation is allowed to run.
 */
export async function chargeCostlyOperation(
  mcp: ServerContext,
  ctx: TenantContext,
  input: { tool: string; cost: number; what: string; args: Record<string, unknown> },
): Promise<CallToolResult | InputRequiredResult | null> {
  const plan = await billingStore().planOf(ctx);
  const now = new Date();
  const period = billingPeriod(now);
  const meter = meterFor(ctx);

  if (input.cost >= plan.monthlyToolCalls * CONFIRM_SHARE) {
    const used = await meter.usage(period);
    const percent = Math.round((input.cost / plan.monthlyToolCalls) * 100);
    const gate = await requireConfirmation(
      mcp,
      ctx,
      {
        tool: input.tool,
        summary:
          `${input.what} will use about ${input.cost} of your company's ${plan.monthlyToolCalls.toLocaleString("en-US")} ` +
          `monthly calls (${percent}% of the ${plan.name} plan). ${used.toLocaleString("en-US")} are already used this month.`,
        phrase: input.tool,
      },
      input.args,
    );
    if (gate.kind === "stopped") return gate.result;

    const token = mcp.mcpReq.requestState<string>() ?? input.args.confirmation_token;
    if (typeof token !== "string" || !(await meter.useOnce(await sha256Hex(token), CONFIRMATION_TTL_SECONDS * 1000))) {
      return stopped(`That confirmation was already used, so nothing was run. Call ${input.tool} again to confirm a new one.`);
    }
  }

  const extra = input.cost - 1; // the gate already counted this call
  if (extra > 0) {
    const reserved = await meter.reserve(plan.monthlyToolCalls, period, extra);
    if (!reserved.allowed) {
      return stopped(
        `Not enough calls left this month: ${input.what.toLowerCase()} needs ${input.cost}, and ${reserved.used} of ` +
          `${plan.monthlyToolCalls} are used. Nothing was run. The count resets at ${periodResetsAt(now)} (UTC).`,
      );
    }
  }
  return null;
}
