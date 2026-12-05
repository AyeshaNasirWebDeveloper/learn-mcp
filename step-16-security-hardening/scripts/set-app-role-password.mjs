// Sets the password of the connector role stockroom_app on ONE Neon branch and
// saves the matching connection string in .dev.vars as APP_DATABASE_URL.
//
// Step 08 note: the checks below were written for Step 06's ten company tables.
// Since Step 10 there are FOURTEEN (0007 company_settings, 0008 policy_documents and
// policy_passages, 0010 company_playbook); COMPANY_TABLES and the WANT_* lists below are the
// source of truth, and "ten" in the comments means "every reviewed table".
// Run it AFTER npm run db:migrate:all (P2 needs 0005 to 0010 applied).
//
//   npm run db:app-password -- --branch <br-id> [--rotate]
//
// WHAT THIS SCRIPT CHECKS (and what it does not)
// It is a setup tool with a safety net, not the Step 06 test suite.
//   Before ALTER ROLE (read-only, as the owner; any problem stops the script and
//   nothing is changed):
//     P1 branch and identity: the database reports the branch named by --branch,
//        and that is NEON_DEV_BRANCH_ID (the dev branch); and current_user is
//        exactly the user named in DATABASE_URL. Production is never touched.
//     P2 migrations 0005 and 0006 are recorded as applied.
//     P3 role: stockroom_app can log in, has no SUPERUSER, BYPASSRLS, CREATEROLE,
//        CREATEDB, REPLICATION or INHERIT, and is a member of NO role (so SET ROLE
//        cannot give it more rights).
//     P4 RLS: exactly the ten reviewed company tables exist; each has RLS enabled
//        AND forced and exactly one policy: tenant_isolation, FOR ALL, PERMISSIVE,
//        TO stockroom_app only, with the reviewed USING and WITH CHECK expression.
//     P5 table privileges of stockroom_app, exact, on every table, view,
//        materialized view and foreign table outside pg_catalog/information_schema:
//        SELECT only on the 6 readable tables, INSERT only on orders and
//        order_items, nothing else (no UPDATE, DELETE, TRUNCATE, REFERENCES,
//        TRIGGER, MAINTAIN, no column-level grants); no sequence privileges.
//     P6 views: no materialized view is reachable by stockroom_app (schema USAGE
//        AND effective SELECT), and every view it can reach is security_invoker.
//     P7 functions: stockroom_app cannot reach (schema USAGE AND effective EXECUTE)
//        any SECURITY DEFINER function in any schema, nor any application
//        function (non-extension, in public/staging/app_private); and,
//        separately, no application function is SECURITY DEFINER.
//     P8 schemas and database: USAGE exactly on public and staging, CREATE in no
//        schema; on this database CONNECT only (no CREATE, no TEMPORARY). Other
//        databases on the branch are reported as warnings (0005 does not touch them).
//     P9 TRUNCATE: for each of the 10 company tables, no EXPLICIT grant of
//        TRUNCATE to PUBLIC or to any role other than the table owner, and the
//        refuse_truncate trigger is present and enabled. The owner's own
//        privilege is not counted as a grant (it is only reported as a NOTE);
//        the trigger is what stops the owner (T2).
//   SCOPE OF THE PREFLIGHT: it inspects the objects that exist NOW and the
//   effective privileges they have NOW. It does not (and cannot) check objects
//   created later, privileges granted later, or ALTER DEFAULT PRIVILEGES rules
//   that would apply to future objects. Each later migration must keep its own
//   guard, and the Step 06 test suite must re-check after schema changes.
//   Dev-only owner TRUNCATE test, after the preflight and BEFORE ALTER ROLE (as
//   the owner; EACH attempt in its own transaction that re-checks the dev branch
//   and is always rolled back). The table owner may hold TRUNCATE authority
//   simply by owning the table; the purpose here is to prove that the
//   refuse_truncate trigger blocks the owner despite that authority:
//     T1 the owner as it is: TRUNCATE ONLY on each of the 10 tables must not
//        truncate it (refused by the trigger, a missing privilege, or a
//        foreign-key refusal; only success fails).
//     T2 no CASCADE: for each target table, the full closure it could affect
//        (foreign-key dependents AND inheritance children/partitions,
//        transitively) is read from the catalog; every relation in it must be
//        among the reviewed ten and carry the enabled refuse_truncate trigger,
//        or the attempt is not run and fails. The owner grants itself TRUNCATE
//        on exactly that closure (inside that transaction only, so no privilege
//        check can stop it) and runs TRUNCATE <target>, <top-level relations>
//        RESTRICT, target first; inheritance descendants of a listed relation
//        are added by PostgreSQL, not listed twice. It must be refused by the TARGET's
//        own trigger: code 42501 and exactly "TRUNCATE is not allowed on
//        <target>". Each attempt has lock_timeout = 5s.
//     The grants and any effect disappear with each ROLLBACK; P9 is re-checked
//     afterwards. Any failure stops the script before the password is changed.
//   After ALTER ROLE, logged in AS stockroom_app (every test inside a transaction
//   that is rolled back; nothing is kept):
//     S1 login: the new string connects as stockroom_app to the same branch.
//     S2 fail closed: with no company set, and with an EMPTY company setting,
//        every readable table shows 0 rows.
//     S3 isolation (reads): for every company found in the data, every readable
//        table shows exactly that company's row count and 0 rows of any other.
//     S4 refused: the 4 non-readable staging tables and schema_migrations give
//        permission denied (42501), not an empty result.
//     S5 isolation (writes, rolled back): as company 1, using rows it can see,
//        an INSERT for its own company works (control), an INSERT into orders or
//        order_items labelled with company 2 is refused (42501), and an INSERT with
//        no company set is refused. If a needed source row is not visible the test
//        is reported as SKIP, never as a misleading FAIL.
//   NOT checked here (they belong in the Step 06 application test suite and the
//   lesson 19.12 data matrix): every TOOL acting as one company against every
//   table; forTenant() being used by every query; identical "not found" errors;
//   rows kept out of logs and errors; Hyperdrive caching off; the three planted
//   bugs the matrix must catch; production-branch setup.
//
// THE POLICY EXPRESSION
// The Step 06 README writes the policy as
//   org_id = current_setting('app.tenant_id', true)
// Migration 0006 uses (reviewed and approved, not changed here)
//   org_id = NULLIF(current_setting('app.tenant_id', true), '')
// Both fail closed. The difference: once a connection has had the setting in an
// earlier transaction, PostgreSQL reads it back as '' (empty), not NULL. With the
// README form, a row whose org_id is '' would then match; the public tables
// forbid '' (CHECK org_id <> '') but the staging tables do not. NULLIF turns ''
// into NULL, and org_id = NULL is never true, so an empty setting can match no
// row anywhere. For every real (non-empty) company id the two are identical.
// This script verifies the exact text migration 0006 created (WANT_EXPR).
//
// How the secret is handled:
// - The password is generated here from 48 bytes of the operating system's
//   secure random generator (node:crypto randomBytes), encoded as base64url:
//   exactly 64 characters, 384 bits of entropy. It is never printed, logged,
//   or passed on a command line.
// - Neon requires the password in plain text ("Hashed passwords are not
//   supported", https://neon.com/docs/manage/roles). It is sent once, inside
//   ALTER ROLE, over the TLS-encrypted connection (sslmode=require); Postgres
//   stores only a SCRAM-SHA-256 hash of it. Because ALTER ROLE cannot take a
//   $1 parameter, the password is checked against a strict pattern
//   ([A-Za-z0-9_-], exactly 64 characters) before it is put into the SQL text,
//   so it can never break out of the quotes.
// - APP_DATABASE_URL is written by replacing one line of .dev.vars (a temporary
//   file in the same folder, then a rename). All other lines stay as they are.
//   The script refuses to run if .dev.vars holds the variable more than once.
// - Output never contains the password, a connection string, a host, or a
//   company id (companies are shown as "company 1", "company 2", ...). Errors
//   print a fixed message plus the Postgres error code only.
//
// Without --rotate it refuses to replace an APP_DATABASE_URL that already exists.
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, neonConfig } from "@neondatabase/serverless";

function fail(message) {
  console.error(`set-app-role-password: ${message}`);
  process.exit(1);
}

// ---- runtime: Node.js 24+ (the repository prerequisite) with a WebSocket client
// The Neon driver connects over WebSocket. Node.js has a built-in, standard
// WebSocket client (globalThis.WebSocket); the bootcamp requires Node.js 24 or
// later (root README, Prerequisites), so anything older is refused.
const NODE_MAJOR = Number(process.versions.node.split(".")[0]);
if (!Number.isInteger(NODE_MAJOR) || NODE_MAJOR < 24) {
  fail(`Node.js 24 or later is required (found ${process.versions.node})`);
}
if (typeof globalThis.WebSocket !== "function") {
  fail("this Node.js runtime has no global WebSocket client; the Neon driver cannot connect");
}
neonConfig.webSocketConstructor = globalThis.WebSocket;

const ENV_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".dev.vars");
const ROLE = "stockroom_app";
const VARIABLE = "APP_DATABASE_URL";
const USAGE = "usage: set-app-role-password.mjs --branch <br-id> [--rotate]";
const PASSWORD_BYTES = 48; // 48 bytes -> exactly 64 base64url characters, no padding
const PASSWORD_SHAPE = /^[A-Za-z0-9_-]{64}$/;

// The reviewed company tables and the exact privileges stockroom_app has:
// 0005 (ten tables), 0007 (company_settings: SELECT, INSERT, UPDATE) and, in
// Step 08, 0008 (policy_documents, policy_passages: SELECT, INSERT, DELETE) and,
// in Step 10, 0010 (company_playbook: SELECT, INSERT, UPDATE), in Step 12,
// 0011 (imports: SELECT, INSERT, UPDATE; import_rows: SELECT, INSERT) and, in
// Step 13, 0012 (reports: SELECT, INSERT, UPDATE).
const COMPANY_TABLES = [
  "public.categories", "public.company_playbook", "public.company_settings", "public.customers", "public.import_rows", "public.imports",
  "public.order_items", "public.orders", "public.policy_documents", "public.policy_passages", "public.products", "public.reports",
  "staging.flat_sales", "staging.order_items_2nf", "staging.orders_2nf", "staging.products_2nf",
  "staging.sales_lines_1nf",
];
const WANT_SELECT = [
  "public.categories", "public.company_playbook", "public.company_settings", "public.customers", "public.import_rows", "public.imports",
  "public.order_items", "public.orders", "public.policy_documents", "public.policy_passages", "public.products", "public.reports",
  "staging.flat_sales",
];
const WANT_INSERT = ["public.company_playbook", "public.company_settings", "public.import_rows", "public.imports", "public.order_items", "public.orders", "public.policy_documents", "public.policy_passages", "public.reports"];
const WANT_UPDATE = ["public.company_playbook", "public.company_settings", "public.imports", "public.reports"];
const WANT_DELETE = ["public.policy_documents", "public.policy_passages"];
const WANT_USAGE_SCHEMAS = ["public", "staging"];
// How PostgreSQL 18.7 prints the policy expression back (pg_get_expr), recorded
// on step-06-dev with a rolled-back probe; the same text migration 0006 checks.
const WANT_EXPR = "(org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text))";

// Every relation a TRUNCATE of the target ($1, a quoted name) could affect,
// target included. Two kinds of edge are merged into ONE non-recursive list
// first (edges), so the recursive term of `closure` references `closure`
// exactly once:
//   - foreign key: parent = referenced table, child = referencing table
//     (PostgreSQL refuses to truncate a referenced table without it);
//   - pg_inherits: parent = inheritance parent / partitioned table, child =
//     child table / partition (a TRUNCATE without ONLY includes it).
// UNION removes duplicates, so cycles and self-references end the recursion.
// Per relation: name, kind, the enabled refuse_truncate trigger, and
// inherited_from_closure = it has an inheritance parent that is itself in the
// closure, i.e. PostgreSQL reaches it automatically when that parent is
// truncated, so it must not be listed again in the statement.
const TRUNCATE_CLOSURE_SQL = `
  WITH RECURSIVE edges(parent, child) AS (
    SELECT con.confrelid, con.conrelid FROM pg_constraint con WHERE con.contype = 'f'
    UNION
    SELECT inh.inhparent, inh.inhrelid FROM pg_inherits inh
  ),
  closure(relid) AS (
    SELECT to_regclass($1)::oid
    UNION
    SELECT e.child FROM edges e JOIN closure c ON e.parent = c.relid
  )
  SELECT format('%I.%I', n.nspname, cl.relname) AS name, cl.relkind,
         EXISTS (SELECT 1 FROM pg_trigger t
                  WHERE t.tgrelid = cl.oid AND t.tgname = 'refuse_truncate' AND t.tgenabled IN ('O', 'A')
                    AND t.tgfoid = to_regprocedure('app_private.refuse_truncate()')
                    AND (t.tgtype & 1) = 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 32) <> 0) AS trigger_ok,
         EXISTS (SELECT 1 FROM pg_inherits i
                  WHERE i.inhrelid = cl.oid AND i.inhparent IN (SELECT relid FROM closure)) AS inherited_from_closure
    FROM closure JOIN pg_class cl ON cl.oid = closure.relid
    JOIN pg_namespace n ON n.oid = cl.relnamespace`;

/**
 * Pure planning step for T2 (no database access, so it can be tested offline).
 * rows = TRUNCATE_CLOSURE_SQL result. Returns { error } when the attempt must not
 * run, else { statementTables, affected }:
 *   - affected: every relation in the closure, each once (all are checked);
 *   - statementTables: target FIRST, then only the top-level relations, i.e.
 *     those NOT reached automatically through an inheritance parent in the
 *     closure. TRUNCATE (without ONLY) adds the rest by itself.
 */
function buildTruncatePlan(target, rows, reviewed) {
  if (!rows.some((r) => r.name === target)) return { error: "target table not found" };
  const affected = [...new Set(rows.map((r) => r.name))].sort();
  const outside = affected.filter((n) => !reviewed.includes(n));
  if (outside.length > 0) return { error: `affected relations outside the reviewed ten (${outside.join(", ")})` };
  const unguarded = [...new Set(rows.filter((r) => !r.trigger_ok).map((r) => r.name))].sort();
  if (unguarded.length > 0) return { error: `refuse_truncate missing or disabled on ${unguarded.join(", ")}` };
  const topLevel = [...new Set(rows.filter((r) => !r.inherited_from_closure && r.name !== target).map((r) => r.name))].sort();
  return { statementTables: [target, ...topLevel], affected };
}

/** Fixed, reviewed table name -> quoted SQL identifier ("schema"."table"). */
function ident(table) {
  const [schema, name] = table.split(".");
  return `"${schema}"."${name}"`;
}

/** Postgres error code only (or "unknown"); never the message, SQL or values. */
function pgCode(error) {
  return typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : "unknown";
}
function safe(error) {
  return `database error (Postgres code ${pgCode(error)})`;
}

/**
 * 48 secure random bytes as base64url: 64 characters, 384 bits of entropy.
 * Re-rolled until it also follows Neon's password guidance: an upper-case
 * letter, a lower-case letter and a digit, and no character three times in a
 * row. (Neon's documented minimum is 60 bits of entropy; this is far above it.)
 */
function newPassword() {
  for (;;) {
    const candidate = randomBytes(PASSWORD_BYTES).toString("base64url");
    if (/[A-Z]/.test(candidate) && /[a-z]/.test(candidate) && /[0-9]/.test(candidate) && !/(.)\1\1/.test(candidate)) {
      return candidate;
    }
  }
}

// ---- arguments and environment ------------------------------------------------
const args = process.argv.slice(2);
const branchAt = args.indexOf("--branch");
const expectedBranch = branchAt >= 0 ? args[branchAt + 1] : undefined;
const rotate = args.includes("--rotate");
const unknown = args.filter((arg, index) => arg !== "--rotate" && arg !== "--branch" && index !== branchAt + 1);
if (unknown.length > 0 || !expectedBranch || !/^br-[a-z0-9-]+$/.test(expectedBranch)) fail(USAGE);
if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set (expected in .dev.vars)");
if (process.env.NEON_DEV_BRANCH_ID !== expectedBranch) {
  fail("--branch must equal NEON_DEV_BRANCH_ID in .dev.vars (this script is for the dev branch)");
}

let ownerUrl;
try {
  ownerUrl = new URL(process.env.DATABASE_URL);
} catch {
  fail("DATABASE_URL is not a valid connection string");
}
if (ownerUrl.username === ROLE) fail(`DATABASE_URL must be the owner's string, not ${ROLE}'s`);
if (ownerUrl.hostname.includes("-pooler")) fail("DATABASE_URL must be the direct (unpooled) string");
if (ownerUrl.searchParams.get("sslmode") !== "require" && ownerUrl.searchParams.get("sslmode") !== "verify-full") {
  fail("DATABASE_URL must use sslmode=require (or verify-full) so the password travels encrypted");
}

// ---- .dev.vars: exactly zero or one APP_DATABASE_URL line ----------------------
let envText;
try {
  envText = await readFile(ENV_FILE, "utf8");
} catch {
  fail("could not read .dev.vars");
}
const lineEnding = envText.includes("\r\n") ? "\r\n" : "\n";
// Also matches leading spaces or spaces before '=', so no variant slips past.
// '.' stops before \r, so CRLF line endings are kept when the line is replaced.
const linePattern = new RegExp(`^[ \\t]*${VARIABLE}[ \\t]*=.*$`, "gm");
const existing = envText.match(linePattern)?.length ?? 0;
if (existing > 1) {
  fail(`.dev.vars contains ${existing} ${VARIABLE} lines; remove the duplicates by hand first (nothing was changed)`);
}
if (existing === 1 && !rotate) {
  fail(`${VARIABLE} already exists in .dev.vars; run again with --rotate to replace it`);
}

// ---- read-only preflight as the owner (P1-P9) -----------------------------------
/** Runs every preflight check in one READ ONLY transaction; returns problems, warnings and test data. */
async function preflight(owner) {
  const problems = [];
  const warnings = [];
  const notes = [];
  const q = async (text, params = []) => (await owner.query(text, params)).rows;

  // P2 migrations
  const [{ applied }] = await q(
    "SELECT count(*)::int AS applied FROM public.schema_migrations WHERE version IN ('0005', '0006', '0007', '0008', '0010')",
  );
  if (applied !== 5) problems.push(`P2 migrations 0005 to 0008 and 0010 applied: ${applied} of 5`);

  // P3 role attributes and memberships
  const [role] = await q(
    `SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
            r.rolreplication, r.rolinherit,
            (SELECT count(*) FROM pg_auth_members m WHERE m.member = r.oid)::int AS memberships
       FROM pg_roles r WHERE r.rolname = $1`,
    [ROLE],
  );
  if (!role) {
    problems.push(`P3 role ${ROLE} does not exist`);
    return { problems, warnings, notes }; // every later check needs the role
  }
  if (!role.rolcanlogin) problems.push(`P3 ${ROLE} cannot LOGIN`);
  for (const attr of ["rolsuper", "rolbypassrls", "rolcreaterole", "rolcreatedb", "rolreplication", "rolinherit"]) {
    if (role[attr]) problems.push(`P3 ${ROLE} has ${attr}`);
  }
  if (role.memberships !== 0) problems.push(`P3 ${ROLE} is a member of ${role.memberships} other role(s)`);

  // P4 exactly the ten company tables, each with forced RLS and the reviewed policy
  const found = (await q(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)`,
  )).map((r) => r.name).sort(); // sorted in JS: database collation may order '_' differently
  const wanted = [...COMPANY_TABLES].sort();
  if (JSON.stringify(found) !== JSON.stringify(wanted)) {
    problems.push(`P4 company tables are [${found.join(", ")}], expected [${wanted.join(", ")}]`);
  }
  const policies = await q(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relrowsecurity, c.relforcerowsecurity,
            p.polname, p.polcmd::text AS polcmd, p.polpermissive,
            (SELECT array_agg(CASE WHEN r = 0 THEN 'PUBLIC' ELSE r::regrole::text END ORDER BY r)
               FROM unnest(p.polroles) AS r) AS roles,
            pg_get_expr(p.polqual, p.polrelid) AS using_expr,
            pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_policy p ON p.polrelid = c.oid
      WHERE format('%I.%I', n.nspname, c.relname) = ANY ($1::text[])`,
    [COMPANY_TABLES],
  );
  for (const table of COMPANY_TABLES) {
    const rows = policies.filter((p) => p.name === table);
    if (rows.length === 0) { problems.push(`P4 ${table}: missing`); continue; }
    if (!rows[0].relrowsecurity || !rows[0].relforcerowsecurity) problems.push(`P4 ${table}: RLS not enabled AND forced`);
    if (rows.length !== 1 || rows[0].polname === null) {
      problems.push(`P4 ${table}: ${rows[0].polname === null ? 0 : rows.length} policies, expected exactly 1`);
      continue;
    }
    const p = rows[0];
    if (p.polname !== "tenant_isolation") problems.push(`P4 ${table}: policy named ${p.polname}`);
    if (p.polcmd !== "*") problems.push(`P4 ${table}: policy command ${p.polcmd}, expected ALL`);
    if (!p.polpermissive) problems.push(`P4 ${table}: policy is not PERMISSIVE`);
    if (JSON.stringify(p.roles) !== JSON.stringify([ROLE])) problems.push(`P4 ${table}: policy roles ${JSON.stringify(p.roles)}`);
    if (p.using_expr !== WANT_EXPR) problems.push(`P4 ${table}: unexpected USING expression`);
    if (p.check_expr !== WANT_EXPR) problems.push(`P4 ${table}: unexpected WITH CHECK expression`);
  }

  // P5 exact relation privileges (tables, views, materialized views, foreign tables)
  //    in every schema except the system catalogs, plus column-level grants.
  const privs = await q(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relkind,
            has_table_privilege($1, c.oid, 'SELECT')     AS sel,
            has_table_privilege($1, c.oid, 'INSERT')     AS ins,
            has_table_privilege($1, c.oid, 'UPDATE')     AS upd,
            has_table_privilege($1, c.oid, 'DELETE')     AS del,
            has_table_privilege($1, c.oid, 'TRUNCATE')   AS trn,
            has_table_privilege($1, c.oid, 'REFERENCES') AS ref,
            has_table_privilege($1, c.oid, 'TRIGGER')    AS trg,
            has_table_privilege($1, c.oid, 'MAINTAIN')   AS mnt,
            (has_any_column_privilege($1, c.oid, 'SELECT')     AND NOT has_table_privilege($1, c.oid, 'SELECT'))     AS col_sel,
            (has_any_column_privilege($1, c.oid, 'INSERT')     AND NOT has_table_privilege($1, c.oid, 'INSERT'))     AS col_ins,
            (has_any_column_privilege($1, c.oid, 'UPDATE')     AND NOT has_table_privilege($1, c.oid, 'UPDATE'))     AS col_upd,
            (has_any_column_privilege($1, c.oid, 'REFERENCES') AND NOT has_table_privilege($1, c.oid, 'REFERENCES')) AS col_ref
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`,
    [ROLE],
  );
  const labels = { sel: "SELECT", ins: "INSERT", upd: "UPDATE", del: "DELETE", trn: "TRUNCATE", ref: "REFERENCES",
    trg: "TRIGGER", mnt: "MAINTAIN", col_sel: "column SELECT", col_ins: "column INSERT", col_upd: "column UPDATE",
    col_ref: "column REFERENCES" };
  for (const r of privs) {
    const want = { sel: WANT_SELECT.includes(r.name), ins: WANT_INSERT.includes(r.name), upd: WANT_UPDATE.includes(r.name), del: WANT_DELETE.includes(r.name) };
    for (const key of Object.keys(labels)) {
      const expectedValue = want[key] ?? false;
      if (r[key] !== expectedValue) {
        problems.push(`P5 ${ROLE} ${expectedValue ? "lacks" : "has"} ${labels[key]} on ${r.name}`);
      }
    }
  }
  for (const table of [...WANT_SELECT, ...WANT_INSERT]) {
    if (!privs.some((r) => r.name === table)) problems.push(`P5 ${table} not found`);
  }
  const seqs = await q(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'S' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
        AND (has_sequence_privilege($1, c.oid, 'USAGE') OR has_sequence_privilege($1, c.oid, 'SELECT')
             OR has_sequence_privilege($1, c.oid, 'UPDATE'))`,
    [ROLE],
  );
  for (const s of seqs) problems.push(`P5 ${ROLE} has a privilege on sequence ${s.name}`);

  // P6 views. "Reachable" = USAGE on the view's schema AND effective SELECT on
  //    the view (both are needed to read it), the same rule as P7 functions.
  //    A reachable materialized view bypasses RLS; a reachable view must be
  //    security_invoker.
  const views = (await q(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relkind,
            has_schema_privilege($1, n.oid, 'USAGE') AS schema_usage,
            has_table_privilege($1, c.oid, 'SELECT') AS can_select,
            coalesce((SELECT option_value FROM pg_options_to_table(c.reloptions)
                       WHERE option_name = 'security_invoker'), 'false') AS security_invoker
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`,
    [ROLE],
  )).filter((v) => v.schema_usage && v.can_select);
  for (const v of views) {
    if (v.relkind === "m") problems.push(`P6 ${ROLE} can read materialized view ${v.name}`);
    else if (!["true", "on", "1", "yes"].includes(String(v.security_invoker).toLowerCase())) {
      problems.push(`P6 ${ROLE} can read view ${v.name}, which is not security_invoker`);
    }
  }

  // P7 functions. "Reachable" = the role has USAGE on the function's schema AND
  //    effective EXECUTE on the function (both are needed to call it).
  //    P7a no reachable SECURITY DEFINER function in ANY schema;
  //    P7b no reachable application function (non-extension, in our schemas);
  //    P7c separately: no application function is SECURITY DEFINER at all.
  const functions = await q(
    `SELECT p.oid::regprocedure::text AS name, n.nspname AS schema, p.prosecdef,
            has_schema_privilege($1, n.oid, 'USAGE') AS schema_usage,
            has_function_privilege($1, p.oid, 'EXECUTE') AS can_execute,
            EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
                    AND d.objid = p.oid AND d.deptype = 'e') AS from_extension
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef OR n.nspname IN ('public', 'staging', 'app_private')`,
    [ROLE],
  );
  for (const f of functions) {
    const reachable = f.schema_usage && f.can_execute;
    const application = ["public", "staging", "app_private"].includes(f.schema) && !f.from_extension;
    if (f.prosecdef && reachable) problems.push(`P7a ${ROLE} can call SECURITY DEFINER function ${f.name}`);
    if (application && reachable) problems.push(`P7b ${ROLE} can call application function ${f.name}`);
    if (application && f.prosecdef) problems.push(`P7c application function ${f.name} is SECURITY DEFINER`);
  }

  // P8 schemas: USAGE exactly on public and staging; CREATE nowhere
  const schemas = await q(
    `SELECT nspname, has_schema_privilege($1, oid, 'USAGE') AS can_use, has_schema_privilege($1, oid, 'CREATE') AS can_create
       FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND nspname NOT LIKE 'pg\\_%'`,
    [ROLE],
  );
  for (const s of schemas) {
    if (s.can_create) problems.push(`P8 ${ROLE} can CREATE in schema ${s.nspname}`);
    if (s.can_use !== WANT_USAGE_SCHEMAS.includes(s.nspname)) {
      problems.push(`P8 ${ROLE} ${s.can_use ? "has" : "lacks"} USAGE on schema ${s.nspname}`);
    }
  }
  //    database: this one CONNECT only; other databases reported as warnings
  const dbs = await q(
    `SELECT datname = current_database() AS is_current,
            has_database_privilege($1, oid, 'CONNECT') AS can_connect,
            has_database_privilege($1, oid, 'CREATE') AS can_create,
            has_database_privilege($1, oid, 'TEMPORARY') AS can_temp,
            datname
       FROM pg_database WHERE datallowconn`,
    [ROLE],
  );
  for (const d of dbs) {
    if (d.is_current) {
      if (!d.can_connect) problems.push(`P8 ${ROLE} lacks CONNECT on this database`);
      if (d.can_create) problems.push(`P8 ${ROLE} has CREATE on this database`);
      if (d.can_temp) problems.push(`P8 ${ROLE} has TEMPORARY on this database`);
    } else if (d.can_connect || d.can_create || d.can_temp) {
      warnings.push(`P8 ${ROLE} has ${[d.can_connect && "CONNECT", d.can_create && "CREATE", d.can_temp && "TEMPORARY"]
        .filter(Boolean).join(", ")} on another database (${d.datname}); 0005 only hardens this database`);
    }
  }

  // P9 TRUNCATE: no explicit grant to PUBLIC or another role, and the trigger is in place
  const truncate = await truncateProtection(owner);
  problems.push(...truncate.problems);
  notes.push(...truncate.notes);

  // Test data for S3/S5: companies read from the data (never invented), and the
  // owner's true row count per company for every readable table.
  const tenants = (await q("SELECT DISTINCT org_id FROM public.orders ORDER BY 1")).map((r) => r.org_id);
  const expected = {};
  for (const table of WANT_SELECT) {
    expected[table] = {};
    const rows = await q(`SELECT org_id, count(*)::int AS n FROM ${ident(table)} GROUP BY org_id`); // fixed name
    for (const tenant of tenants) expected[table][tenant] = rows.find((r) => r.org_id === tenant)?.n ?? 0;
  }
  if (tenants.length < 2) {
    warnings.push(`fewer than 2 companies have orders (${tenants.length}); isolation tests that need two companies will be SKIPPED`);
  }
  return { problems, warnings, notes, tenants, expected };
}

/**
 * P9, for each of the 10 company tables explicitly (a missing table is a problem too).
 *
 * How the ACL is read: the table's ACL is c.relacl; when it is NULL, PostgreSQL
 * uses the built-in default for a table, acldefault('r', owner), which contains
 * ONLY the owner's own entry (all privileges) and NO entry for PUBLIC. So we
 * explode coalesce(c.relacl, acldefault('r', c.relowner)) and look at each
 * entry's grantee:
 *   grantee = 0               -> an explicit grant to PUBLIC        -> problem
 *   grantee = the table owner -> the owner's own privilege           -> NOT a
 *                                problem here (only reported as a note)
 *   any other grantee         -> an explicit grant to another role   -> problem
 * A NULL ACL is therefore never mistaken for a PUBLIC grant, and the owner's
 * own TRUNCATE is never treated as an extra grant. Whether the owner can
 * truncate is not what this check decides: the refuse_truncate trigger (also
 * checked here, and exercised by T2) is what stops the owner.
 */
async function truncateProtection(owner) {
  const problems = [];
  const notes = [];
  const { rows: trunc } = await owner.query(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name,
            EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) e
                     WHERE e.privilege_type = 'TRUNCATE' AND e.grantee = 0) AS public_truncate,
            (SELECT string_agg(e.grantee::regrole::text, ', ' ORDER BY e.grantee::regrole::text)
               FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) e
              WHERE e.privilege_type = 'TRUNCATE' AND e.grantee <> 0 AND e.grantee <> c.relowner) AS other_truncate,
            EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) e
                     WHERE e.privilege_type = 'TRUNCATE' AND e.grantee = c.relowner) AS owner_entry,
            EXISTS (SELECT 1 FROM pg_trigger t
                     WHERE t.tgrelid = c.oid AND t.tgname = 'refuse_truncate' AND t.tgenabled IN ('O', 'A')
                       AND t.tgfoid = to_regprocedure('app_private.refuse_truncate()')
                       AND (t.tgtype & 1) = 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 32) <> 0) AS trigger_ok
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE format('%I.%I', n.nspname, c.relname) = ANY ($1::text[])`,
    [COMPANY_TABLES],
  );
  for (const table of COMPANY_TABLES) {
    const t = trunc.find((row) => row.name === table);
    if (!t) { problems.push(`P9 ${table}: table not found`); continue; }
    if (t.public_truncate) problems.push(`P9 TRUNCATE is explicitly granted to PUBLIC on ${table}`);
    if (t.other_truncate) problems.push(`P9 TRUNCATE is explicitly granted on ${table} to: ${t.other_truncate}`);
    if (!t.trigger_ok) problems.push(`P9 refuse_truncate trigger missing or disabled on ${table}`);
    if (t.owner_entry) notes.push(`P9 ${table}: the owner's own ACL entry includes TRUNCATE (allowed here; the trigger must stop it, see T2)`);
  }
  return { problems, notes };
}

/**
 * Sorts an error into "trigger" (the TARGET table's own refuse_truncate trigger:
 * code 42501 and exactly its message for that table), "trigger on another
 * table", "privilege", "foreign key" or a code. The message is compared as a
 * whole string, never with a pattern, and is never printed.
 */
function truncateOutcome(error, target) {
  const code = pgCode(error);
  const message = typeof error?.message === "string" ? error.message : "";
  if (code === "42501" && message === `TRUNCATE is not allowed on ${target}`) return "trigger";
  if (code === "42501" && COMPANY_TABLES.some((t) => t !== target && message === `TRUNCATE is not allowed on ${t}`)) {
    return "trigger on another table";
  }
  if (code === "42501" && message.startsWith("permission denied")) return "privilege";
  if (code === "0A000") return "foreign key";
  return `other (code ${code})`;
}

/**
 * T1/T2: dev-only owner TRUNCATE test. Every attempt runs in its OWN transaction,
 * which re-checks the branch first and is always rolled back.
 *
 * The table owner may hold TRUNCATE authority by virtue of owning the table (its
 * own ACL entry, or the ability to grant it to itself at any time). These tests
 * do NOT try to prove the owner has no privilege. They prove that the
 * refuse_truncate trigger ON THE TARGET TABLE stops the owner anyway:
 *   T1 the owner, as it is, runs TRUNCATE ONLY <target>: the table must not be
 *      truncated. Any refusal is accepted (trigger, missing privilege, or a
 *      foreign-key refusal for tables other tables point at); only success fails.
 *   T2 no CASCADE is used. Instead, inside the transaction:
 *      1. the full closure of relations the statement could affect is read from
 *         the catalog: foreign-key dependents (pg_constraint) AND inheritance
 *         children and partitions (pg_inherits), transitively and in any mix
 *         (a partition of a dependent, a dependent of a partition, ...);
 *      2. if ANY of them is outside the reviewed ten company tables, the attempt
 *         is NOT run and reported as a failure, so the test can never reach an
 *         unrelated table;
 *      3. if ANY of them lacks the enabled refuse_truncate trigger, the attempt
 *         is NOT run and reported as a failure;
 *      4. the owner grants itself TRUNCATE on exactly that closure (nothing
 *         else), so no privilege check can be what stops it;
 *      5. it runs TRUNCATE <target>, <other top-level relations> RESTRICT:
 *         <target> FIRST, so <target>'s BEFORE TRUNCATE trigger is the first one
 *         PostgreSQL fires; relations reached automatically through an
 *         inheritance parent in the closure are not listed again (PostgreSQL
 *         adds them itself, and every one of them is in the verified closure);
 *      6. it must fail with code 42501 AND a message that is exactly
 *         "TRUNCATE is not allowed on <target>", i.e. raised by the target's own
 *         trigger. A refusal naming another table, a privilege error, a
 *         foreign-key error, a lock timeout or success all FAIL.
 *   Each attempt sets lock_timeout = 5s locally, so a busy table fails fast.
 * Returns a list of problems; an empty list = the trigger protects all 10 tables.
 */
async function ownerTruncateTest(owner) {
  const problems = [];

  /**
   * One attempt in its own transaction: branch re-check, a 5-second lock
   * timeout (so a busy table makes the attempt fail fast instead of waiting),
   * the attempt, then ROLLBACK, always.
   */
  async function inOwnTransaction(run) {
    await owner.query("BEGIN");
    try {
      const [{ branch }] = (await owner.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
      if (branch !== expectedBranch || branch !== process.env.NEON_DEV_BRANCH_ID) return { outcome: "branch check failed (not run)" };
      await owner.query("SET LOCAL lock_timeout = '5s'"); // ends with this transaction
      return await run();
    } finally {
      await owner.query("ROLLBACK"); // undoes the temporary grants and any effect, always
    }
  }
  /** Runs one TRUNCATE statement and classifies the result against the target table. */
  async function tryTruncate(sql, target) {
    try {
      await owner.query(sql); // only reviewed table names, quoted by ident()
      return "succeeded";
    } catch (error) {
      return truncateOutcome(error, target);
    }
  }
  /**
   * Every relation a TRUNCATE of `target` could affect, target included, as one
   * closure over two kinds of edge, followed transitively and in any mix:
   *   - foreign keys: a table that references a relation in the closure
   *     (PostgreSQL refuses to truncate a referenced table without it);
   *   - inheritance and partitions (pg_inherits): a child or partition of a
   *     relation in the closure (a TRUNCATE without ONLY would include it).
   * UNION removes duplicates, so cycles and self-references end the recursion.
   * For each relation: its name, its kind, and whether it has the enabled
   * statement-level BEFORE TRUNCATE trigger refuse_truncate.
   */
  async function truncateClosure(target) {
    const { rows } = await owner.query(TRUNCATE_CLOSURE_SQL, [ident(target)]);
    return rows;
  }

  // T1 the owner as it is: the target must not be truncated, whatever refuses it.
  for (const table of COMPANY_TABLES) {
    const { outcome } = await inOwnTransaction(async () => ({
      outcome: await tryTruncate(`TRUNCATE ONLY ${ident(table)}`, table),
    }));
    const ok = ["trigger", "privilege", "foreign key"].includes(outcome);
    console.log(`${ok ? "PASS" : "FAIL"}  T1 owner TRUNCATE ONLY ${table} -> refused by ${outcome} (expected: refused)`);
    if (!ok) problems.push(`T1 owner TRUNCATE ONLY of ${table} was not refused (${outcome})`);
  }

  // T2 the owner WITH TRUNCATE granted on exactly the tables in the statement:
  //    only the target's own trigger may stop it.
  for (const table of COMPANY_TABLES) {
    const { outcome, list } = await inOwnTransaction(async () => {
      // Closure, checks (all affected relations in the ten, all with the
      // trigger) and the target-first top-level list come from buildTruncatePlan.
      const plan = buildTruncatePlan(table, await truncateClosure(table), COMPANY_TABLES);
      if (plan.error) return { outcome: `not run: ${plan.error}` };
      // Grant on EVERY affected relation (descendants are truncated too); undone by ROLLBACK.
      for (const t of plan.affected) await owner.query(`GRANT TRUNCATE ON ${ident(t)} TO CURRENT_USER`);
      // No ONLY: PostgreSQL adds each listed relation's inheritance descendants
      // itself, and all of them are in the verified closure. Descendants are
      // therefore not listed a second time. Never CASCADE; RESTRICT refuses if
      // any relation outside the closure references one inside it.
      const sql = `TRUNCATE ${plan.statementTables.map(ident).join(", ")} RESTRICT`;
      return { outcome: await tryTruncate(sql, table), list: plan.statementTables };
    });
    const ok = outcome === "trigger";
    const listed = list ? ` [statement covered: ${list.join(", ")}]` : "";
    console.log(`${ok ? "PASS" : "FAIL"}  T2 owner TRUNCATE ${table} with TRUNCATE granted -> ${outcome === "trigger" ? `blocked by ${table}'s own trigger` : outcome}${listed}`);
    if (!ok) problems.push(`T2 the refuse_truncate trigger on ${table} did not stop the owner's TRUNCATE (${outcome})`);
  }

  // The temporary grants were rolled back: re-check P9 read-only.
  await owner.query("BEGIN READ ONLY");
  try {
    const after = await truncateProtection(owner);
    problems.push(...after.problems.map((p) => `after T1/T2 rollback: ${p}`));
  } finally {
    await owner.query("ROLLBACK");
  }
  return problems;
}

// ---- as the owner: branch guard (P1), preflight (P2-P9), set the password -------
const ownerPool = new Pool({ connectionString: process.env.DATABASE_URL });
const owner = await ownerPool.connect().catch((error) => fail(`could not connect: ${safe(error)}`));
const password = newPassword();
if (!PASSWORD_SHAPE.test(password)) fail("internal error: unexpected password shape; nothing was changed");
let appUrl;
let tenants = [];
let expected = {};
try {
  const { rows: branchRows } = await owner.query(
    "SELECT current_setting('neon.branch_id', true) AS branch, current_user AS who",
  );
  if (branchRows[0]?.branch !== expectedBranch) {
    fail(`P1 the database reports branch ${branchRows[0]?.branch ?? "(unknown)"}, not ${expectedBranch}; nothing was changed`);
  }
  // P1 identity: the session user must be exactly the user in DATABASE_URL.
  let urlUser;
  try {
    urlUser = decodeURIComponent(ownerUrl.username);
  } catch {
    fail("P1 the user name in DATABASE_URL cannot be decoded; nothing was changed");
  }
  if (!urlUser || branchRows[0]?.who !== urlUser) {
    fail("P1 current_user does not match the user in DATABASE_URL; nothing was changed");
  }
  console.log(`P1 branch ${expectedBranch} and connecting user: confirmed`);

  await owner.query("BEGIN READ ONLY");
  const result = await preflight(owner);
  await owner.query("ROLLBACK");
  for (const w of result.warnings) console.log(`WARN  ${w}`);
  for (const n of result.notes) console.log(`NOTE  ${n}`);
  if (result.problems.length > 0) {
    fail(`preflight failed; nothing was changed:\n  - ${result.problems.join("\n  - ")}`);
  }
  tenants = result.tenants;
  expected = result.expected;
  console.log(`P2-P9 preflight: passed; companies found in the data: ${tenants.length}`);

  // T1/T2 dev-only owner TRUNCATE test (rolled back). Any failure: no password change.
  const truncateProblems = await ownerTruncateTest(owner);
  if (truncateProblems.length > 0) {
    fail(`TRUNCATE protection test failed; the password was NOT changed:\n  - ${truncateProblems.join("\n  - ")}`);
  }
  console.log("T1-T2 owner TRUNCATE test: passed (all rolled back)");

  // Set the password. Plain text, as Neon requires; safe in quotes only because of PASSWORD_SHAPE.
  await owner.query(`ALTER ROLE ${ROLE} WITH PASSWORD '${password}'`);
  console.log(`${ROLE}: password set (value not shown)`);

  const url = new URL(process.env.DATABASE_URL);
  url.username = ROLE;
  url.password = password; // URL-safe characters only, so nothing needs escaping
  appUrl = url.toString();
} catch (error) {
  await owner.query("ROLLBACK").catch(() => {});
  fail(safe(error));
} finally {
  owner.release();
  await ownerPool.end();
}

// ---- save APP_DATABASE_URL in .dev.vars (temporary file, then rename) ----------
try {
  const line = `${VARIABLE}="${appUrl}"`;
  const next = existing === 1
    ? envText.replace(linePattern, () => line)
    : `${envText}${envText.endsWith("\n") || envText === "" ? "" : lineEnding}${line}${lineEnding}`;
  const temporary = `${ENV_FILE}.tmp`;
  await writeFile(temporary, next, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, ENV_FILE);
  console.log(`${VARIABLE}: saved in .dev.vars (value not shown)`);
} catch {
  fail("the password was set but .dev.vars could not be updated; run again with --rotate to set a new one");
}

// ---- smoke tests AS stockroom_app (S1-S5); every transaction is rolled back ----
const appPool = new Pool({ connectionString: appUrl });
const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
const report = (status, text) => {
  counts[status] += 1;
  console.log(`${status}  ${text}`);
};
const label = (tenant) => `company ${tenants.indexOf(tenant) + 1}`; // never print company ids

/** One transaction that is always rolled back. readOnly: false only for S5. */
async function rolledBack(app, readOnly, run) {
  await app.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
  try {
    return await run();
  } finally {
    await app.query("ROLLBACK");
  }
}
/** Runs one statement inside a savepoint; returns "ok" or the Postgres error code. */
async function attempt(app, text, params) {
  await app.query("SAVEPOINT attempt");
  try {
    await app.query(text, params);
    await app.query("RELEASE SAVEPOINT attempt");
    return "ok";
  } catch (error) {
    await app.query("ROLLBACK TO SAVEPOINT attempt");
    return pgCode(error);
  }
}

try {
  const app = await appPool.connect();
  try {
    // S1 login
    const who = await rolledBack(app, true, async () =>
      (await app.query("SELECT current_user AS who, current_setting('neon.branch_id', true) AS branch")).rows[0]);
    report(who.who === ROLE && who.branch === expectedBranch ? "PASS" : "FAIL", `S1 logs in as ${ROLE} on ${expectedBranch}`);

    for (const table of COMPANY_TABLES) {
      if (!WANT_SELECT.includes(table)) {
        // S4 not granted at all: must be refused, not merely empty
        const code = await rolledBack(app, true, () => attempt(app, `SELECT 1 FROM ${ident(table)} LIMIT 1`, []));
        report(code === "42501" ? "PASS" : "FAIL", `S4 ${table}: refused (code ${code}, expected 42501)`);
        continue;
      }
      // S2 fail closed: no company set, and an empty company setting
      const none = await rolledBack(app, true, async () =>
        (await app.query(`SELECT count(*)::int AS n FROM ${ident(table)}`)).rows[0].n);
      report(none === 0 ? "PASS" : "FAIL", `S2 ${table}: no company set -> ${none} rows (expected 0)`);
      const empty = await rolledBack(app, true, async () => {
        await app.query("SELECT set_config('app.tenant_id', '', true)");
        return (await app.query(`SELECT count(*)::int AS n FROM ${ident(table)}`)).rows[0].n;
      });
      report(empty === 0 ? "PASS" : "FAIL", `S2 ${table}: empty company setting -> ${empty} rows (expected 0)`);

      // S3 each company sees exactly its own rows and none of another's
      for (const tenant of tenants) {
        const seen = await rolledBack(app, true, async () => {
          await app.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
          return (await app.query(
            `SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id IS DISTINCT FROM $1)::int AS foreign_rows
               FROM ${ident(table)}`,
            [tenant],
          )).rows[0];
        });
        const want = expected[table][tenant];
        report(seen.n === want && seen.foreign_rows === 0 ? "PASS" : "FAIL",
          `S3 ${table}: ${label(tenant)} -> ${seen.n} rows (expected ${want}), other companies' rows ${seen.foreign_rows} (expected 0)`);
      }
    }

    // S4 the migration log is refused too
    const migrations = await rolledBack(app, true, () => attempt(app, "SELECT 1 FROM public.schema_migrations LIMIT 1", []));
    report(migrations === "42501" ? "PASS" : "FAIL", `S4 public.schema_migrations: refused (code ${migrations}, expected 42501)`);

    // S5 writes, all rolled back. Needs two companies and source rows that company 1 can see.
    if (tenants.length < 2) {
      report("SKIP", "S5 write isolation: fewer than 2 companies in the data");
    } else {
      const [first, second] = tenants;
      await rolledBack(app, false, async () => {
        await app.query("SELECT set_config('app.tenant_id', $1, true)", [first]);
        const customer = (await app.query("SELECT customer_id FROM public.customers LIMIT 1")).rows[0];
        const order = (await app.query("SELECT order_id FROM public.orders LIMIT 1")).rows[0];
        const product = (await app.query("SELECT product_id, unit_price FROM public.products LIMIT 1")).rows[0];
        const probeId = `rls-probe-${randomBytes(6).toString("hex")}`; // a new order id that cannot exist yet

        if (!customer) {
          report("SKIP", `S5 orders: ${label(first)} has no visible customer to build a test order from`);
        } else {
          const insertOrder = "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, current_date)";
          const own = await attempt(app, insertOrder, [first, probeId, customer.customer_id]);
          report(own === "ok" ? "PASS" : "FAIL", `S5 orders: ${label(first)} inserting its own order -> ${own} (expected ok; rolled back)`);
          const cross = await attempt(app, insertOrder, [second, `${probeId}-x`, customer.customer_id]);
          report(cross === "42501" ? "PASS" : "FAIL",
            `S5 orders: ${label(first)} inserting an order labelled ${label(second)} -> ${cross} (expected 42501)`);
        }

        if (!order || !product) {
          report("SKIP", `S5 order_items: ${label(first)} has no visible order or product to build a test line from`);
        } else {
          const cross = await attempt(app,
            "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, $4)",
            [second, order.order_id, product.product_id, product.unit_price]);
          report(cross === "42501" ? "PASS" : "FAIL",
            `S5 order_items: ${label(first)} inserting a line labelled ${label(second)} -> ${cross} (expected 42501)`);
        }

        if (!customer) {
          report("SKIP", "S5 no company: no visible customer to build a test order from");
        } else {
          await app.query("SELECT set_config('app.tenant_id', '', true)");
          const noCompany = await attempt(app,
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, current_date)",
            [first, `${probeId}-n`, customer.customer_id]);
          report(noCompany === "42501" ? "PASS" : "FAIL",
            `S5 orders: insert with no company set -> ${noCompany} (expected 42501)`);
        }
      });
    }
  } finally {
    app.release();
  }
} catch (error) {
  report("FAIL", `could not run the smoke tests: ${safe(error)}`);
} finally {
  await appPool.end();
}
console.log(`smoke tests: ${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped`);
if (counts.FAIL > 0) fail(`${counts.FAIL} check(s) failed; the password is set and saved, but do not use this branch until they pass`);
console.log("done");
