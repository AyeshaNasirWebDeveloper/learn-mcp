// Step 13 (one-off): copies the business data of the Step 12 Neon branch into
// THIS step's branch, which lives in a NEW Neon project (learn-mcp-steps) and
// so could not be created as a child of the step-12 branch.
//
//   node --env-file=.dev.vars scripts/copy-from-step-12.mjs [path to step-12 .dev.vars]
//
// Before running: the destination must already have the full schema from
// THIS step's migrations (npm run db:create-tenant-dbs && npm run db:migrate:all),
// so the structure, roles, policies, grants and guards are exactly the reviewed
// ones. This script copies ROWS only, never schema.
//
// Safety rules:
// - The SOURCE is read in a READ ONLY, REPEATABLE READ transaction (one
//   consistent snapshot); nothing is ever written to it. Its branch must be the
//   Step 12 branch br-crimson-bonus-be5odyek.
// - The DESTINATION must be NEON_DEV_BRANCH_ID (this step's branch), must not
//   be the source, and must not be a protected earlier-step branch.
// - Per database, everything happens in ONE destination transaction: the
//   copied tables are emptied (the rows the migrations inserted), refilled,
//   identity sequences are moved past the copied ids, and then every table's
//   row count AND an md5 of all its rows are compared with the source. Only if
//   all match is it committed; otherwise it is rolled back and nothing changes.
// - Connection strings are never printed; errors show only the Postgres code.
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { PROTECTED_BRANCHES, fail, tenantDatabases } from "./tenant-dbs.mjs";

const SCRIPT = "copy-from-step-12";
const SOURCE_BRANCH = "br-crimson-bonus-be5odyek"; // step-12 (see step-12-queues/NOTES.md)
const sourceEnvFile = process.argv[2] ?? path.join("..", "step-12-queues", ".dev.vars");

// Every value comes back as the exact text Postgres sent (no JS conversion), and
// goes back in as text, so dates, numerics, jsonb, vectors and arrays round-trip unchanged.
const asText = { getTypeParser: () => (value) => value };

function readEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
}
const safe = (error) => `database error (Postgres code ${typeof error?.code === "string" ? error.code : "unknown"})`;
const ident = (name) => `"${name.replace(/"/g, '""')}"`;
const qualified = (schema, table) => `${ident(schema)}.${ident(table)}`;
function withDatabase(url, database) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

const source = readEnvFile(sourceEnvFile);
if (!source.DATABASE_URL) fail(SCRIPT, "the source .dev.vars has no DATABASE_URL");
if (!process.env.DATABASE_URL || !process.env.NEON_DEV_BRANCH_ID) fail(SCRIPT, "DATABASE_URL and NEON_DEV_BRANCH_ID must be set (.dev.vars)");
if (process.env.NEON_DEV_BRANCH_ID === SOURCE_BRANCH) fail(SCRIPT, "the destination is the source branch: refusing");

async function open(url, label) {
  const client = new pg.Client({ connectionString: url, types: asText });
  await client.connect().catch((error) => fail(SCRIPT, `${label}: could not connect: ${safe(error)}`));
  await client.query("SET TIME ZONE 'UTC'");
  return client;
}

/** Tables to copy (source and destination both have them), parents before children. */
async function tableOrder(dst) {
  const { rows: tables } = await dst.query(`
    SELECT n.nspname AS schema, c.relname AS name, c.oid
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging') AND c.relname <> 'schema_migrations'`);
  const { rows: fks } = await dst.query(`SELECT conrelid AS child, confrelid AS parent FROM pg_constraint WHERE contype = 'f' AND conrelid <> confrelid`);
  const ordered = [];
  const done = new Set();
  const visit = (t, depth = 0) => {
    if (done.has(t.oid) || depth > 50) return;
    for (const fk of fks.filter((f) => f.child === t.oid)) {
      const parent = tables.find((x) => x.oid === fk.parent);
      if (parent) visit(parent, depth + 1);
    }
    done.add(t.oid);
    ordered.push(t);
  };
  for (const t of [...tables].sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`))) visit(t);
  return ordered;
}

async function columns(client, schema, table) {
  const { rows } = await client.query(
    `SELECT a.attname AS name, a.attidentity AS identity, a.attgenerated AS generated
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    [schema, table],
  );
  return rows;
}

async function fingerprint(client, schema, table) {
  const t = qualified(schema, table);
  const { rows } = await client.query(`SELECT count(*)::int AS n, coalesce(md5(string_agg(x::text, E'\\n' ORDER BY x::text)), '') AS h FROM ${t} AS x`);
  return { n: Number(rows[0].n), h: rows[0].h };
}

async function copyDatabase(db, sourceUrl) {
  const src = await open(sourceUrl, `source ${db.database}`);
  const dst = await open(db.url, `destination ${db.database}`);
  try {
    const [{ branch: srcBranch }] = (await src.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    const [{ branch: dstBranch }] = (await dst.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    if (srcBranch !== SOURCE_BRANCH) fail(SCRIPT, `${db.database}: the source is not the step-12 branch: refusing`);
    if (dstBranch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED_BRANCHES.has(dstBranch) || dstBranch === srcBranch) {
      fail(SCRIPT, `${db.database}: the destination is not this step's branch: refusing`);
    }
    await src.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await dst.query("BEGIN");
    const order = await tableOrder(dst);
    const present = [];
    for (const t of order) {
      const { rowCount } = await src.query(
        "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'r'",
        [t.schema, t.name],
      );
      if (rowCount === 0) {
        console.log(`  ${t.schema}.${t.name}: not in Step 12 (new in this step), left as migrated`);
        continue;
      }
      const srcCols = (await columns(src, t.schema, t.name)).map((c) => c.name).join(",");
      const dstCols = (await columns(dst, t.schema, t.name)).map((c) => c.name).join(",");
      if (srcCols !== dstCols) fail(SCRIPT, `${t.schema}.${t.name}: columns differ between source and destination`);
      present.push(t);
    }

    // 1. Empty the copied tables, children first (the owner bypasses RLS; DELETE, not TRUNCATE).
    for (const t of [...present].reverse()) await dst.query(`DELETE FROM ${qualified(t.schema, t.name)}`);

    // 2. Copy, parents first, 200 rows per INSERT, ids kept as they are.
    for (const t of present) {
      const cols = (await columns(dst, t.schema, t.name)).filter((c) => c.generated === "");
      const list = cols.map((c) => ident(c.name)).join(", ");
      const overriding = cols.some((c) => c.identity === "a") ? " OVERRIDING SYSTEM VALUE" : "";
      const { rows } = await src.query(`SELECT ${list} FROM ${qualified(t.schema, t.name)}`);
      for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200);
        const params = [];
        const tuples = chunk.map((row) => `(${cols.map((c) => (params.push(row[c.name]), `$${params.length}`)).join(", ")})`);
        await dst.query(`INSERT INTO ${qualified(t.schema, t.name)} (${list})${overriding} VALUES ${tuples.join(", ")}`, params);
      }
      // 3. Identity sequences continue after the copied ids.
      for (const c of cols.filter((x) => x.identity !== "")) {
        await dst.query(
          `SELECT setval(pg_get_serial_sequence($1, $2), coalesce((SELECT max(${ident(c.name)}) FROM ${qualified(t.schema, t.name)}), 1), (SELECT count(*) > 0 FROM ${qualified(t.schema, t.name)}))`,
          [`${t.schema}.${t.name}`, c.name],
        );
      }
    }

    // 4. Verify every table against the source snapshot before committing.
    let mismatches = 0;
    for (const t of present) {
      const a = await fingerprint(src, t.schema, t.name);
      const b = await fingerprint(dst, t.schema, t.name);
      const ok = a.n === b.n && a.h === b.h;
      if (!ok) mismatches += 1;
      console.log(`  ${t.schema}.${t.name}: ${b.n} rows ${ok ? "match" : "MISMATCH"} (count and md5 of all rows)`);
    }
    if (mismatches > 0) {
      await dst.query("ROLLBACK");
      fail(SCRIPT, `${db.database}: ${mismatches} table(s) did not match; rolled back, nothing changed`);
    }
    await dst.query("COMMIT");
    await src.query("ROLLBACK");
    console.log(`${db.database}: committed (${present.length} tables)`);
  } catch (error) {
    await dst.query("ROLLBACK").catch(() => {});
    fail(SCRIPT, `${db.database}: ${safe(error)}; rolled back`);
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}

for (const db of await tenantDatabases(SCRIPT)) {
  console.log(`== ${db.name} (database ${db.database}) ==`);
  await copyDatabase(db, withDatabase(source.DATABASE_URL, db.database));
}
console.log("copy-from-step-12: done");
