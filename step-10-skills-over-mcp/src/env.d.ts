// Secrets are not in wrangler.jsonc, so `wrangler types` cannot see them.
// We declare them here so TypeScript knows env.BETTER_AUTH_SECRET exists.
// The value comes from `wrangler secret put` (production) or .dev.vars (local).
// Step 06: the Worker no longer reads DATABASE_URL; it reaches Neon through the
// HYPERDRIVE binding (wrangler.jsonc). DATABASE_URL in .dev.vars is now only
// for the owner-role scripts (migrations, seeds).
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
