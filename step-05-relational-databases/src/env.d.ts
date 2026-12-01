// Secrets are not in wrangler.jsonc, so `wrangler types` cannot see them.
// We declare them here so TypeScript knows env.BETTER_AUTH_SECRET and
// env.DATABASE_URL (the Neon connection string, Step 05) exist.
// The values come from `wrangler secret put` (production) or .dev.vars (local).
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    DATABASE_URL: string;
  }
}
