// Secrets set with `wrangler secret put` (and .dev.vars locally) are not part of
// the generated bindings, so they are declared here. `wrangler types` regenerates
// worker-configuration.d.ts but leaves this file alone.
//
// Both names are augmented: the generated file exposes the global `Env` and the
// `Cloudflare.Env` namespace, and the code uses either.
interface Env {
  /** Better Auth signing and encryption secret. */
  BETTER_AUTH_SECRET: string;
  /** HMAC-SHA256 key (at least 32 bytes) that seals confirmation state for consequential tools. */
  CONFIRMATION_HMAC_SECRET: string;
}

declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    CONFIRMATION_HMAC_SECRET: string;
  }
}
