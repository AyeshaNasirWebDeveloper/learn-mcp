// Step 20: the production BillingStore, on Neon (migration 0016).
//
// Every company read and write goes through billingDbFor(orgId), which sets
// app.tenant_id in the transaction, so forced row-level security applies. The
// only query without a tenant is the narrow webhook lookup
// (companyForBillingRecord), which returns a company id and nothing else.
import { billingDbFor, companyForBillingRecord } from "../tenant-router";
import type { TenantContext } from "../tenant";
import { DEFAULT_PLAN, isPaidPlanId, isPlanId, type PaidPlanId, type Plan } from "./plans";
import type { ApplyOutcome, BillingStore, PlanChange } from "./store";

function planFromRow(row: Record<string, unknown>): Plan {
  const id = row.plan_id;
  if (!isPlanId(id)) throw new Error("billing_plans has a row this server does not know");
  return {
    id,
    name: String(row.name),
    monthlyToolCalls: Number(row.monthly_tool_calls),
    priceUsdMonthly: Number(row.price_usd_monthly),
  };
}

export const neonBillingStore: BillingStore = {
  async cancelledSince(orgId: string, sinceSeconds: number): Promise<boolean> {
    const [rows] = await billingDbFor(orgId).read([
      {
        text: "SELECT 1 FROM public.company_billing WHERE org_id = $1 AND plan_id = 'free' AND plan_event_created >= $2",
        params: [orgId, sinceSeconds],
      },
    ]);
    return (rows?.length ?? 0) > 0;
  },

  async planOf(ctx: TenantContext): Promise<Plan> {
    const [current, plans] = await billingDbFor(ctx.orgId).read([
      // Row-level security already limits this to the caller's company.
      { text: "SELECT plan_id FROM public.company_billing WHERE org_id = $1", params: [ctx.orgId] },
      { text: "SELECT plan_id, name, monthly_tool_calls, price_usd_monthly FROM public.billing_plans", params: [] },
    ]);
    const planId = current?.[0]?.plan_id ?? DEFAULT_PLAN;
    const row = plans?.find((plan) => plan.plan_id === planId);
    // Fail closed: a missing price list means billing is not set up, never "unlimited".
    if (!row) throw new Error("billing_plans is missing the company's plan");
    return planFromRow(row);
  },

  async recordCheckout(ctx: TenantContext, planId: PaidPlanId, sessionId: string): Promise<void> {
    await billingDbFor(ctx.orgId).write((query) =>
      query("INSERT INTO public.billing_checkout (session_id, org_id, user_id, plan_id) VALUES ($1, $2, $3, $4)", [
        sessionId,
        ctx.orgId,
        ctx.userId,
        planId,
      ]),
    );
  },

  companyForSession: (sessionId) => companyForBillingRecord("session", sessionId),

  async planForSession(orgId: string, sessionId: string): Promise<PaidPlanId | null> {
    const [rows] = await billingDbFor(orgId).read([
      { text: "SELECT plan_id FROM public.billing_checkout WHERE session_id = $1", params: [sessionId] },
    ]);
    const planId = rows?.[0]?.plan_id;
    return isPaidPlanId(planId) ? planId : null;
  },

  companyForSubscription: (subscriptionId) => companyForBillingRecord("subscription", subscriptionId),

  async applyEvent(change: PlanChange): Promise<ApplyOutcome> {
    return billingDbFor(change.orgId).write(async (query) => {
      // 1. Claim the event id. A second delivery, even at the same moment, hits
      //    the primary key and changes nothing.
      const claimed = await query(
        `INSERT INTO public.stripe_events (event_id, org_id, event_type, outcome)
         VALUES ($1, $2, 'plan_change', 'applied')
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [change.eventId, change.orgId],
      );
      if (claimed.length === 0) return "duplicate";

      // 2. Change the plan only if this event is not older than the last one applied.
      const updated = await query(
        `INSERT INTO public.company_billing
           (org_id, plan_id, stripe_customer_id, stripe_subscription_id, plan_event_created)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, public.company_billing.stripe_customer_id),
           stripe_subscription_id = EXCLUDED.stripe_subscription_id,
           plan_event_created = EXCLUDED.plan_event_created,
           updated_at = now()
         WHERE public.company_billing.plan_event_created IS NULL
            OR public.company_billing.plan_event_created <= EXCLUDED.plan_event_created
         RETURNING org_id`,
        [change.orgId, change.planId, change.customerId, change.subscriptionId, change.created],
      );
      if (updated.length > 0) return "applied";

      await query("UPDATE public.stripe_events SET outcome = 'stale' WHERE event_id = $1", [change.eventId]);
      return "stale";
    });
  },
};
