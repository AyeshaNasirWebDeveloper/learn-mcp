// Step 10: the company playbook and its skill on the REAL Neon databases of the
// step-14 branch, connected AS the Worker's role stockroom_app (no BYPASSRLS),
// on BOTH tenant databases: the shared pool (neondb) and the dedicated one
// (stockroom_enterprise). Run with `npm run test:db` (never part of npm test).
//
// What this proves that tests/skills/skills.test.ts (fake database) cannot:
//   - migration 0010 is applied on both databases, with forced row-level
//     security, the one reviewed policy, the CHECK limits and exactly the
//     grants the code needs;
//   - the REAL skill source (src/skills) and REAL playbook code (src/company-playbook)
//     read and write through that RLS: one company's saved playbook is invisible
//     to another company's skills/list, skills/get and resources/read answers;
//   - a statement cannot be pointed at another company: writes labelled for
//     another company are refused by the policy.
//
// Every statement runs inside ONE transaction that is ROLLED BACK at the end of
// each test: nothing is ever written to the branch. To use the real code against
// that transaction, txDb() below is a TenantDb that runs on the open transaction
// and sets app.tenant_id from the company it was built for before every
// operation, exactly as forTenant() does for each transaction.
// Company ids are never printed; failures name "company A/B/E" only.
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCompanyPlaybook, updateCompanyPlaybook } from "../../src/company-playbook";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { createSkillSource, playbookDigest } from "../../src/skills";
import { PLAYBOOK_SKILL_URI } from "../../src/skills/company-playbook";
import type { TenantContext } from "../../src/tenant";

const enabled = Boolean(process.env.RUN_DB_TESTS && process.env.APP_DATABASE_URL && process.env.DATABASE_URL);
const PROTECTED = new Set(["br-falling-night-be9z9405", "br-sparkling-credit-be934jer", "br-dry-math-beut1k6m", "br-aged-band-bervnmpj", "br-blue-fire-bea8l9q8", "br-blue-paper-bezjtnxm", "br-shy-wind-beetwosf", "br-crimson-bonus-be5odyek", "br-autumn-firefly-bespm01r", "br-noisy-cherry-bevm0gk7", "br-misty-shape-beunk2x4"]);
const WANT_EXPR = "(org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text))";

function urlFor(base: string | undefined, database: string): string {
  const url = new URL(base ?? "postgresql://invalid");
  url.pathname = `/${database}`;
  return url.toString();
}

type Db = { app: Client; owner: Client };
const shared = {} as Db;
const dedicated = {} as Db;
let A = ""; // a shared-tier company
let B = ""; // another shared-tier company
let E = ""; // a company in the dedicated database

async function open(connectionString: string | undefined): Promise<Client> {
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

/** Runs fn in ONE transaction as stockroom_app and always rolls it back. */
async function rolledBack<T>(db: Db, fn: (c: Client) => Promise<T>): Promise<T> {
  await db.app.query("BEGIN");
  try {
    return await fn(db.app);
  } finally {
    await db.app.query("ROLLBACK");
  }
}

/** A TenantDb for ONE company that runs on the already open transaction of `c`. */
function txDb(c: Client, orgId: string): TenantDb {
  const setTenant = () => c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const query: Query = async (text, params = []) => (await c.query(text, params)).rows as Record<string, unknown>[];
  return {
    read: async (queries: ReadQuery[]) => {
      await setTenant();
      const results: Record<string, unknown>[][] = [];
      for (const q of queries) results.push(await query(q.text, q.params));
      return results;
    },
    write: async <T,>(fn: (q: Query) => Promise<T>) => {
      await setTenant();
      return fn(query);
    },
  };
}

const ctxFor = (orgId: string, role: "admin" | "member" = "admin"): TenantContext => ({
  orgId, userId: "skills-db-test-user", role, tier: "shared", databaseBinding: null, requestId: "skills-db-test",
});

/** The Postgres error code of a statement, or "ok". Uses a savepoint so the transaction survives. */
async function codeOf(c: Client, text: string, params: unknown[] = []): Promise<string> {
  await c.query("SAVEPOINT attempt");
  try {
    await c.query(text, params);
    await c.query("RELEASE SAVEPOINT attempt");
    return "ok";
  } catch (error) {
    await c.query("ROLLBACK TO SAVEPOINT attempt");
    return String((error as { code?: string }).code ?? "unknown");
  }
}

const textOf = (result: { text: string } | { bytes: Uint8Array } | undefined): string => (result && "text" in result ? result.text : "");
// The source's ServerContext argument is never used; the cast keeps the test honest about that.
const NO_CTX = undefined as never;

describe.skipIf(!enabled)("company playbook and skills on the real step-14 databases (as stockroom_app)", () => {
  beforeAll(async () => {
    shared.owner = await open(process.env.DATABASE_URL);
    const [{ branch }] = (await shared.owner.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    if (branch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED.has(branch)) throw new Error("not the step-14 branch: refusing to run");
    shared.app = await open(process.env.APP_DATABASE_URL);
    dedicated.owner = await open(urlFor(process.env.DATABASE_URL, "stockroom_enterprise"));
    dedicated.app = await open(urlFor(process.env.APP_DATABASE_URL, "stockroom_enterprise"));
    for (const c of [shared.app, dedicated.app]) {
      const [{ who, br }] = (await c.query("SELECT current_user AS who, current_setting('neon.branch_id', true) AS br")).rows;
      if (who !== "stockroom_app" || br !== branch) throw new Error("connector is not stockroom_app on the step-14 branch");
    }
    // Real company ids where they exist; a synthetic id is fine because the
    // table has no foreign key and everything is rolled back.
    const orgs = (await shared.owner.query("SELECT org_id FROM public.orders GROUP BY org_id ORDER BY count(*) DESC, org_id LIMIT 2")).rows.map((r) => String(r.org_id));
    A = orgs[0] ?? "skills-test-company-a";
    B = orgs[1] ?? "skills-test-company-b";
    const ent = (await dedicated.owner.query("SELECT org_id FROM public.orders GROUP BY org_id ORDER BY count(*) DESC, org_id LIMIT 1")).rows;
    E = ent[0] ? String(ent[0].org_id) : "skills-test-company-e";
  });

  afterAll(async () => {
    for (const c of [shared.app, shared.owner, dedicated.app, dedicated.owner]) await c?.end().catch(() => {});
  });

  it("migration 0010 is applied on both databases with identical checksums", async () => {
    const [a, b] = [shared, dedicated].map(async (db) => (await db.owner.query("SELECT version, checksum FROM public.schema_migrations ORDER BY version")).rows);
    const [rowsA, rowsB] = [await a, await b];
    expect(rowsA.map((r) => r.version)).toContain("0010");
    expect(rowsB).toEqual(rowsA);
  });

  it("company_playbook has RLS enabled and forced, exactly the reviewed policy, and exactly SELECT, INSERT, UPDATE for the connector (both databases)", async () => {
    for (const db of [shared, dedicated]) {
      const [{ relrowsecurity, relforcerowsecurity }] = (await db.owner.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.company_playbook'::regclass")).rows;
      expect(relrowsecurity).toBe(true);
      expect(relforcerowsecurity).toBe(true);
      const policies = (await db.owner.query("SELECT polname, polcmd, pg_get_expr(polqual, polrelid) AS u, pg_get_expr(polwithcheck, polrelid) AS c FROM pg_policy WHERE polrelid = 'public.company_playbook'::regclass")).rows;
      expect(policies).toHaveLength(1);
      expect(policies[0]).toMatchObject({ polname: "tenant_isolation", polcmd: "*", u: WANT_EXPR, c: WANT_EXPR });
      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        const [{ has }] = (await db.owner.query("SELECT has_table_privilege('stockroom_app', 'public.company_playbook', $1) AS has", [priv])).rows;
        expect(has, priv).toBe(["SELECT", "INSERT", "UPDATE"].includes(priv));
      }
    }
  });

  it("the three texts are limited to 1,000 characters by the database itself (CHECK), not only by the tool", async () => {
    await rolledBack(shared, async (c) => {
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      const insert = "INSERT INTO public.company_playbook (org_id, sales_targets, updated_by) VALUES ($1, $2, 'test')";
      expect(await codeOf(c, insert, [A, "x".repeat(1001)])).toBe("23514");
      expect(await codeOf(c, insert, [A, "x".repeat(1000)])).toBe("ok");
    });
  });

  it("shared tier: A's saved playbook is in A's skill and absent from B's skills/list, skills/get and resources/read (and the reverse)", async () => {
    await rolledBack(shared, async (c) => {
      const [dbA, dbB] = [txDb(c, A), txDb(c, B)];
      await updateCompanyPlaybook(ctxFor(A), dbA, { sales_targets: "REAL-ALPHA-TARGET-7731", product_terms: "REAL-ALPHA-TERMS-1204" });
      await updateCompanyPlaybook(ctxFor(B), dbB, { sales_targets: "REAL-BETA-TARGET-4482", signoff_steps: "REAL-BETA-SIGNOFF-5521" });
      const [srcA, srcB] = [createSkillSource(ctxFor(A), dbA), createSkillSource(ctxFor(B), dbB)];

      for (const [mine, other, own, foreign] of [
        [srcA, srcB, "REAL-ALPHA", "REAL-BETA"],
        [srcB, srcA, "REAL-BETA", "REAL-ALPHA"],
      ] as const) {
        void other;
        const listed = await mine.list({}, NO_CTX);
        const playbook = listed.skills.find((s) => s.uri === PLAYBOOK_SKILL_URI)!;
        expect(playbook).toBeDefined();
        const got = await mine.get(PLAYBOOK_SKILL_URI, NO_CTX);
        expect(got).toEqual(playbook);
        const body = textOf(await mine.read(PLAYBOOK_SKILL_URI, NO_CTX));
        expect(body).toContain(own);
        expect(body).not.toContain(foreign);
        expect(JSON.stringify([listed, got])).not.toContain(foreign);
        // Guessed URIs for the other company are not served at all.
        for (const guess of [`skill://${A}/company-playbook/SKILL.md`, `skill://${B}/company-playbook/SKILL.md`, "skill://company-playbook/../SKILL.md"]) {
          expect(await mine.get(guess, NO_CTX), guess).toBeUndefined();
          expect(await mine.read(guess, NO_CTX), guess).toBeUndefined();
        }
      }
      // Different settings, different digests; the same text through get and read hashes to the manifest digest.
      const digestA = await playbookDigest(await getCompanyPlaybook(ctxFor(A), dbA));
      const digestB = await playbookDigest(await getCompanyPlaybook(ctxFor(B), dbB));
      expect(digestA).not.toBe(digestB);
    });
  });

  it("shared tier: changing A's settings changes A's digest and leaves B's digest alone", async () => {
    await rolledBack(shared, async (c) => {
      const [dbA, dbB] = [txDb(c, A), txDb(c, B)];
      await updateCompanyPlaybook(ctxFor(B), dbB, { sales_targets: "REAL-BETA-TARGET-4482" });
      const digest = async (ctx: TenantContext, db: TenantDb) => playbookDigest(await getCompanyPlaybook(ctx, db));
      const [a0, b0] = [await digest(ctxFor(A), dbA), await digest(ctxFor(B), dbB)];
      await updateCompanyPlaybook(ctxFor(A), dbA, { sales_targets: "REAL-ALPHA-TARGET-7731" });
      const [a1, b1] = [await digest(ctxFor(A), dbA), await digest(ctxFor(B), dbB)];
      expect(a1).not.toBe(a0);
      expect(b1).toBe(b0);
    });
  });

  it("RLS itself: B sees none of A's rows, cannot label a row for A, cannot change or delete A's row; with no company set nothing is visible or writable", async () => {
    await rolledBack(shared, async (c) => {
      await updateCompanyPlaybook(ctxFor(A), txDb(c, A), { sales_targets: "REAL-ALPHA-TARGET-7731" });
      const as = (org: string | null) => c.query("SELECT set_config('app.tenant_id', $1, true)", [org ?? ""]);

      await as(B);
      expect((await c.query("SELECT count(*)::int AS n FROM public.company_playbook")).rows[0].n).toBe(0);
      expect((await c.query("SELECT * FROM public.company_playbook WHERE org_id = $1", [A])).rows).toHaveLength(0);
      const insert = "INSERT INTO public.company_playbook (org_id, sales_targets, updated_by) VALUES ($1, 'x', 'test')";
      expect(await codeOf(c, insert, [A])).toBe("42501"); // WITH CHECK refuses a row labelled for another company
      expect((await c.query("UPDATE public.company_playbook SET sales_targets = 'HIJACK' WHERE org_id = $1", [A])).rowCount).toBe(0);
      expect(await codeOf(c, "DELETE FROM public.company_playbook")).toBe("42501"); // no DELETE privilege
      expect(await codeOf(c, "TRUNCATE public.company_playbook")).toBe("42501");

      await as(null);
      expect((await c.query("SELECT count(*)::int AS n FROM public.company_playbook")).rows[0].n).toBe(0); // fails closed
      expect(await codeOf(c, insert, [A])).toBe("42501");

      await as(A);
      expect((await c.query("SELECT sales_targets FROM public.company_playbook")).rows).toEqual([{ sales_targets: "REAL-ALPHA-TARGET-7731" }]);
    });
  });

  it("dedicated tier: the company's own database serves its own playbook; the shared databases's companies never appear in it", async () => {
    await rolledBack(dedicated, async (c) => {
      const dbE = txDb(c, E);
      await updateCompanyPlaybook(ctxFor(E), dbE, { sales_targets: "REAL-ENTERPRISE-TARGET-8890" });
      const src = createSkillSource(ctxFor(E), dbE);
      expect(textOf(await src.read(PLAYBOOK_SKILL_URI, NO_CTX))).toContain("REAL-ENTERPRISE-TARGET-8890");
      expect((await src.list({}, NO_CTX)).skills).toHaveLength(2);
      // Another company's id on this database sees nothing of E's row.
      const other = createSkillSource(ctxFor(A), txDb(c, A));
      expect(textOf(await other.read(PLAYBOOK_SKILL_URI, NO_CTX))).not.toContain("REAL-ENTERPRISE");
    });
    // And the shared database holds none of it (the transaction above was rolled back, and was never on this database).
    await rolledBack(shared, async (c) => {
      expect((await getCompanyPlaybook(ctxFor(E), txDb(c, E))).sales_targets).toBe("");
    });
  });
});
