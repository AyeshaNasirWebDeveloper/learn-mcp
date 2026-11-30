// Secrets are not in wrangler.jsonc, so `wrangler types` cannot see them.
// We declare them here so TypeScript knows env.BETTER_AUTH_SECRET exists.
// The value itself comes from `wrangler secret put` (production) or .dev.vars (local).
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
