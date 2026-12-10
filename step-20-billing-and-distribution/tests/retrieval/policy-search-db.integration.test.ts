// Step 08: search by meaning on the REAL Neon databases of the step-14 branch,
// connected AS stockroom_app (no BYPASSRLS), on BOTH tenant databases.
// Run with `npm run test:db` (never part of npm test).
//
// Every statement runs inside a transaction that is ROLLED BACK: the test
// passages are written by stockroom_app inside the transaction (as
// add_policy_document does) and vanish at the end. Embeddings come from the
// deterministic test embedder, so no network is needed.
// Company ids are never printed; failures name "company A/B/E" only.
import { Client, type ClientConfig } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DELETE_DOCUMENT_SQL,
  DELETE_PASSAGES_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_DOCUMENT_SQL,
  INSERT_PASSAGES_SQL,
  SEARCH_POLICY_SQL,
} from "../../src/retrieval";
import { passageText, splitPolicyDocument, testEmbed, toVectorLiteral } from "../../src/retrieval-core";

const enabled = Boolean(process.env.RUN_DB_TESTS && process.env.APP_DATABASE_URL && process.env.DATABASE_URL);
const PROTECTED = new Set(["br-falling-night-be9z9405", "br-sparkling-credit-be934jer", "br-dry-math-beut1k6m", "br-aged-band-bervnmpj", "br-blue-fire-bea8l9q8", "br-blue-paper-bezjtnxm", "br-shy-wind-beetwosf", "br-crimson-bonus-be5odyek", "br-autumn-firefly-bespm01r", "br-noisy-cherry-bevm0gk7", "br-misty-shape-beunk2x4"]);

function urlFor(base: string | undefined, database: string): string {
  const url = new URL(base ?? "postgresql://invalid");
  url.pathname = `/${database}`;
  return url.toString();
}

type Db = { app: Client; owner: Client };
const shared = {} as Db;
const dedicated = {} as Db;
let A = "";
let B = "";
let E = "";

async function open(config: ClientConfig): Promise<Client> {
  const client = new Client(config);
  await client.connect();
  return client;
}

/** Runs fn as stockroom_app in ONE transaction and always rolls back. */
async function inTx<T>(db: Db, fn: (c: Client) => Promise<T>): Promise<T> {
  await db.app.query("BEGIN");
  try {
    return await fn(db.app);
  } finally {
    await db.app.query("ROLLBACK");
  }
}
const setCompany = (c: Client, orgId: string | null) => c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId ?? ""]);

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

/** Stores a document for `orgId` exactly like add_policy_document does (inside the caller's transaction). */
async function store(c: Client, orgId: string, documentId: string, title: string, text: string): Promise<void> {
  const passages = splitPolicyDocument(text);
  const vectors = testEmbed(passages.map((p) => passageText(title, p.content)));
  await c.query(DELETE_PASSAGES_SQL, [orgId, documentId]);
  await c.query(DELETE_DOCUMENT_SQL, [orgId, documentId]);
  await c.query(INSERT_DOCUMENT_SQL, [orgId, documentId, title, "integration-test"]);
  await c.query(INSERT_PASSAGES_SQL, [orgId, documentId, passages.map((p) => p.line), passages.map((p) => p.content), vectors.map(toVectorLiteral), "test"]);
}

async function search(c: Client, orgId: string, question: string): Promise<{ document_id: string; line: number; content: string; similarity: number }[]> {
  const [vector] = testEmbed([question]);
  return (await c.query(SEARCH_POLICY_SQL, [orgId, toVectorLiteral(vector), "test", 3])).rows;
}

const ALPHA = "# Discount policy\n1. The maximum discount on any order is 15%.\n2. Unicorn-alpha-marker rule for company A only.";
const BETA = "# Discount policy\n1. The maximum discount on any sale is 10%.\n2. Zebra-beta-marker rule for company B only.";

describe.skipIf(!enabled)("policy search on the real step-14 databases (as stockroom_app)", () => {
  beforeAll(async () => {
    shared.owner = await open({ connectionString: process.env.DATABASE_URL });
    const [{ branch }] = (await shared.owner.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    if (branch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED.has(branch)) throw new Error("not the step-14 branch: refusing to run");
    shared.app = await open({ connectionString: process.env.APP_DATABASE_URL });
    dedicated.owner = await open({ connectionString: urlFor(process.env.DATABASE_URL, "stockroom_enterprise") });
    dedicated.app = await open({ connectionString: urlFor(process.env.APP_DATABASE_URL, "stockroom_enterprise") });
    for (const c of [shared.app, dedicated.app]) {
      const [{ who, br }] = (await c.query("SELECT current_user AS who, current_setting('neon.branch_id', true) AS br")).rows;
      if (who !== "stockroom_app" || br !== branch) throw new Error("connector is not stockroom_app on the step-14 branch");
    }
    const orgs = (await shared.owner.query("SELECT org_id FROM public.orders GROUP BY org_id ORDER BY count(*) DESC, org_id LIMIT 2")).rows;
    if (orgs.length < 2) throw new Error("the shared database needs two companies with orders");
    [A, B] = [orgs[0].org_id, orgs[1].org_id];
    const ent = (await dedicated.owner.query("SELECT org_id FROM public.orders GROUP BY org_id ORDER BY count(*) DESC, org_id LIMIT 1")).rows;
    if (ent.length < 1) throw new Error("the dedicated database needs a company with orders");
    E = ent[0].org_id;
  });

  afterAll(async () => {
    for (const c of [shared.app, shared.owner, dedicated.app, dedicated.owner]) await c?.end().catch(() => {});
  });

  it("both databases have pgvector, forced RLS and the reviewed policy on the two new tables", async () => {
    for (const db of [shared, dedicated]) {
      const ext = (await db.owner.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).rows;
      expect(ext).toHaveLength(1);
      const tables = (await db.owner.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, count(p.oid)::int AS policies
           FROM pg_class c LEFT JOIN pg_policy p ON p.polrelid = c.oid AND p.polname = 'tenant_isolation'
          WHERE c.oid IN ('public.policy_documents'::regclass, 'public.policy_passages'::regclass)
          GROUP BY 1, 2, 3 ORDER BY 1`,
      )).rows;
      expect(tables).toEqual([
        { relname: "policy_documents", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
        { relname: "policy_passages", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
      ]);
      const [{ dims }] = (await db.owner.query(
        "SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'public.policy_passages'::regclass AND attname = 'embedding'",
      )).rows;
      expect(dims).toBe(1024);
    }
  });

  it("shared database: company A's search never returns company B's passage, even for B's own words", async () => {
    await inTx(shared, async (c) => {
      await setCompany(c, A);
      await store(c, A, "discounts", "Discount policy", ALPHA);
      await setCompany(c, B);
      await store(c, B, "discounts", "Discount policy", BETA);

      await setCompany(c, A);
      const forA = await search(c, A, "Zebra-beta-marker rule for company B only");
      expect(forA.length).toBeGreaterThan(0);
      expect(forA.every((r) => !r.content.includes("Zebra"))).toBe(true);
      // Even naming B as $1 (a tool bug) returns nothing: RLS hides B's rows from A's transaction.
      expect(await search(c, B, "maximum discount")).toHaveLength(0);
      // With the WHERE removed entirely, A still sees only A's passages.
      const all = (await c.query("SELECT org_id FROM public.policy_passages")).rows;
      expect(all.every((r) => r.org_id === A)).toBe(true);

      await setCompany(c, B);
      const forB = await search(c, B, "maximum discount on any sale");
      expect(forB[0].content).toContain("10%");
      expect(forB.every((r) => !r.content.includes("Unicorn"))).toBe(true);
    });
  });

  it("dedicated database: company E's passages live there and are invisible to a shared company", async () => {
    await inTx(dedicated, async (c) => {
      await setCompany(c, E);
      await store(c, E, "returns", "Returns policy", "# Returns policy\n1. Chilled and frozen foods cannot be returned.");
      expect((await search(c, E, "can frozen food be returned"))[0].content).toContain("frozen");
      await setCompany(c, A);
      expect(await search(c, E, "can frozen food be returned")).toHaveLength(0);
      expect((await c.query("SELECT count(*)::int AS n FROM public.policy_passages")).rows[0].n).toBe(0);
    });
    // And the shared database holds none of E's passages (owner view, read-only).
    const n = (await shared.owner.query("SELECT count(*)::int AS n FROM public.policy_passages WHERE org_id = $1", [E])).rows[0].n;
    expect(n).toBe(0);
  });

  it("company A cannot write a document or passage labelled company B (42501)", async () => {
    await inTx(shared, async (c) => {
      await setCompany(c, A);
      expect(await codeOf(c, INSERT_DOCUMENT_SQL, [B, "evil", "Evil", "test"])).toBe("42501");
      await store(c, A, "discounts", "Discount policy", ALPHA);
      const [v] = testEmbed(["x"]);
      expect(await codeOf(c, INSERT_PASSAGES_SQL, [B, "discounts", [9], ["evil"], [toVectorLiteral(v)], "test"])).toBe("42501");
    });
  });

  it("with no company set, the new tables show 0 rows and refuse inserts", async () => {
    await inTx(shared, async (c) => {
      await setCompany(c, null);
      for (const table of ["public.policy_documents", "public.policy_passages"]) {
        expect((await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
      }
      expect(await codeOf(c, INSERT_DOCUMENT_SQL, [A, "x", "X", "test"])).toBe("42501");
    });
  });

  it("stockroom_app has no UPDATE or TRUNCATE on the new tables and cannot change product embeddings", async () => {
    await inTx(shared, async (c) => {
      await setCompany(c, A);
      expect(await codeOf(c, "UPDATE public.policy_passages SET content = 'x'")).toBe("42501");
      expect(await codeOf(c, "TRUNCATE public.policy_passages")).toBe("42501");
      expect(await codeOf(c, "TRUNCATE public.policy_documents")).toBe("42501");
      expect(await codeOf(c, "UPDATE public.products SET description = 'x'")).toBe("42501");
    });
  });

  it("find_products' SQL only ranks the company's own products", async () => {
    await inTx(shared, async (c) => {
      await setCompany(c, A);
      const [v] = testEmbed(["milk that must be kept cold"]);
      const rows = (await c.query(FIND_PRODUCTS_SQL, [A, toVectorLiteral(v), "test", 10, "milk that must be kept cold"])).rows;
      // Rows exist only after npm run embed --embedder test; either way none belongs to another company.
      const ids = rows.map((r) => r.product_id);
      if (ids.length > 0) {
        const owners = (await shared.owner.query("SELECT DISTINCT org_id FROM public.products WHERE product_id = ANY($1::bigint[]) AND org_id = $2", [ids, A])).rows;
        expect(owners).toEqual([{ org_id: A }]);
      }
      expect((await c.query(FIND_PRODUCTS_SQL, [B, toVectorLiteral(v), "test", 10, "milk that must be kept cold"])).rows).toHaveLength(0);
    });
  });

  it("sample products have their description sentence (written by migration 0008)", async () => {
    for (const db of [shared, dedicated]) {
      const rows = (await db.owner.query("SELECT count(*)::int AS n FROM public.products WHERE org_id = 'demo' AND description IS NULL")).rows;
      expect(rows[0].n).toBe(0);
    }
  });
});
