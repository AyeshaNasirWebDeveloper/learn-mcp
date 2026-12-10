// Step 20: Stripe in TEST MODE only, with no Stripe SDK (the REST API and the
// signature scheme are small enough to show in full, which is the point of
// this bootcamp). Two jobs:
//
//   1. verifyStripeSignature: proves a webhook really came from Stripe. It is
//      computed over the RAW request body, byte for byte, before any JSON
//      parsing, because re-serialised JSON would not match the signature.
//   2. createCheckoutSession: asks Stripe for a hosted Checkout page for ONE
//      plan. Card details are typed on Stripe's page, never in the chat.
//
// Test mode is enforced in code: a live key (sk_live_...) is refused, so no
// configuration mistake can create a real charge from this Worker.
import type { PaidPlanId } from "./plans";

const STRIPE_API = "https://api.stripe.com/v1";
/** Stripe rejects a signed webhook older than this (replay protection). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

const encoder = new TextEncoder();

function hexOf(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Compares two strings in time that depends only on their length, not on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Checks a Stripe-Signature header ("t=<unix>,v1=<hex>[,v1=...]") against the
 * raw body with the endpoint's signing secret. Returns false for any problem:
 * a missing header, a bad or old timestamp, or no matching signature.
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  toleranceSeconds: number = WEBHOOK_TOLERANCE_SECONDS,
): Promise<boolean> {
  if (!header || !secret) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.split("=", 2);
    if (key === "t" && value !== undefined) timestamp = Number(value);
    if (key === "v1" && value !== undefined) signatures.push(value);
  }
  if (timestamp === null || !Number.isInteger(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;

  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${rawBody}`));
  const expected = hexOf(mac);
  // Every v1 entry is checked in constant time; any match is enough.
  return signatures.some((signature) => sameText(signature, expected));
}

/** The price ids of the paid plans, from wrangler vars (ids are not secrets). */
export type StripePrices = Record<PaidPlanId, string>;

/** Which plan a Stripe price belongs to, or null for a price we do not sell. */
export function planForPrice(priceId: unknown, prices: StripePrices): PaidPlanId | null {
  if (typeof priceId !== "string" || priceId.length === 0) return null;
  if (priceId === prices.pro) return "pro";
  if (priceId === prices.team) return "team";
  return null;
}

/** Refuses anything that is not a test key. Returns the key or throws. */
export function requireTestKey(secretKey: string | undefined): string {
  if (!secretKey || !secretKey.startsWith("sk_test_")) {
    throw new BillingConfigError("Stripe is not configured in test mode (the secret key must start with sk_test_).");
  }
  return secretKey;
}

export class BillingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillingConfigError";
  }
}

export type CheckoutSession = { id: string; url: string };

/**
 * Creates a subscription Checkout Session for ONE paid plan. The company is NOT
 * sent to Stripe as metadata: the server stores the session id against the
 * company itself (billing_checkout), and the webhook trusts only that record.
 */
export async function createCheckoutSession(
  input: { secretKey: string; priceId: string; successUrl: string; cancelUrl: string },
  fetchImpl: typeof fetch = fetch,
): Promise<CheckoutSession> {
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": input.priceId,
    "line_items[0][quantity]": "1",
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
  });
  const response = await fetchImpl(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${requireTestKey(input.secretKey)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  if (!response.ok) throw new Error(`Stripe refused to create a Checkout session (HTTP ${response.status}).`);
  const session = (await response.json()) as { id?: unknown; url?: unknown };
  if (typeof session.id !== "string" || typeof session.url !== "string") {
    throw new Error("Stripe returned a Checkout session without an id or URL.");
  }
  return { id: session.id, url: session.url };
}

// ---------- the events we act on ----------

export type StripeEvent = {
  id: string;
  type: string;
  /** Unix seconds: when Stripe created the event. Used to ignore older events. */
  created: number;
  data: { object: Record<string, unknown> };
};

/** Parses the verified body. Returns null for anything that is not an event. */
export function parseStripeEvent(rawBody: string): StripeEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (json === null || typeof json !== "object") return null;
  const event = json as Partial<StripeEvent>;
  if (typeof event.id !== "string" || typeof event.type !== "string" || typeof event.created !== "number") return null;
  const object = event.data?.object;
  if (object === null || typeof object !== "object") return null;
  return { id: event.id, type: event.type, created: event.created, data: { object: object as Record<string, unknown> } };
}
