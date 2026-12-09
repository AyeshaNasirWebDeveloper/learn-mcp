// Step 11: submit_draft's database half (saveOrder, the create_order logic)
// against the REAL Neon databases of the step-14 branch, connected AS the
// Worker's role stockroom_app (no BYPASSRLS). Run with `npm run test:db`.
//
// Safety: the connection must be on NEON_DEV_BRANCH_ID (never an earlier step's
// branch), and every test runs inside ONE transaction that is always ROLLED
// BACK, so nothing is ever saved. Company ids are read from the data (owner
// connection, read-only) and never printed.
//
// What it proves on real Postgres with forced row-level security:
// - saveOrder writes the order and its lines for the caller's company, with
//   prices copied from the catalog;
// - a retry with the SAME reserved order id (resume) finds the saved order and
//   writes nothing new: no second order;
// - a reserved id that exists only in ANOTHER company is invisible (RLS), so a
//   resume never returns the other company's order;
// - an unknown product is refused before anything is written.
import { Client, types } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Query, TenantDb } from "../../src/db";
import { UserFacingError, newOrderId, saveOrder } from "../../src/order-tools";
import type { TenantContext } from "../../src/tenant";

// Same as src/db.ts: DATE columns come back as the plain "YYYY-MM-DD" text, not a JS Date.
const pgTypes = {
  getTypeParser: ((oid: number, format?: "text" | "binary") => (oid === 1082 ? (v: string) => v : types.getTypeParser(oid, format))) as typeof types.getTypeParser,
};

const enabled = Boolean(process.env.RUN_DB_TESTS && process.env.APP_DATABASE_URL && process.env.DATABASE_URL);
const PROTECTED = new Set(["br-falling-night-be9z9405", "br-sparkling-credit-be934jer", "br-dry-math-beut1k6m", "br-aged-band-bervnmpj", "br-blue-fire-bea8l9q8", "br-blue-paper-bezjtnxm", "br-shy-wind-beetwosf", "br-crimson-bonus-be5odyek", "br-autumn-firefly-bespm01r", "br-noisy-cherry-bevm0gk7", "br-misty-shape-beunk2x4"]);

let owner: Client;
let app: Client;
type Company = { orgId: string; customer: number; products: number[] };
let A: Company;
let B: Company;

const ctxFor = (orgId: string): TenantContext =>
  Object.freeze({ orgId, userId: "draftDbTest", role: "member", tier: "shared", databaseBinding: null, requestId: "draft-db-test" });

/** A TenantDb whose write() runs inside the test's open transaction (no COMMIT). */
function inTransaction(): TenantDb {
  const query: Query = async (text, params = []) => (await app.query(text, params)).rows as Record<string, unknown>[];
  return {
    read: async (queries) => {
      const out: Record<string, unknown>[][] = [];
      for (const q of queries) out.push(await query(q.text, q.params));
      return out;
    },
    write: (fn) => fn(query),
  };
}

/** Runs fn as stockroom_app for `orgId` in ONE transaction that is always rolled back. */
async function asCompany(orgId: string, fn: (db: TenantDb) => Promise<void>): Promise<void> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await fn(inTransaction());
  } finally {
    await app.query("ROLLBACK");
  }
}

async function companyWithData(orgId: string): Promise<Company> {
  const customer = (await owner.query("SELECT min(customer_id)::int AS id FROM public.customers WHERE org_id = $1", [orgId])).rows[0].id;
  const products = (await owner.query("SELECT product_id::int AS id FROM public.products WHERE org_id = $1 ORDER BY product_id LIMIT 2", [orgId])).rows.map((r) => r.id);
  return { orgId, customer, products };
}

describe.skipIf(!enabled)("submit_draft's saveOrder on the real step-14 shared database (as stockroom_app)", () => {
  beforeAll(async () => {
    owner = new Client({ connectionString: process.env.DATABASE_URL });
    await owner.connect();
    const [{ branch }] = (await owner.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    if (branch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED.has(branch)) throw new Error("not the step-14 branch: refusing to run");
    app = new Client({ connectionString: process.env.APP_DATABASE_URL, types: pgTypes });
    await app.connect();
    const [{ who, br }] = (await app.query("SELECT current_user AS who, current_setting('neon.branch_id', true) AS br")).rows;
    if (who !== "stockroom_app" || br !== branch) throw new Error("connector is not stockroom_app on the step-14 branch");
    const orgs = (await owner.query("SELECT org_id FROM public.products GROUP BY org_id HAVING count(*) >= 2 ORDER BY org_id LIMIT 2")).rows;
    if (orgs.length < 2) throw new Error("the shared database needs two companies with products");
    A = await companyWithData(orgs[0].org_id);
    B = await companyWithData(orgs[1].org_id);
  });

  afterAll(async () => {
    await app?.end().catch(() => {});
    await owner?.end().catch(() => {});
  });

  it("saves one order with catalog prices; a resumed retry with the same id writes nothing new", async () => {
    await asCompany(A.orgId, async (db) => {
      const ctx = ctxFor(A.orgId);
      const orderId = newOrderId("2026-12-02");
      const items = [{ product_id: A.products[0]!, quantity: 2 }, { product_id: A.products[1]!, quantity: 1 }];
      const first = await saveOrder(db, ctx, { customer_id: A.customer, items }, { orderId, orderDate: "2026-12-02", resume: true });
      expect(first.created).toBe(true);
      expect(first.order.order_id).toBe(orderId);
      const prices = (await app.query("SELECT product_id::int AS id, unit_price::text AS price FROM public.products WHERE product_id = ANY($1::bigint[])", [A.products])).rows;
      for (const line of first.order.lines) expect(line.unit_price).toBe(prices.find((p) => p.id === line.product_id)!.price);

      const retry = await saveOrder(db, ctx, { customer_id: A.customer, items }, { orderId, orderDate: "2026-12-02", resume: true });
      expect(retry.created).toBe(false);
      expect(retry.order).toEqual(first.order);
      const n = (await app.query("SELECT count(*)::int AS n FROM public.orders WHERE order_id = $1", [orderId])).rows[0].n;
      expect(n).toBe(1);
      const lines = (await app.query("SELECT count(*)::int AS n FROM public.order_items WHERE order_id = $1", [orderId])).rows[0].n;
      expect(lines).toBe(2);
    });
  });

  it("a reserved id saved by company B is invisible to company A: A's resume never returns B's order", async () => {
    const orderId = newOrderId("2026-12-02");
    // B saves an order (inside B's own rolled-back transaction it exists)...
    await asCompany(B.orgId, async (db) => {
      const saved = await saveOrder(db, ctxFor(B.orgId), { customer_id: B.customer, items: [{ product_id: B.products[0]!, quantity: 1 }] }, { orderId, orderDate: "2026-12-02", resume: true });
      expect(saved.created).toBe(true);
      // ...and in the same transaction, switching the tenant to A hides it (RLS).
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [A.orgId]);
      const fromA = await saveOrder(db, ctxFor(A.orgId), { customer_id: A.customer, items: [{ product_id: A.products[0]!, quantity: 1 }] }, { orderId, orderDate: "2026-12-02", resume: true });
      expect(fromA.created).toBe(true); // A's own new order, not B's
      expect(fromA.order.customer_id).toBe(A.customer);
    });
  });

  it("an unknown product is refused before anything is written", async () => {
    await asCompany(A.orgId, async (db) => {
      const orderId = newOrderId("2026-12-02");
      await expect(
        saveOrder(db, ctxFor(A.orgId), { customer_id: A.customer, items: [{ product_id: 999_999_999, quantity: 1 }] }, { orderId, orderDate: "2026-12-02", resume: false }),
      ).rejects.toBeInstanceOf(UserFacingError);
      const n = (await app.query("SELECT count(*)::int AS n FROM public.orders WHERE order_id = $1", [orderId])).rows[0].n;
      expect(n).toBe(0);
    });
  });
});
