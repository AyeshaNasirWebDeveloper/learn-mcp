// Step 12: the import SQL (src/imports/store.ts) on the REAL Neon databases of
// the step-14 branch, through the Worker's own tenant helper forTenant() and
// connected AS stockroom_app (no BYPASSRLS). Run with `npm run test:db`.
//
// Unlike the other DB tests, these transactions COMMIT, because concurrency
// and redelivery can only be proven across real transactions. Every row they
// create belongs to test imports with fresh random ids, and afterAll deletes
// exactly those rows (owner role). Safety: the connection must be on
// NEON_DEV_BRANCH_ID, never an earlier step's branch. Company ids are read from
// the data and never printed.
//
// Proves on real Postgres with forced row-level security:
// - valid rows become orders with catalog prices; bad rows are recorded with reasons;
// - a redelivered batch writes nothing and leaves the counters unchanged;
// - two CONCURRENT deliveries of the same batch (two connections) create each
//   order once (the FOR UPDATE lock + import_rows primary key);
// - another company cannot see, lock, or write into the import;
// - refusal and dead-letter modes finish the import without writing orders;
// - the dedicated (enterprise) database has the same tables and policy.
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantDb } from "../../src/db";
import { importedOrderId } from "../../src/imports/messages";
import { STATUS_SQL, createImport, processBatch, type BatchOutcome } from "../../src/imports/store";

const enabled = Boolean(process.env.RUN_DB_TESTS && process.env.APP_DATABASE_URL && process.env.DATABASE_URL);
const PROTECTED = new Set(["br-falling-night-be9z9405", "br-sparkling-credit-be934jer", "br-dry-math-beut1k6m", "br-aged-band-bervnmpj", "br-blue-fire-bea8l9q8", "br-blue-paper-bezjtnxm", "br-shy-wind-beetwosf", "br-crimson-bonus-be5odyek", "br-autumn-firefly-bespm01r", "br-noisy-cherry-bevm0gk7", "br-misty-shape-beunk2x4"]);
const TODAY = new Date().toISOString().slice(0, 10);

function urlFor(base: string | undefined, database: string): string {
  const url = new URL(base ?? "postgresql://invalid");
  url.pathname = `/${database}`;
  return url.toString();
}

let owner: Client;
type Company = { orgId: string; userId: string; customer: number; product: number; price: string; db: TenantDb };
let A: Company;
let B: Company;
const created: { orgId: string; importId: string }[] = [];

async function company(orgId: string, userId: string): Promise<Company> {
  const customer = (await owner.query("SELECT min(customer_id)::int AS id FROM public.customers WHERE org_id = $1", [orgId])).rows[0].id;
  const p = (await owner.query("SELECT product_id::int AS id, unit_price::text AS price FROM public.products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [orgId])).rows[0];
  return { orgId, userId, customer, product: p.id, price: p.price, db: forTenant(process.env.APP_DATABASE_URL!, orgId) };
}

async function newImport(c: Company, total: number): Promise<string> {
  const importId = crypto.randomUUID();
  created.push({ orgId: c.orgId, importId });
  await c.db.write((q) => createImport(q, { orgId: c.orgId, importId, userId: c.userId, totalRows: total, batchCount: Math.ceil(total / 50) }));
  return importId;
}

const row = (c: Company, n: number, qty = 2) => ({ n, f: ["2024-06-01", String(c.customer), String(c.product), String(qty)] });
const run = (c: Company, importId: string, rows: { n: number; f: string[] }[], mode: Parameters<typeof processBatch>[2] = { kind: "import", today: TODAY }, as: Company = c) =>
  as.db.write((q) => processBatch(q, { orgId: as.orgId, userId: c.userId, importId, rows }, mode));
const count = async (sql: string, params: unknown[]) => Number((await owner.query(sql, params)).rows[0].n);
const ordersFor = (c: Company, importId: string) =>
  count("SELECT count(*) AS n FROM public.orders WHERE org_id = $1 AND order_id LIKE $2", [c.orgId, `IMP-${importId.replace(/-/g, "").toUpperCase()}-%`]);

describe.skipIf(!enabled)("order import SQL on the real step-14 databases (as stockroom_app)", () => {
  beforeAll(async () => {
    owner = new Client({ connectionString: process.env.DATABASE_URL });
    await owner.connect();
    const [{ branch }] = (await owner.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    if (branch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED.has(branch)) throw new Error("not the step-14 branch: refusing to run");
    const app = new Client({ connectionString: process.env.APP_DATABASE_URL });
    await app.connect();
    const [{ who, br }] = (await app.query("SELECT current_user AS who, current_setting('neon.branch_id', true) AS br")).rows;
    await app.end();
    if (who !== "stockroom_app" || br !== branch) throw new Error("connector is not stockroom_app on the step-14 branch");
    const orgs = (await owner.query("SELECT org_id FROM public.orders GROUP BY org_id HAVING count(*) > 0 ORDER BY org_id LIMIT 2")).rows.map((r) => r.org_id);
    if (orgs.length < 2) throw new Error("the shared database needs two companies with orders");
    A = await company(orgs[0], "importTestUserA");
    B = await company(orgs[1], "importTestUserB");
  });

  afterAll(async () => {
    for (const { orgId, importId } of created) {
      const like = `IMP-${importId.replace(/-/g, "").toUpperCase()}-%`;
      await owner.query("DELETE FROM public.order_items WHERE org_id = $1 AND order_id LIKE $2", [orgId, like]);
      await owner.query("DELETE FROM public.orders WHERE org_id = $1 AND order_id LIKE $2", [orgId, like]);
      await owner.query("DELETE FROM public.import_rows WHERE org_id = $1 AND import_id = $2", [orgId, importId]);
      await owner.query("DELETE FROM public.imports WHERE org_id = $1 AND import_id = $2", [orgId, importId]);
    }
    await owner?.end().catch(() => {});
  });

  it("imports valid rows with catalog prices, records bad rows, and a redelivery writes nothing", async () => {
    const id = await newImport(A, 4);
    const rows = [row(A, 1), { n: 2, f: ["2024-06-01", "", "1", "1"] }, row(A, 3, 5), { n: 4, f: ["2024-06-01", "999999999", String(A.product), "1"] }];
    const first = (await run(A, id, rows)) as Extract<BatchOutcome, { kind: "done" }>;
    expect(first).toMatchObject({ kind: "done", recorded: 4, inserted: 2, status: "completed_with_errors", totals: { total: 4, succeeded: 2, failed: 2, refused: 0 } });
    expect(await ordersFor(A, id)).toBe(2);
    const price = (await owner.query("SELECT unit_price::text AS p, quantity FROM public.order_items WHERE org_id = $1 AND order_id = $2", [A.orgId, importedOrderId(id, 3)])).rows[0];
    expect(price).toEqual({ p: A.price, quantity: 5 });

    const again = await run(A, id, rows);
    expect(again).toMatchObject({ kind: "done", recorded: 0, inserted: 0, totals: { succeeded: 2, failed: 2 } });
    expect(await ordersFor(A, id)).toBe(2);
    expect(await count("SELECT count(*) AS n FROM public.import_rows WHERE org_id = $1 AND import_id = $2", [A.orgId, id])).toBe(4);
  });

  it("two concurrent deliveries of the same 50-row batch create each order exactly once", async () => {
    const id = await newImport(A, 50);
    const rows = Array.from({ length: 50 }, (_, i) => row(A, i + 1, 1 + (i % 3)));
    const db2 = forTenant(process.env.APP_DATABASE_URL!, A.orgId);
    const [x, y] = await Promise.all([run(A, id, rows), db2.write((q) => processBatch(q, { orgId: A.orgId, userId: A.userId, importId: id, rows }, { kind: "import", today: TODAY }))]);
    const recorded = [x, y].map((o) => (o as Extract<BatchOutcome, { kind: "done" }>).recorded).sort();
    expect(recorded).toEqual([0, 50]);
    expect(await ordersFor(A, id)).toBe(50);
    const status = (await owner.query("SELECT status, succeeded_rows FROM public.imports WHERE org_id = $1 AND import_id = $2", [A.orgId, id])).rows[0];
    expect(status).toEqual({ status: "completed", succeeded_rows: 50 });
  });

  it("another company cannot see, lock or write into the import (row-level security)", async () => {
    const id = await newImport(A, 2);
    // B's connection, B's company, A's import id: not found.
    expect(await run(A, id, [row(A, 1)], { kind: "import", today: TODAY }, B)).toEqual({ kind: "unknown-import" });
    const [seen] = await B.db.read([{ text: STATUS_SQL, params: [A.orgId, id, A.userId] }]);
    expect(seen).toEqual([]);
    // Writing a row labelled company A while the transaction is company B's is refused.
    await expect(B.db.write((q) => q("INSERT INTO public.import_rows (org_id, import_id, row_number, outcome, reason) VALUES ($1, $2::uuid, 1, 'failed', 'x')", [A.orgId, id]))).rejects.toMatchObject({
      code: "42501",
    });
    // The wrong user of the right company is refused too.
    expect(await A.db.write((q) => processBatch(q, { orgId: A.orgId, userId: "someoneElse", importId: id, rows: [row(A, 1)] }, { kind: "import", today: TODAY }))).toEqual({ kind: "wrong-owner" });
    expect(await ordersFor(A, id)).toBe(0);
    expect(await ordersFor(B, id)).toBe(0);
  });

  it("refusal stops the import without writing orders; later batches stay refused", async () => {
    const id = await newImport(A, 100);
    await run(A, id, Array.from({ length: 50 }, (_, i) => row(A, i + 1)));
    const refused = await run(A, id, Array.from({ length: 25 }, (_, i) => row(A, 51 + i)), { kind: "refuse", reason: "Stopped: removed." });
    expect(refused).toMatchObject({ status: "refused", totals: { succeeded: 50, refused: 25 } });
    const later = await run(A, id, Array.from({ length: 25 }, (_, i) => row(A, 76 + i)));
    expect(later).toMatchObject({ status: "refused", inserted: 0, totals: { succeeded: 50, refused: 50 } });
    expect(await ordersFor(A, id)).toBe(50);
  });

  it("dead-letter mode records failed rows once and finishes the import", async () => {
    const id = await newImport(B, 3);
    const rows = [row(B, 1), row(B, 2), row(B, 3)];
    const dlq = await run(B, id, rows, { kind: "fail", reason: "Not imported: DLQ." });
    expect(dlq).toMatchObject({ status: "failed", totals: { failed: 3 } });
    expect(await run(B, id, rows, { kind: "fail", reason: "Not imported: DLQ." })).toMatchObject({ recorded: 0, totals: { failed: 3 } });
    expect(await ordersFor(B, id)).toBe(0);
  });

  it("the dedicated database has the same import tables under the same policy", async () => {
    const ent = new Client({ connectionString: urlFor(process.env.DATABASE_URL, "stockroom_enterprise") });
    await ent.connect();
    try {
      const rows = (
        await ent.query(
          `SELECT c.relname, c.relforcerowsecurity AS forced, count(p.*)::int AS policies
             FROM pg_class c LEFT JOIN pg_policy p ON p.polrelid = c.oid AND p.polname = 'tenant_isolation'
            WHERE c.relname IN ('imports', 'import_rows') GROUP BY 1, 2 ORDER BY 1`,
        )
      ).rows;
      expect(rows).toEqual([
        { relname: "import_rows", forced: true, policies: 1 },
        { relname: "imports", forced: true, policies: 1 },
      ]);
    } finally {
      await ent.end();
    }
  });
});
