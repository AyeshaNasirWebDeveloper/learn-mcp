// Step 20: POST /stripe/webhook, wired to the real bindings.
//
// The body is read as TEXT exactly once and handed to the verifier unchanged:
// a signature is over the raw bytes, so parsing first would break it.
import { env } from "cloudflare:workers";
import { billingStore, stripePrices } from "./config";
import { handleStripeWebhook } from "./webhook";

/** Stripe events are a few kilobytes; anything far larger is refused unread. */
const MAX_BODY_BYTES = 256 * 1024;

const reply = (status: number, outcome: string): Response => Response.json({ outcome }, { status });

export async function stripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return reply(405, "method not allowed");
  const secret = env.STRIPE_WEBHOOK_SECRET;
  // Fail closed: without the signing secret no event can be verified, so none is accepted.
  if (!secret) return reply(503, "billing webhook not configured");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return reply(413, "body too large");

  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return reply(413, "body too large");

  try {
    const result = await handleStripeWebhook({
      rawBody,
      signatureHeader: request.headers.get("stripe-signature"),
      webhookSecret: secret,
      prices: stripePrices(),
      store: billingStore(),
    });
    // The outcome is logged (applied, duplicate, stale, ignored, rejected) with no ids.
    console.log("stripe webhook", { status: result.status, outcome: result.outcome });
    return reply(result.status, result.outcome);
  } catch (error) {
    // A store failure: 500 makes Stripe retry later. The event id was not
    // recorded (the transaction rolled back), so the retry is processed in full.
    console.error("stripe webhook failed", { errorName: error instanceof Error ? error.name : typeof error });
    return reply(500, "temporary failure; Stripe will retry");
  }
}

/**
 * Where Stripe sends the browser after Checkout. Static text only: reaching
 * this page proves nothing about payment, so it changes nothing. The plan
 * changes only through the signed webhook above.
 */
export function billingReturnPage(paid: boolean): Response {
  const message = paid
    ? "Checkout finished. Your plan updates when Stripe confirms the payment. Go back to your chat and ask for your plan."
    : "Checkout was cancelled. Nothing was charged and your plan is unchanged.";
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Stockroom billing</title><body><p>${message}</p></body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'", "cache-control": "no-store" },
  });
}
