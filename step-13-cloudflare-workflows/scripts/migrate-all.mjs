// Runs the SAME numbered migrations (db/migrations) on EVERY tenant database
// in db/tenant-databases.json: the shared pool and each dedicated database.
//
//   npm run db:migrate:all      apply pending migrations everywhere
//   npm run db:status:all       show each database's migration status
//
// Each database is migrated by scripts/migrate.mjs (same checksums, same
// one-transaction-per-file rule), one database at a time, stopping at the
// first failure. Before each one, the branch is checked to be the step-07
// branch (NEON_DEV_BRANCH_ID). Connection strings are passed to the child
// process in its environment only, never printed.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, neonConfig } from "@neondatabase/serverless";
import { assertBranch, fail, safe, tenantDatabases } from "./tenant-dbs.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;
const SCRIPT = "migrate-all";
const command = process.argv[2];
if (command !== "status" && command !== "up") fail(SCRIPT, "usage: migrate-all.mjs status|up");

const migrate = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrate.mjs");
for (const db of await tenantDatabases(SCRIPT)) {
  const client = new Client({ connectionString: db.url });
  await client.connect().catch((error) => fail(SCRIPT, `${db.name}: could not connect: ${safe(error)}`));
  try {
    await assertBranch(SCRIPT, client);
  } finally {
    await client.end();
  }
  console.log(`\n== ${db.name} (${db.tier}, database ${db.database}) ==`);
  const result = spawnSync(process.execPath, [migrate, command], {
    env: { ...process.env, DATABASE_URL: db.url },
    stdio: "inherit",
  });
  if (result.status !== 0) fail(SCRIPT, `${db.name}: migrate ${command} failed; later databases were not touched`);
}
console.log(`\nmigrate-all ${command}: every tenant database done`);
