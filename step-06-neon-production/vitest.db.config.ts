// Config for `npm run test:db`: the Neon integration test, run in plain Node
// (not the Workers runtime) with DATABASE_URL loaded from .dev.vars by
// `node --env-file=.dev.vars`. The normal `npm test` never uses this file.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.integration.test.ts"],
    env: { RUN_DB_TESTS: "1" },
    testTimeout: 30_000,
  },
});
