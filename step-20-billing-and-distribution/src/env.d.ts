// Step 16: secrets set with `wrangler secret put` (and the test/dev binding in
// vitest.config.ts and .dev.vars) are not part of the generated bindings, so
// they are added here. `wrangler types` regenerates worker-configuration.d.ts
// but leaves this file alone.
//
// Step 18: BETTER_AUTH_SECRET moved out of wrangler.jsonc "vars" (a var is
// committed in plain text and shown in the dashboard), so it is a secret now
// and is typed here like CONFIRMATION_HMAC_SECRET.
//
// Step 20: the two Stripe secrets are added the same way.
//
// Both names are augmented: the generated file exposes the global `Env` and the
// `Cloudflare.Env` namespace, and code (and tests) use either.
interface Env {
  /** Better Auth signing/encryption secret (set with `wrangler secret put`). */
  BETTER_AUTH_SECRET: string;
  /** HMAC-SHA256 key (at least 32 bytes) that seals confirmation state. */
  CONFIRMATION_HMAC_SECRET: string;
  /** Step 20: Stripe TEST secret key (sk_test_...). Optional: billing refuses to start a Checkout without it. */
  STRIPE_SECRET_KEY?: string;
  /** Step 20: the webhook endpoint's signing secret (whsec_...). Optional: the webhook refuses every event without it. */
  STRIPE_WEBHOOK_SECRET?: string;
}

declare namespace Cloudflare {
  interface Env {
    /** Better Auth signing/encryption secret (set with `wrangler secret put`). */
    BETTER_AUTH_SECRET: string;
    /** HMAC-SHA256 key (at least 32 bytes) that seals confirmation state. */
    CONFIRMATION_HMAC_SECRET: string;
    /** Step 20: Stripe TEST secret key (sk_test_...). Optional: billing refuses to start a Checkout without it. */
    STRIPE_SECRET_KEY?: string;
    /** Step 20: the webhook endpoint's signing secret (whsec_...). Optional: the webhook refuses every event without it. */
    STRIPE_WEBHOOK_SECRET?: string;
  }
}
