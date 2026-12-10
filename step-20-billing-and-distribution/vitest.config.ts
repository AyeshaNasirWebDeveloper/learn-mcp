import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd, via Miniflare),
// using the same wrangler.jsonc that `wrangler dev` and `wrangler deploy` use.
// The HYPERDRIVE binding needs a local connection string under test. It is set
// to an unreachable test-only host ON PURPOSE (always, overriding any real
// value): these tests must never reach a database. Unit tests give the server a
// fake TenantDb (see test/sales-tools.test.ts); the real database is only used
// by `npm run test:db`.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgresql://test:test@db.invalid:5432/none";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = "postgresql://test:test@enterprise.invalid:5432/none";

export default defineConfig(async () => {
  // The REAL migration files from ./migrations, so the tests prove that the
  // SQL we will apply to D1 is the schema Better Auth needs.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Step 08: never reach Cloudflare from tests (no login, no network in
        // CI). The AI binding is never called: EMBEDDER=test below selects
        // the deterministic test embedder instead.
        remoteBindings: false,
        miniflare: {
          bindings: {
            // Test-only values. Never a real secret.
            BETTER_AUTH_SECRET: "test-only-better-auth-secret-not-used-anywhere-0123456789",
            BETTER_AUTH_URL: "https://example.com",
            // Step 16: seals the confirmation state for destructive tools.
            CONFIRMATION_HMAC_SECRET: "test-only-confirmation-secret-not-used-anywhere-0123456789",
            EMBEDDER: "test",
            // Step 20: billing uses the in-memory store in tests (src/billing/memory-store.ts).
            // A deployed Worker never has this value (wrangler.jsonc says "neon").
            BILLING_STORE: "test",
            // Step 20: test-only Stripe values. Never a real key or secret.
            STRIPE_SECRET_KEY: "sk_test_only_not_a_real_key",
            STRIPE_WEBHOOK_SECRET: "whsec_test_only_not_a_real_secret",
            STRIPE_PRICE_PRO: "price_test_pro",
            STRIPE_PRICE_TEAM: "price_test_team",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      // Step 09: the Worker now carries the three widget pages (~2 MB of
      // HTML strings), so the FIRST request of a file, which also creates
      // Better Auth's signing keys, can take over Vitest's default 5 s when
      // all files start in parallel (seen once: 6.9 s; 40/40 alone). Only
      // the time allowed changed; no assertion did.
      testTimeout: 20_000,
      setupFiles: ["./test/apply-migrations.ts"],
      // The Neon integration test runs in Node with its own config (vitest.db.config.ts).
      // Step 09: the widget tests run in a browser-like DOM (vitest.widgets.config.ts).
      exclude: ["**/node_modules/**", "test/**/*.integration.test.ts", "tests/**/*.integration.test.ts", "test/widgets/**"],
    },
  };
});
