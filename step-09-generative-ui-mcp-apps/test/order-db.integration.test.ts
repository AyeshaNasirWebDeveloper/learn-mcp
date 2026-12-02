// Step 06 integration tests against the REAL step-06-dev branch, connected AS
// THE CONNECTOR ROLE stockroom_app (APP_DATABASE_URL), exactly as the Worker
// connects through Hyperdrive. Run with `npm run test:db` only.
//
// Safety:
// - Before anything else, the connected branch must equal NEON_DEV_BRANCH_ID.
// - Every write runs inside a transaction that is ALWAYS rolled back (the
//   `rolledBack` helper throws after the checks), so the database is unchanged.
// - Company ids are read from the data (owner connection, read-only), never invented.
//
// What it proves (a small data matrix, book lesson 19.12): each company sees
// only its own rows through every order-tool query; the other company's ids are
// "not found"; a write labelled with another company is refused by RLS
// (42501); and with no company set nothing is visible or writable.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, runReadOnly, withTransaction, type Query } from "../src/db";
import {
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_LINE_SQL,
  INSERT_ORDER_SQL,
  LIST_ORDERS_SQL,
  ORDER_TOTAL_SQL,
  SUMMARY_TOTALS_SQL,
  newOrderId,
  summarySql,
} from "../src/order-tools";

const APP = process.env.APP_DATABASE_URL ?? "";
const OWNER = process.env.DATABASE_URL ?? "";
const enabled = process.env.RUN_DB_TESTS === "1" && Boolean(APP) && Boolean(OWNER);
const YEAR = ["2025-01-01", "2026-01-01"];

let A = "";
let B = "";
let customerOfB = 0;
let productOfB = 0;
let customerOfA = 0;
let productOfA = 0;
let ordersBefore = 0;

class Rollback extends Error {}
/** Runs `fn` as company `orgId` in a READ WRITE transaction that is always rolled back. */
async function rolledBack(orgId: string | null, fn: (query: Query) => Promise<void>): Promise<void> {
  await withTransaction(APP, { orgId, readOnly: false }, async (query) => {
    await fn(query);
    throw new Rollback();
  }).catch((error) => {
    if (!(error instanceof Rollback)) throw error;
  });
}
async function code(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    return String((error as { code?: string }).code ?? "unknown");
  }
}

describe.skipIf(!enabled)("order tools on step-06-dev as stockroom_app", () => {
  beforeAll(async () => {
    const [[who]] = await runReadOnly(APP, null, [
      { text: "SELECT current_user AS role, current_setting('neon.branch_id', true) AS branch", params: [] },
    ]);
    if (who.branch !== process.env.NEON_DEV_BRANCH_ID) throw new Error("not the dev branch: refusing to run");
    expect(who.role).toBe("stockroom_app");
    // Companies and some of their ids, read as the owner (read-only).
    const [orgs, ids, [count]] = await runReadOnly(OWNER, null, [
      { text: "SELECT DISTINCT org_id FROM public.orders ORDER BY 1", params: [] },
      {
        text: `SELECT o.org_id, min(c.customer_id) AS customer_id, min(p.product_id) AS product_id
                 FROM (SELECT DISTINCT org_id FROM public.orders) AS o
                 JOIN public.customers AS c ON c.org_id = o.org_id
                 JOIN public.products AS p ON p.org_id = o.org_id
                GROUP BY o.org_id`,
        params: [],
      },
      { text: "SELECT count(*)::int AS n FROM public.orders", params: [] },
    ]);
    [A, B] = orgs.map((r) => String(r.org_id));
    const of = (org: string) => ids.find((r) => r.org_id === org) ?? {};
    customerOfA = Number(of(A).customer_id);
    productOfA = Number(of(A).product_id);
    customerOfB = Number(of(B).customer_id);
    productOfB = Number(of(B).product_id);
    ordersBefore = Number(count.n);
    expect(A && B && A !== B).toBeTruthy();
  });

  afterAll(async () => {
    if (!enabled) return;
    const [[count]] = await runReadOnly(OWNER, null, [{ text: "SELECT count(*)::int AS n FROM public.orders", params: [] }]);
    expect(Number(count.n)).toBe(ordersBefore); // every write was rolled back
  });

  it("list_orders: each company sees only its own orders; the other company's customer filter finds nothing", async () => {
    for (const [me, other, otherCustomer] of [[A, B, customerOfB], [B, A, customerOfA]] as const) {
      const db = forTenant(APP, me);
      const [rows] = await db.read([{ text: LIST_ORDERS_SQL, params: [me, null, null, null, null, null, null, 1000] }]);
      // The truth: the owner's count for this company (test orders made from a client count too).
      const [[truth]] = await runReadOnly(OWNER, null, [{ text: "SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", params: [me] }]);
      expect(rows.length).toBe(Number(truth.n));
      const [foreign] = await db.read([{ text: LIST_ORDERS_SQL, params: [me, null, null, otherCustomer, null, null, null, 10] }]);
      expect(foreign).toHaveLength(0);
      // Even with the OTHER company as $1 (a bug in our own SQL), RLS returns nothing.
      const [leak] = await db.read([{ text: LIST_ORDERS_SQL, params: [other, null, null, null, null, null, null, 10] }]);
      expect(leak).toHaveLength(0);
    }
  });

  it("list_orders: keyset pages cover every order exactly once", async () => {
    const db = forTenant(APP, A);
    const seen = new Set<string>();
    let after: { d: string; i: string } | null = null;
    for (let page = 0; page < 20; page++) {
      const [rows] = await db.read([{ text: LIST_ORDERS_SQL, params: [A, ...YEAR, null, null, after?.d ?? null, after?.i ?? null, 51] }]);
      for (const r of rows.slice(0, 50)) seen.add(String(r.order_id));
      if (rows.length <= 50) break;
      const last = rows[49];
      after = { d: String(last.order_date), i: String(last.order_id) };
    }
    const [[t]] = await db.read([{ text: SUMMARY_TOTALS_SQL, params: [A, ...YEAR] }]);
    expect(seen.size).toBe(Number(t.orders));
  });

  it("get_sales_summary: months add up to the totals, totals match the owner's, products/customers ranked by revenue", async () => {
    for (const me of [A, B]) {
      const db = forTenant(APP, me);
      const [months, [t]] = await db.read([
        { text: summarySql("month"), params: [me, ...YEAR, 12] },
        { text: SUMMARY_TOTALS_SQL, params: [me, ...YEAR] },
      ]);
      expect(months.length).toBeGreaterThan(0);
      const sum = months.reduce((s, m) => s + Number(m.revenue), 0);
      expect(sum).toBeCloseTo(Number(t.revenue), 2);
      const [[truth]] = await runReadOnly(OWNER, null, [{ text: SUMMARY_TOTALS_SQL, params: [me, ...YEAR] }]);
      expect(t).toEqual(truth); // never doubled, never another company's rows
      for (const g of ["product", "customer"] as const) {
        const [rows] = await db.read([{ text: summarySql(g), params: [me, ...YEAR, 50] }]);
        expect(rows.length).toBeGreaterThan(0);
        // Regression: ranked by the NUMBER, not by the text "9790.00" > "58860.00".
        const revenues = rows.map((r) => Number(r.revenue));
        expect(revenues, g).toEqual([...revenues].sort((x, y) => y - x));
        expect(rows.every((r) => Number(r.id) > 0), g).toBe(true);
      }
    }
  });

  it("create_order statements: own company works (rolled back); the other company's ids are not found", async () => {
    await rolledBack(A, async (query) => {
      expect(await query(FIND_CUSTOMER_SQL, [A, customerOfA])).toHaveLength(1);
      expect(await query(FIND_CUSTOMER_SQL, [A, customerOfB])).toHaveLength(0); // B's customer: not found
      expect(await query(FIND_PRODUCTS_SQL, [A, [productOfB]])).toHaveLength(0); // B's product: not found
      const id = newOrderId("2025-12-31");
      await query(INSERT_ORDER_SQL, [A, id, customerOfA, "2025-12-31"]);
      await query(INSERT_LINE_SQL, [A, id, productOfA, 3]);
      await query(INSERT_LINE_SQL, [A, id, productOfB, 1]); // B's product: inserts nothing
      const [{ total }] = await query(ORDER_TOTAL_SQL, [A, id]);
      expect(Number(total)).toBeGreaterThan(0);
      const lines = await query("SELECT product_id FROM public.order_items WHERE order_id = $1", [id]);
      expect(lines.map((l) => Number(l.product_id))).toEqual([productOfA]);
    });
  });

  it("RLS refuses writes labelled with another company, or with no company set (42501)", async () => {
    let cross = "";
    await rolledBack(A, async (query) => {
      cross = await code(() => query(INSERT_ORDER_SQL, [B, newOrderId("2025-12-31"), customerOfB, "2025-12-31"]));
    }).catch(() => {});
    expect(cross).toBe("42501");
    let none = "";
    await rolledBack(null, async (query) => {
      none = await code(() => query(INSERT_ORDER_SQL, [A, newOrderId("2025-12-31"), customerOfA, "2025-12-31"]));
    }).catch(() => {});
    expect(none).toBe("42501");
  });

  it("no company set: every order-tool query sees nothing", async () => {
    const results = await runReadOnly(APP, null, [
      { text: LIST_ORDERS_SQL, params: [A, null, null, null, null, null, null, 10] },
      { text: SUMMARY_TOTALS_SQL, params: [A, ...YEAR] },
      { text: FIND_CUSTOMER_SQL, params: [A, customerOfA] },
    ]);
    expect(results[0]).toHaveLength(0);
    expect(Number(results[1][0].orders)).toBe(0);
    expect(results[2]).toHaveLength(0);
  });

  it("the connector cannot UPDATE, DELETE or TRUNCATE orders", async () => {
    for (const sql of [
      "UPDATE public.orders SET order_date = order_date WHERE false",
      "DELETE FROM public.orders WHERE false",
      "TRUNCATE public.orders",
    ]) {
      let c = "";
      await rolledBack(A, async (query) => {
        c = await code(() => query(sql));
      }).catch(() => {});
      expect(c, sql).toBe("42501");
    }
  });
});
