// Step 20: the plan check, wired to the real bindings. identity.ts calls
// enforcePlan() for every /mcp request after the caller is verified and before
// the MCP handler runs. It returns null when the request may go on, or the
// Response that refuses it.
import type { TenantContext } from "../tenant";
import { auditToolCall } from "../audit";
import { billingStore, upgradeHint } from "./config";
import { limitReachedResponse, meterCalls, meteredCalls } from "./gate";
import { meterFor } from "./usage-client";

export async function enforcePlan(tenant: TenantContext, body: unknown): Promise<Response | null> {
  const calls = meteredCalls(body);
  if (calls.count === 0) return null;
  try {
    const decision = await meterCalls(calls.count, {
      planOf: () => billingStore().planOf(tenant),
      reserve: (limit, period, units) => meterFor(tenant).reserve(limit, period, units),
      upgradeHint: upgradeHint(),
    });
    if (decision.allowed) return null;
    // Only the request id is logged: no company or user id.
    console.warn("plan limit reached", { requestId: tenant.requestId, plan: decision.plan.id });
    auditToolCall(tenant, "plan_limit", "denied");
    return limitReachedResponse(calls, decision.message);
  } catch (error) {
    // Fail closed: a limit that disappears whenever its store is down is not a limit.
    console.error("plan check unavailable", {
      requestId: tenant.requestId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    auditToolCall(tenant, "plan_limit", "error");
    return limitReachedResponse(
      calls,
      "The plan check could not be completed, so this call was not run and not counted. Try again in a few seconds.",
    );
  }
}
