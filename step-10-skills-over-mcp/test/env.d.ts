// Test-only bindings, added in vitest.config.ts (not in wrangler.jsonc).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
