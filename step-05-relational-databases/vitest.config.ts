import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd, via Miniflare),
// using the same wrangler.jsonc that `wrangler dev` and `wrangler deploy` use.
export default defineConfig(async () => {
  // The REAL migration files from ./migrations, so the tests prove that the
  // SQL we will apply to D1 is the schema Better Auth needs.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            // Test-only values. Never a real secret.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            BETTER_AUTH_URL: "https://example.com",
            // Never the real Neon URL: these tests must not reach a database.
            // Unit tests replace runReadOnly with a fake (see test/sales-tools.test.ts);
            // the real database is only used by `npm run test:db`.
            DATABASE_URL: "postgresql://test:test@db.invalid/none?sslmode=require",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // The Neon integration test runs in Node with its own config (vitest.db.config.ts).
      exclude: ["**/node_modules/**", "test/**/*.integration.test.ts"],
    },
  };
});
