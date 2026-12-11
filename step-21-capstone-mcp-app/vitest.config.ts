import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd, via Miniflare), using
// the same wrangler.jsonc that `wrangler dev` and `wrangler deploy` use.
// The HYPERDRIVE binding gets an unreachable test-only host ON PURPOSE (always,
// overriding any real value): these tests must never reach a database. Unit tests
// give the server a fake TenantDb; the real Neon database is only used by `npm run test:db`.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgresql://test:test@db.invalid:5432/none";

export default defineConfig(async () => {
  // The REAL migration files from ./migrations, so the tests prove that the SQL
  // applied to D1 is the schema Better Auth needs.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          bindings: {
            // Test-only values. Never a real secret.
            BETTER_AUTH_SECRET: "test-only-better-auth-secret-not-used-anywhere-0123456789",
            BETTER_AUTH_URL: "https://example.com",
            CONFIRMATION_HMAC_SECRET: "test-only-confirmation-secret-not-used-anywhere-0123456789",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      // The first request of a file also creates Better Auth's signing keys, which can be slow
      // when files start in parallel. Only the time allowed changed; no assertion did.
      testTimeout: 20_000,
      setupFiles: ["./test/apply-migrations.ts"],
      // The Neon integration tests run in Node (vitest.db.config.ts); the widget tests run in happy-dom.
      exclude: ["**/node_modules/**", "test/**/*.integration.test.ts", "tests/**/*.integration.test.ts", "test/widgets/**", "tests/**/*.test.tsx"],
    },
  };
});
