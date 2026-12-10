// Step 20: the plan and usage check that runs before EVERY tool call.
//
// It runs in identity.ts, after the token, the membership and the argument
// checks and before the MCP handler, so no tool can be reached without it and
// no tool has to remember to call it. The model, the widget and the tool
// descriptions play no part in the decision.
//
// For each tools/call in the request:
//   1. the company's plan is read (Neon; never from the request);
//   2. the company's meter (Durable Object org:<orgId>) reserves the calls
//      atomically, or refuses ALL of them without counting any.
// get_my_plan and upgrade_plan are not counted, so a company that reached its
// limit can still see why and still upgrade.
import { billingPeriod, periodResetsAt, type Plan } from "./plans";
import type { ReserveResult } from "./usage-meter";

/** Tools that never count against the limit and are never refused by it. */
export const UNMETERED_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan"]);

/** The metered tools/call messages in a JSON-RPC body (one message or a batch). */
export function meteredCalls(body: unknown): { count: number; ids: unknown[]; batch: boolean } {
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const ids: unknown[] = [];
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    const { method, params, id } = message as { method?: unknown; params?: { name?: unknown }; id?: unknown };
    if (method !== "tools/call") continue;
    const name = typeof params?.name === "string" ? params.name : "";
    if (UNMETERED_TOOLS.has(name)) continue;
    ids.push(id ?? null);
  }
  return { count: ids.length, ids, batch };
}

export type MeterDeps = {
  planOf: () => Promise<Plan>;
  reserve: (limit: number, period: string, units: number) => Promise<ReserveResult>;
  /** Where an admin can upgrade, or null when upgrade promotion is turned off (ChatGPT listing). */
  upgradeHint: string | null;
  now?: Date;
};

export type MeterDecision =
  | { allowed: true }
  | { allowed: false; plan: Plan; used: number; resetsAt: string; message: string };

/** Decides whether `units` metered calls may run now. Fails closed if the plan or meter cannot be read. */
export async function meterCalls(units: number, deps: MeterDeps): Promise<MeterDecision> {
  if (units === 0) return { allowed: true };
  const now = deps.now ?? new Date();
  const plan = await deps.planOf();
  const result = await deps.reserve(plan.monthlyToolCalls, billingPeriod(now), units);
  if (result.allowed) return { allowed: true };
  const resetsAt = periodResetsAt(now);
  const upgrade = deps.upgradeHint ? ` ${deps.upgradeHint}` : "";
  const message =
    `Monthly limit reached: your company's ${plan.name} plan includes ${plan.monthlyToolCalls.toLocaleString("en-US")} tool calls per month, ` +
    `and ${result.used.toLocaleString("en-US")} have been used. Nothing was run by this call and it was not counted. ` +
    `The count resets at ${resetsAt} (UTC). get_my_plan still works meanwhile.${upgrade}`;
  return { allowed: false, plan, used: result.used, resetsAt, message };
}

/**
 * The JSON-RPC reply for a refused call: a normal tool RESULT with isError,
 * not a protocol error, so the model reads the message and can tell the user.
 */
export function limitReachedResponse(calls: { ids: unknown[]; batch: boolean }, message: string): Response {
  const reply = (id: unknown) => ({
    jsonrpc: "2.0",
    id: id ?? null,
    result: { isError: true, content: [{ type: "text", text: message }] },
  });
  // A batch gets one reply per refused call; a single request gets one object.
  return Response.json(calls.batch ? calls.ids.map(reply) : reply(calls.ids[0]));
}
