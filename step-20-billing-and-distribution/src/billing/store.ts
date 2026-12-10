// Step 20: the billing store, as an interface. Two implementations:
//   - neon-store.ts: the production store. Company rows live in Neon under
//     row-level security; the webhook reaches them only through the step 6/7
//     tenant helper after a narrow lookup.
//   - memory-store.ts: an in-memory store for the Vitest runs (BILLING_STORE=test),
//     so the billing rules can be tested without a database.
// The rules (who may upgrade, which event may change a plan) live in the
// handlers, not in either store, so both stores must answer the same way.
import type { TenantContext } from "../tenant";
import type { PaidPlanId, Plan, PlanId } from "./plans";

export type ApplyOutcome = "applied" | "duplicate" | "stale";

/** One verified Stripe event's effect on ONE company's plan. */
export type PlanChange = {
  orgId: string;
  eventId: string;
  /** Unix seconds from Stripe. An event older than the one already applied changes nothing. */
  created: number;
  planId: PlanId;
  subscriptionId: string | null;
  customerId: string | null;
};

export interface BillingStore {
  /** True when the company's paid plan ended (it is on Free) because of an event at or after `sinceSeconds`. */
  cancelledSince(orgId: string, sinceSeconds: number): Promise<boolean>;
  /** The company's current plan and its limits. A company with no row is on Free. */
  planOf(ctx: TenantContext): Promise<Plan>;
  /** Remembers the Checkout session for this company (and the plan it buys), before the user pays. */
  recordCheckout(ctx: TenantContext, planId: PaidPlanId, sessionId: string): Promise<void>;
  /** The company that owns this Checkout session, or null. Used only by the webhook. */
  companyForSession(sessionId: string): Promise<string | null>;
  /** The plan a Checkout session was created to buy, read under that company's tenant context. */
  planForSession(orgId: string, sessionId: string): Promise<PaidPlanId | null>;
  /** The company that owns this Stripe subscription, or null. Used only by the webhook. */
  companyForSubscription(subscriptionId: string): Promise<string | null>;
  /**
   * Records the event and, if it is newer than the company's last applied change,
   * changes the plan. The event insert and the plan change are ONE transaction,
   * so a repeat is never applied twice and a crash never records a half change.
   */
  applyEvent(change: PlanChange): Promise<ApplyOutcome>;
}
