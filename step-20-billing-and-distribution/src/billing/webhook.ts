// Step 20: the Stripe webhook handler. Pure logic over a BillingStore, so the
// same rules run in production (neon-store.ts) and in the tests (memory-store.ts).
//
// Order of checks, and why:
//   1. The signature is verified over the RAW body first. An unsigned or
//      tampered request never reaches the JSON parser or the store.
//   2. The company is found from a record WE stored (the Checkout session or
//      the subscription id), never from event metadata or any client input.
//      Metadata that names another company changes nothing.
//   3. The plan comes from OUR record of what was bought (or from the price id
//      on a subscription event that we know), never from anything the client sent.
//   4. The store applies the change atomically with the event id, so a repeat
//      is a no-op (idempotent) and an older event cannot undo a newer change.
//
// Responses: 400 for a bad or unverifiable request (Stripe does not retry a
// rejected signature usefully, so a 400 is the right answer), 200 for anything
// handled or deliberately ignored, 500 for a store failure (Stripe retries).
import { parseStripeEvent, planForPrice, verifyStripeSignature, type StripePrices } from "./stripe";
import type { ApplyOutcome, BillingStore, PlanChange } from "./store";
import type { PlanId } from "./plans";

export type WebhookResult = { status: number; outcome: string; applied?: ApplyOutcome };

export type WebhookInput = {
  rawBody: string;
  signatureHeader: string | null;
  webhookSecret: string;
  prices: StripePrices;
  store: BillingStore;
  nowSeconds?: number;
};

const ACTIVE_STATUSES = new Set(["active", "trialing", "past_due"]);
const ENDED_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"]);

function asText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function handleStripeWebhook(input: WebhookInput): Promise<WebhookResult> {
  const verified = await verifyStripeSignature(input.rawBody, input.signatureHeader, input.webhookSecret, input.nowSeconds);
  if (!verified) return { status: 400, outcome: "rejected: signature did not verify" };

  const event = parseStripeEvent(input.rawBody);
  if (event === null) return { status: 400, outcome: "rejected: not a Stripe event" };

  const change = await changeFor(event, input);
  if (change === null) return { status: 200, outcome: "ignored: no change for this event" };

  const applied = await input.store.applyEvent(change);
  return { status: 200, outcome: applied, applied };
}

/** Works out the plan change for an event, or null when it does not change a plan. */
async function changeFor(
  event: { id: string; type: string; created: number; data: { object: Record<string, unknown> } },
  input: WebhookInput,
): Promise<PlanChange | null> {
  const object = event.data.object;

  // A Checkout can complete before the money arrives (delayed payment methods).
  // Nothing is granted while it is unpaid; the async success event grants it.
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    if (object.payment_status === "unpaid") return null;
    const sessionId = asText(object.id);
    if (sessionId === null) return null;
    // Both lookups use OUR stored record. Metadata is never read here.
    const orgId = await input.store.companyForSession(sessionId);
    if (orgId === null) return null;
    const planId = await input.store.planForSession(orgId, sessionId);
    if (planId === null) return null;
    return {
      orgId,
      eventId: event.id,
      created: event.created,
      planId,
      subscriptionId: asText(object.subscription),
      customerId: asText(object.customer),
    };
  }

  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const subscriptionId = asText(object.id);
    if (subscriptionId === null) return null;
    const orgId = await input.store.companyForSubscription(subscriptionId);
    if (orgId === null) return null;
    const planId = planAfterSubscription(event.type, object, input.prices);
    if (planId === null) return null;
    return {
      orgId,
      eventId: event.id,
      created: event.created,
      planId,
      subscriptionId,
      customerId: asText(object.customer),
    };
  }

  return null;
}

/**
 * The plan a subscription gives the company. A cancelled, ended or deleted
 * subscription means Free. An active one means the plan of its price, and a
 * price we do not sell is ignored rather than guessed.
 */
function planAfterSubscription(type: string, object: Record<string, unknown>, prices: StripePrices): PlanId | null {
  const status = asText(object.status);
  if (type === "customer.subscription.deleted" || (status !== null && ENDED_STATUSES.has(status))) return "free";
  if (status === null || !ACTIVE_STATUSES.has(status)) return null;
  const items = object.items as { data?: { price?: { id?: unknown } }[] } | undefined;
  const priceId = items?.data?.[0]?.price?.id;
  return planForPrice(priceId, prices);
}
