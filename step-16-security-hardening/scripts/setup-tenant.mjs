// Puts ONE company on its isolation tier and gives it the sample sales data,
// so it can be tried in Claude and ChatGPT.
//
//   npm run tenant:setup -- <orgId> shared       sample data in the shared database
//   npm run tenant:setup -- <orgId> dedicated    tenant row in D1 (remote) -> HYPERDRIVE_ENTERPRISE,
//                                                sample data in stockroom_enterprise
//
// <orgId> is the company's Better Auth organization id (from D1). Rules:
// - Only the step-16 auth database (learn-mcp-step-16-auth, --remote) and the
//   step-16 Neon branch (NEON_DEV_BRANCH_ID) are ever touched.
// - A company that already has data in the shared database is NOT moved to the
//   dedicated tier: moving a tenant means migrating its rows, which this
//   teaching script does not do. It refuses instead.
// - Seeding reuses scripts/seed-company.mjs (idempotent, one transaction).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, neonConfig } from "@neondatabase/serverless";
import { assertBranch, fail, safe, tenantDatabases } from "./tenant-dbs.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;
const SCRIPT = "setup-tenant";
const D1_NAME = "learn-mcp-step-16-auth";
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const here = path.dirname(fileURLToPath(import.meta.url));
const wrangler = path.join(here, "..", "node_modules", "wrangler", "bin", "wrangler.js");

const [orgId, tier] = process.argv.slice(2);
if (!orgId || !SAFE_ID.test(orgId) || orgId === "demo") fail(SCRIPT, "usage: setup-tenant.mjs <orgId> shared|dedicated");
if (tier !== "shared" && tier !== "dedicated") fail(SCRIPT, "the tier must be shared or dedicated");

function d1(sql) {
  // orgId passed SAFE_ID above, so it cannot break out of the quotes.
  const result = spawnSync(process.execPath, [wrangler, "d1", "execute", D1_NAME, "--remote", "--json", `--command=${sql}`], { encoding: "utf8" });
  if (result.status !== 0) fail(SCRIPT, `wrangler d1 execute failed (status ${result.status})`);
  return JSON.parse(result.stdout)[0]?.results ?? [];
}

const dbs = await tenantDatabases(SCRIPT);
const target = dbs.find((db) => db.tier === tier);
const sharedDb = dbs.find((db) => db.tier === "shared");

// 1. The company must exist in the step-16 auth database.
const org = d1(`SELECT "id" FROM "organization" WHERE "id" = '${orgId}'`);
if (org.length !== 1) fail(SCRIPT, "no such company in learn-mcp-step-16-auth (sign up first, then copy its id)");

// 2. Tier row.
if (tier === "dedicated") {
  const client = new Client({ connectionString: sharedDb.url });
  await client.connect().catch((error) => fail(SCRIPT, `could not connect: ${safe(error)}`));
  try {
    await assertBranch(SCRIPT, client);
    const { rows } = await client.query("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgId]);
    if (rows[0].n > 0) fail(SCRIPT, "this company already has orders in the SHARED database; refusing to move it (needs a data migration)");
  } finally {
    await client.end();
  }
  d1(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES ('${orgId}', 'dedicated', '${target.binding}')
      ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'dedicated', "db_binding" = '${target.binding}'`);
  console.log(`tenant row: dedicated -> ${target.binding} (database ${target.database})`);
} else {
  const existing = d1(`SELECT "tier" FROM "tenant" WHERE "org_id" = '${orgId}'`);
  if (existing.length > 0 && existing[0].tier !== "shared") fail(SCRIPT, "this company is on the dedicated tier; refusing to move it back (needs a data migration)");
  console.log("tenant row: none needed (shared is the default)");
}

// 3. Sample data, in the company's own database.
const seed = spawnSync(process.execPath, [path.join(here, "seed-company.mjs"), orgId], {
  env: { ...process.env, DATABASE_URL: target.url },
  stdio: "inherit",
});
if (seed.status !== 0) fail(SCRIPT, "seeding failed");
console.log(`done: company is on the ${tier} tier with sample data in ${target.database}`);
