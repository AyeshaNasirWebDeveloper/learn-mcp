// Step 16: secrets set with `wrangler secret put` (and the test/dev binding in
// vitest.config.ts and .dev.vars) are not part of the generated bindings, so
// they are added here. `wrangler types` regenerates worker-configuration.d.ts
// but leaves this file alone.
//
// Both names are augmented: the generated file exposes the global `Env` and the
// `Cloudflare.Env` namespace, and code (and tests) use either.
interface Env {
  /** HMAC-SHA256 key (at least 32 bytes) that seals confirmation state. */
  CONFIRMATION_HMAC_SECRET: string;
  /** Signs cookies and the OAuth query. Wrangler secret; never in code or git. */
  BETTER_AUTH_SECRET: string;
}

declare namespace Cloudflare {
  interface Env {
    /** HMAC-SHA256 key (at least 32 bytes) that seals confirmation state. */
    CONFIRMATION_HMAC_SECRET: string;
    /** Signs cookies and the OAuth query. Wrangler secret; never in code or git. */
    BETTER_AUTH_SECRET: string;
  }
}
