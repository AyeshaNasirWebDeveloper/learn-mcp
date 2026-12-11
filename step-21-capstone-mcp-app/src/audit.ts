// Step 16: structured audit log for tool calls.
//
// Logged fields: company (org id), who (user id), tool, time, outcome. Never secrets, never
// full personal data (no emails, names, tokens, payload contents), never raw args.
// The company is logged on every line so one company's activity can be filtered out
// (AGENTS.md: log fields start with the company).
import type { TenantContext } from "./tenant";

export type AuditOutcome = "ok" | "error" | "denied" | "rate_limited" | "cancelled";

export function auditToolCall(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  tool: string,
  outcome: AuditOutcome,
): void {
  // Structured, minimal, no secrets/personal data. orgId and userId are internal ids.
  console.info("audit.tool_call", {
    audit: "tool_call",
    time: new Date().toISOString(),
    requestId: ctx.requestId,
    orgId: ctx.orgId,
    userId: ctx.userId,
    tool,
    outcome,
  });
}

export function classifyToolError(text: string): AuditOutcome {
  if (text.includes("Rate limit reached")) return "rate_limited";
  if (text.startsWith("Cancelled:")) return "cancelled";
  if (text.startsWith("Forbidden (403)")) return "denied";
  return "error";
}

