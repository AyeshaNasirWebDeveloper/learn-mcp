// Step 08: shows HOW Postgres runs the policy search, with EXPLAIN ANALYZE,
// as stockroom_app with the company set (exactly like the Worker), so the plan
// includes row-level security.
//
//   npm run db:explain -- --org <orgId>            the plan Postgres really picks
//   npm run db:explain -- --org <orgId> --prefer-index   the plan using the HNSW index (teaching only)
//
// It prints the plan lines only (no rows, no company id, no host). Run it before
// and after migration 0009 (HNSW index) to see whether the index is used.
// The question vector comes from the test embedder: the plan does not depend
// on which vector is searched for. READ ONLY transaction, rolled back.
import { Client, neonConfig } from "@neondatabase/serverless";
import { POLICY_TOP_K, SEARCH_POLICY_SQL, testEmbed, toVectorLiteral } from "../src/retrieval-core.ts";
import { fail } from "./retrieval-lib.mjs";
import { databaseForCompany } from "./tenant-resolve.mjs";
import { assertBranch, safe } from "./tenant-dbs.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;
const SCRIPT = "explain-search";
const args = process.argv.slice(2);
const orgId = args[args.indexOf("--org") + 1];
const model = args.includes("--embedder") ? args[args.indexOf("--embedder") + 1] : "workers-ai";
if (!args.includes("--org")) fail(SCRIPT, "usage: explain-search.mjs --org <orgId> [--embedder workers-ai|test]");

const db = await databaseForCompany(SCRIPT, orgId);
if (!db.appUrl) fail(SCRIPT, "APP_DATABASE_URL is not set");
const client = new Client({ connectionString: db.appUrl });
await client.connect().catch((error) => fail(SCRIPT, `could not connect: ${safe(error)}`));
try {
  await assertBranch(SCRIPT, client);
  await client.query("BEGIN READ ONLY");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  // --prefer-index: for teaching only, tell the planner to avoid other scans,
  // to show the plan the HNSW index WOULD give (it is not the normal plan).
  if (args.includes("--prefer-index")) {
    await client.query("SET LOCAL enable_seqscan = off");
    await client.query("SET LOCAL enable_bitmapscan = off");
    await client.query("SET LOCAL enable_sort = off");
    console.log("(--prefer-index: sequential scans, bitmap scans and sorts discouraged for this transaction)");
  }
  const [{ n }] = (await client.query("SELECT count(*)::int AS n FROM public.policy_passages")).rows;
  const [{ total }] = (await client.query("SELECT reltuples::bigint AS total FROM pg_class WHERE oid = 'public.policy_passages'::regclass")).rows;
  console.log(`${db.tier} database ${db.database}: this company's passages ${n}; table estimate (all companies) ${total}`);
  const [vector] = testEmbed(["What is the biggest discount anyone can approve?"]);
  const plan = await client.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS) ${SEARCH_POLICY_SQL}`, [orgId, toVectorLiteral(vector), model, POLICY_TOP_K]);
  // The plan text names tables, indexes and the policy filter; it holds no row data.
  // Long vector constants are shortened so the output stays readable.
  for (const row of plan.rows) console.log(String(row["QUERY PLAN"]).replace(/'\[[^\]]{40,}\]'/g, "'[1024 numbers]'").replaceAll(orgId, "<orgId>"));
  await client.query("ROLLBACK");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  fail(SCRIPT, safe(error));
} finally {
  await client.end();
}
