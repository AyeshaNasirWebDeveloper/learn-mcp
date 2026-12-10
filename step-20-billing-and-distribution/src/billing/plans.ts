// Step 20: the plans, in one module with no Workers imports so the tests and
// the schemas can use it.
//
// The limits are assumptions, written down so they can be challenged (see
// NOTES.md "Plan limits and design rationale"). Each tool call costs a Worker
// request, some CPU time and one or a few Neon queries. At the published
// Cloudflare and Neon rates that is a small fraction of a cent per call, so the
// limits are set by what a company can reasonably use, and the price covers the
// payment fee and the support that comes with it. Re-check them against the
// real bills before any live launch.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export type Plan = {
  id: PlanId;
  name: string;
  /** Tool calls per company per UTC calendar month (every tools/call counts once). */
  monthlyToolCalls: number;
  /** Price in US dollars per month, shown to the user. Test-mode Stripe prices mirror it. */
  priceUsdMonthly: number;
};

export const PLANS: Readonly<Record<PlanId, Plan>> = Object.freeze({
  free: { id: "free", name: "Free", monthlyToolCalls: 300, priceUsdMonthly: 0 },
  pro: { id: "pro", name: "Pro", monthlyToolCalls: 10_000, priceUsdMonthly: 29 },
  team: { id: "team", name: "Team", monthlyToolCalls: 100_000, priceUsdMonthly: 99 },
});

/** Paid plans only: the ones a Checkout session can buy. */
export const PAID_PLAN_IDS = ["pro", "team"] as const satisfies readonly PlanId[];
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

export function isPaidPlanId(value: unknown): value is PaidPlanId {
  return typeof value === "string" && (PAID_PLAN_IDS as readonly string[]).includes(value);
}

/** A company with no plan row is on Free. */
export const DEFAULT_PLAN: PlanId = "free";

/** The UTC calendar month, "YYYY-MM". Usage counts reset at the start of each one. */
export function billingPeriod(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** When the current billing period ends (the first instant of the next UTC month). */
export function periodResetsAt(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

/** Why queued work stops when the plan is cancelled before it runs (shown in import and report status). */
export const PLAN_CANCELLED_REASON =
  "The company's paid plan was cancelled after this work was queued, so it was stopped and nothing more was written.";
