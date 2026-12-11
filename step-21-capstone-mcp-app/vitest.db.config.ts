// Config for `npm run test:db`: the Neon integration tests, run in plain Node
// (not the Workers runtime) with the connection strings loaded from .dev.vars
// by `node --env-file=.dev.vars`. The normal `npm test` never uses this file.
//
// Step 08: timeouts raised and files run one at a time. Measured from this PC
// on 2026-12-02: about 240 ms per round trip to Neon and 2-4 s per new
// connection. These tests open a new connection per transaction, exactly like
// the Worker's forTenant() does (in production Hyperdrive pools them), so a
// test that pages through 250 orders needs minutes, not seconds. Only the time
// allowed changed; no assertion did.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Step 18: Node has no "cloudflare:workers"; see test/cloudflare-workers-node-stub.ts.
  resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("./test/cloudflare-workers-node-stub.ts", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["test/**/*.integration.test.ts", "tests/**/*.integration.test.ts"],
    env: { RUN_DB_TESTS: "1" },
    testTimeout: 300_000,
    hookTimeout: 300_000,
    // One file at a time: parallel files multiply slow connections and can
    // make one file's connection time out while another holds the network.
    fileParallelism: false,
  },
});
