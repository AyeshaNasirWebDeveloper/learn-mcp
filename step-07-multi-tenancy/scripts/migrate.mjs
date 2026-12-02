// A tiny migration runner for the Neon business database (Step 05).
//
//   npm run db:status    which db/migrations/*.sql files ran, which are pending
//   npm run db:migrate   apply the pending files, in filename order
//
// Both read DATABASE_URL from .dev.vars (node --env-file=.dev.vars), so the
// connection string never appears in a command line, a log or this file.
//
// Rules this script enforces:
// - Files are named NNNN_name.sql and applied in that order, each exactly once.
// - Each file runs in its OWN transaction together with its row in
//   public.schema_migrations: either the whole file and its record commit, or
//   nothing does.
// - A file that was already applied must not change: its sha256 checksum is
//   stored, and `status` and `up` refuse to continue on a mismatch.
// - Errors are printed as a fixed message plus the Postgres error code only
//   (never the SQL text, the connection string or a stack).
//
// Why a WebSocket Pool and not the HTTP `neon()` function used by the Worker:
// a migration file holds several statements, and the HTTP driver sends each
// query with parameters (extended protocol), which allows one statement per
// query. Pool.query(text) without parameters uses the simple protocol, which
// runs a whole multi-statement file, and a Pool client gives us BEGIN/COMMIT.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, neonConfig } from "@neondatabase/serverless";

// Node 22+ has a global WebSocket; the driver needs to be told to use it.
neonConfig.webSocketConstructor = globalThis.WebSocket;

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS public.schema_migrations (
    version    text PRIMARY KEY,
    name       text NOT NULL,
    checksum   text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`;

function fail(message) {
  console.error(`migrate: ${message}`);
  process.exit(1);
}

/** Only the Postgres error code survives; everything else stays private. */
function safe(error) {
  const code = typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : "unknown";
  return `database error (Postgres code ${code})`;
}

async function readMigrationFiles() {
  let names;
  try {
    names = await readdir(MIGRATIONS_DIR);
  } catch {
    fail(`folder not found: db/migrations`);
  }
  const files = [];
  const seen = new Set();
  for (const name of names.filter((entry) => entry.endsWith(".sql")).sort()) {
    const match = FILE_PATTERN.exec(name);
    if (!match) fail(`bad file name ${name}: expected NNNN_name.sql (lower case)`);
    const [, version, label] = match;
    if (seen.has(version)) fail(`two files share version ${version}`);
    seen.add(version);
    // Line endings are normalised to LF before hashing (and running), so a
    // Windows checkout that turns LF into CRLF does not look like a changed file.
    const text = (await readFile(path.join(MIGRATIONS_DIR, name), "utf8")).replace(/\r\n/g, "\n");
    const checksum = createHash("sha256").update(text).digest("hex");
    files.push({ version, name: label, file: name, text, checksum });
  }
  return files;
}

/** Applied rows, or null when the tracking table does not exist yet. */
async function appliedMigrations(client) {
  const { rows } = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
  if (!rows[0].present) return null;
  const result = await client.query("SELECT version, name, checksum FROM public.schema_migrations ORDER BY version");
  return new Map(result.rows.map((row) => [row.version, row]));
}

function checkChecksums(files, applied) {
  const problems = [];
  for (const file of files) {
    const row = applied.get(file.version);
    if (row && row.checksum !== file.checksum) problems.push(file.file);
  }
  for (const version of applied.keys()) {
    if (!files.some((file) => file.version === version)) problems.push(`${version} (applied, but its file is missing)`);
  }
  return problems;
}

async function status(client) {
  // Who and where, without host or password.
  const info = await client.query(
    "SELECT current_database() AS db, current_user AS role, current_setting('server_version') AS version, current_setting('neon.branch_id', true) AS branch",
  );
  const { db, role, version, branch } = info.rows[0];
  console.log(`database ${db} | role ${role} | Postgres ${version} | Neon branch ${branch ?? "(not reported)"}`);

  const files = await readMigrationFiles();
  const applied = await appliedMigrations(client);
  if (applied === null) {
    console.log("schema_migrations: not created yet (the first `npm run db:migrate` creates it)");
  }
  const done = applied ?? new Map();
  for (const file of files) {
    const row = done.get(file.version);
    const state = !row ? "pending" : row.checksum === file.checksum ? "applied" : "CHANGED AFTER APPLY";
    console.log(`  ${file.file}: ${state}`);
  }
  const problems = checkChecksums(files, done);
  const appliedCount = files.filter((file) => done.has(file.version)).length;
  console.log(`${appliedCount} applied, ${files.length - appliedCount} pending, ${problems.length} problem(s)`);
  if (problems.length > 0) fail(`checksum problems: ${problems.join(", ")}`);
}

async function up(client) {
  await client.query(CREATE_TABLE);
  const files = await readMigrationFiles();
  const applied = await appliedMigrations(client);
  const problems = checkChecksums(files, applied);
  if (problems.length > 0) fail(`refusing to migrate, checksum problems: ${problems.join(", ")}`);

  const pending = files.filter((file) => !applied.has(file.version));
  if (pending.length === 0) {
    console.log("nothing to apply");
    return;
  }
  for (const file of pending) {
    try {
      await client.query("BEGIN");
      // Only one migration run at a time: a second run waits here until this
      // transaction ends. The lock is released automatically at COMMIT/ROLLBACK.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('learn-mcp-step-05:migrations'))");
      // Re-check inside the lock: another run may have applied this file meanwhile.
      const already = await client.query("SELECT 1 FROM public.schema_migrations WHERE version = $1", [file.version]);
      if (already.rowCount > 0) {
        await client.query("ROLLBACK");
        console.log(`skipped ${file.file} (applied by another run)`);
        continue;
      }
      await client.query(file.text); // simple protocol: the whole file
      await client.query(
        "INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
        [file.version, file.name, file.checksum],
      );
      await client.query("COMMIT");
      console.log(`applied ${file.file}`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      fail(`${file.file} was NOT applied (rolled back): ${safe(error)}`);
    }
  }
}

const command = process.argv[2];
if (command !== "status" && command !== "up") fail("usage: migrate.mjs status|up");
if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set (expected in .dev.vars)");

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect().catch((error) => fail(`could not connect: ${safe(error)}`));
try {
  if (command === "status") await status(client);
  else await up(client);
} catch (error) {
  fail(safe(error));
} finally {
  client.release();
  await pool.end();
}
