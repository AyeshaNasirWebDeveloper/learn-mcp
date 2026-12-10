// Step 20: an in-memory BillingStore for the Vitest runs ONLY.
//
// It is selected when the BILLING_STORE var is "test" (vitest.config.ts sets
// it; wrangler.jsonc never does, so a deployed Worker always uses Neon). It
// keeps the same rules as the Neon store: one row per company, the event id
// recorded with the change, and an older event never undoing a newer one.
import type { TenantContext } from "../tenant";
import { DEFAULT_PLAN, PLANS, type PaidPlanId, type Plan, type PlanId } from "./plans";
import type { ApplyOutcome, BillingStore, PlanChange } from "./store";

type CompanyRow = { planId: PlanId; subscriptionId: string | null; customerId: string | null; lastEventCreated: number | null };
type CheckoutRow = { orgId: string; userId: string; planId: PaidPlanId };

const companies = new Map<string, CompanyRow>();
const checkouts = new Map<string, CheckoutRow>();
const events = new Set<string>();

/** Test helper: start from an empty store. */
export function resetMemoryBilling(): void {
  companies.clear();
  checkouts.clear();
  events.clear();
}

/** Test helper: put a company on a plan directly (as an applied webhook would). */
export function setMemoryPlan(orgId: string, planId: PlanId, subscriptionId: string | null = null): void {
  companies.set(orgId, { planId, subscriptionId, customerId: null, lastEventCreated: null });
}

/** Test helper: read a company's stored row (null when it has none). */
export function memoryCompany(orgId: string): Readonly<CompanyRow> | null {
  return companies.get(orgId) ?? null;
}

export const memoryBillingStore: BillingStore = {
  async cancelledSince(orgId: string, sinceSeconds: number): Promise<boolean> {
    const row = companies.get(orgId);
    return row?.planId === "free" && row.lastEventCreated != null && row.lastEventCreated >= sinceSeconds;
  },

  async planOf(ctx: TenantContext): Promise<Plan> {
    return PLANS[companies.get(ctx.orgId)?.planId ?? DEFAULT_PLAN];
  },

  async recordCheckout(ctx: TenantContext, planId: PaidPlanId, sessionId: string): Promise<void> {
    checkouts.set(sessionId, { orgId: ctx.orgId, userId: ctx.userId, planId });
  },

  async companyForSession(sessionId: string): Promise<string | null> {
    return checkouts.get(sessionId)?.orgId ?? null;
  },

  async planForSession(orgId: string, sessionId: string): Promise<PaidPlanId | null> {
    const row = checkouts.get(sessionId);
    return row && row.orgId === orgId ? row.planId : null;
  },

  async companyForSubscription(subscriptionId: string): Promise<string | null> {
    for (const [orgId, row] of companies) if (row.subscriptionId === subscriptionId) return orgId;
    return null;
  },

  async applyEvent(change: PlanChange): Promise<ApplyOutcome> {
    if (events.has(change.eventId)) return "duplicate";
    events.add(change.eventId);
    const current = companies.get(change.orgId);
    if (current?.lastEventCreated != null && current.lastEventCreated > change.created) return "stale";
    companies.set(change.orgId, {
      planId: change.planId,
      subscriptionId: change.subscriptionId,
      customerId: change.customerId ?? current?.customerId ?? null,
      lastEventCreated: change.created,
    });
    return "applied";
  },
};
