// Data matrix (book lesson 19.12) on the REAL step-06-dev branch: act as ONE
// company against every table and every tool query, as the connector role
// stockroom_app (APP_DATABASE_URL), and compare with the truth.
//
// The truth for company X is the SAME SQL run by the owner (who bypasses RLS)
// with $1 = X. So for every tool query and both companies:
//   tenant result (through forTenant, RLS on)  ===  owner result (RLS off, $1 = X)
// plus: with $1 = the OTHER company the tenant gets nothing (RLS), every
// readable table shows only the tenant's rows, writes labelled with another
// company are refused, and every tool query filters on org_id = $1.
//
// Planted bugs (README part 6). Run with PLANTED_BUG set; the matrix must FAIL:
//   PLANTED_BUG=no_where            list_orders loses its "WHERE o.org_id = $1"
//   PLANTED_BUG=no_with_check       the orders policy gets WITH CHECK (true)
//                                   (committed on step-06-dev, restored and
//                                   verified in afterAll)
//   PLANTED_BUG=outside_for_tenant  tool queries run without forTenant (no company set)
// Without PLANTED_BUG it must pass. Every write is rolled back.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildComparePlan } from "../src/compare";
import { forTenant, runReadOnly, withTransaction, type Query, type ReadQuery, type TenantDb } from "../src/db";
import {
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_ORDER_SQL,
  LIST_ORDERS_SQL,
  SUMMARY_TOTALS_SQL,
  newOrderId,
  summarySql,
} from "../src/order-tools";
import { QUESTION_NAMES, buildQuestionQuery } from "../src/questions";

const APP = process.env.APP_DATABASE_URL ?? "";
const OWNER = process.env.DATABASE_URL ?? "";
const PLANTED = process.env.PLANTED_BUG ?? "";
const enabled = process.env.RUN_DB_TESTS === "1" && Boolean(APP) && Boolean(OWNER);
const YEAR = { from: "2025-01-01", to: "2026-01-01", limit: 20 };
const WANT_EXPR = "(org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text))";
const READABLE = ["public.categories", "public.customers", "public.order_items", "public.orders", "public.products", "staging.flat_sales"];

// ---- planted bug 1 and 3: code variants (never shipped) ----
const listSql = PLANTED === "no_where" ? LIST_ORDERS_SQL.replace("WHERE o.org_id = $1", "WHERE $1::text IS NOT NULL") : LIST_ORDERS_SQL;
const dbFor = (orgId: string): TenantDb =>
  PLANTED === "outside_for_tenant"
    ? {
        read: (queries) => runReadOnly(APP, null, queries),
        write: (fn) => withTransaction(APP, { orgId: null, readOnly: false }, fn),
      }
    : forTenant(APP, orgId);

/** Every tool query for one company, built exactly like the tools build them. */
function toolQueries(org: string): { name: string; query: ReadQuery }[] {
  return [
    ...QUESTION_NAMES.map((q) => ({ name: `answer_business_question ${q}`, query: buildQuestionQuery(q, org, YEAR) })),
    ...QUESTION_NAMES.flatMap((q) =>
      buildComparePlan(q, org, YEAR).queries.map((query, i) => ({ name: `compare_designs ${q} #${i}`, query })),
    ),
    { name: "list_orders", query: { text: listSql, params: [org, null, null, null, null, null, null, 300] } },
    { name: "get_sales_summary month", query: { text: summarySql("month"), params: [org, YEAR.from, YEAR.to, 50] } },
    { name: "get_sales_summary product", query: { text: summarySql("product"), params: [org, YEAR.from, YEAR.to, 50] } },
    { name: "get_sales_summary customer", query: { text: summarySql("customer"), params: [org, YEAR.from, YEAR.to, 50] } },
    { name: "get_sales_summary totals", query: { text: SUMMARY_TOTALS_SQL, params: [org, YEAR.from, YEAR.to] } },
  ];
}

let A = "";
let B = "";
let customerOfA = 0;
let customerOfB = 0;
let productOfA = 0;

class Rollback extends Error {}
async function rolledBackAs(db: TenantDb, fn: (query: Query) => Promise<void>): Promise<void> {
  await db
    .write(async (query) => {
      await fn(query);
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
}

describe.skipIf(!enabled)(`data matrix on the step-07 dev branch${PLANTED ? ` (PLANTED_BUG=${PLANTED})` : ""}`, () => {
  beforeAll(async () => {
    const [[who]] = await runReadOnly(OWNER, null, [{ text: "SELECT current_setting('neon.branch_id', true) AS branch", params: [] }]);
    if (who.branch !== process.env.NEON_DEV_BRANCH_ID) throw new Error("not the dev branch: refusing to run");
    const [orgs, ids] = await runReadOnly(OWNER, null, [
      { text: "SELECT DISTINCT org_id FROM public.orders ORDER BY 1", params: [] },
      {
        text: `SELECT o.org_id, min(c.customer_id) AS customer_id, min(p.product_id) AS product_id
                 FROM (SELECT DISTINCT org_id FROM public.orders) AS o
                 JOIN public.customers AS c ON c.org_id = o.org_id
                 JOIN public.products AS p ON p.org_id = o.org_id
                GROUP BY o.org_id`,
        params: [],
      },
    ]);
    [A, B] = orgs.map((r) => String(r.org_id));
    const of = (org: string) => ids.find((r) => r.org_id === org) ?? {};
    customerOfA = Number(of(A).customer_id);
    customerOfB = Number(of(B).customer_id);
    productOfA = Number(of(A).product_id);
    if (PLANTED === "no_with_check") {
      await withTransaction(OWNER, { orgId: null, readOnly: false }, (q) =>
        q("ALTER POLICY tenant_isolation ON public.orders WITH CHECK (true)"),
      );
    }
  });

  afterAll(async () => {
    if (!enabled || PLANTED !== "no_with_check") return;
    // Restore the reviewed policy and prove it is back.
    await withTransaction(OWNER, { orgId: null, readOnly: false }, (q) =>
      q("ALTER POLICY tenant_isolation ON public.orders WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))"),
    );
    const [[p]] = await runReadOnly(OWNER, null, [
      { text: "SELECT pg_get_expr(polwithcheck, polrelid) AS check_expr FROM pg_policy WHERE polname = 'tenant_isolation' AND polrelid = 'public.orders'::regclass", params: [] },
    ]);
    expect(p.check_expr).toBe(WANT_EXPR);
  });

  it("static: every tool query filters on org_id = $1 and passes the company as $1", () => {
    for (const { name, query } of toolQueries("org-X")) {
      expect(query.params[0], name).toBe("org-X");
      expect(query.text, name).toMatch(/\b\w+\.org_id = \$1\b/);
    }
  });

  it("policies: all twenty-two company tables (Step 07 adds company_settings, Step 08 policy_documents and policy_passages, Step 10 company_playbook, Step 12 imports and import_rows, Step 13 reports, Step 15 event_subscriptions and events_outbox, Step 20 company_billing, billing_checkout and stripe_events) keep the reviewed USING and WITH CHECK", async () => {
    const [rows] = await runReadOnly(OWNER, null, [
      {
        text: `SELECT c.relname, pg_get_expr(p.polqual, p.polrelid) AS using_expr, pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
                 FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE p.polname = 'tenant_isolation'`,
        params: [],
      },
    ]);
    expect(rows).toHaveLength(22);
    for (const r of rows) {
      expect(r.using_expr, String(r.relname)).toBe(WANT_EXPR);
      expect(r.check_expr, String(r.relname)).toBe(WANT_EXPR);
    }
  });

  it("every tool query: tenant result === owner result for the same company, for both companies", async () => {
    for (const org of [A, B]) {
      const queries = toolQueries(org);
      const tenant = await dbFor(org).read(queries.map((q) => q.query));
      const owner = await runReadOnly(OWNER, null, queries.map((q) => q.query));
      queries.forEach((q, i) => {
        expect(tenant[i], `${q.name} as ${org === A ? "company 1" : "company 2"}`).toEqual(owner[i]);
      });
      expect(owner.some((rows) => rows.length > 0)).toBe(true); // the matrix is not vacuous
    }
  }, 300_000);

  it("every tool query with the OTHER company as $1 sees no data (RLS backs up our SQL)", async () => {
    // "No data" = exactly what the same SQL returns for a company that has no
    // rows at all (aggregates still return one row of zeros).
    const queries = toolQueries(B);
    const results = await dbFor(A).read(queries.map((q) => q.query));
    const nothing = await runReadOnly(OWNER, null, toolQueries("no-such-company-0000").map((q) => q.query));
    queries.forEach((q, i) => expect(results[i], q.name).toEqual(nothing[i]));
  }, 300_000);

  it("every readable table: the tenant sees exactly its own rows", async () => {
    for (const org of [A, B]) {
      const results = await dbFor(org).read(
        READABLE.map((t) => ({ text: `SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS foreign_rows FROM ${t}`, params: [org] })),
      );
      const truth = await runReadOnly(OWNER, null, READABLE.map((t) => ({ text: `SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, params: [org] })));
      READABLE.forEach((t, i) => {
        expect(results[i][0].foreign_rows, t).toBe(0);
        expect(results[i][0].n, t).toBe(truth[i][0].n);
      });
    }
  });

  it("create_order statements: own company writes, another company's are refused or not found (rolled back)", async () => {
    await rolledBackAs(dbFor(A), async (query) => {
      expect(await query(FIND_CUSTOMER_SQL, [A, customerOfA])).toHaveLength(1);
      expect(await query(FIND_CUSTOMER_SQL, [A, customerOfB])).toHaveLength(0);
      expect(await query(FIND_PRODUCTS_SQL, [A, [productOfA]])).toHaveLength(1);
      await query(INSERT_ORDER_SQL, [A, newOrderId("2025-12-31"), customerOfA, "2025-12-31"]);
    });
    let crossCode = "ok";
    await rolledBackAs(dbFor(A), async (query) => {
      try {
        await query(INSERT_ORDER_SQL, [B, newOrderId("2025-12-31"), customerOfB, "2025-12-31"]);
      } catch (error) {
        crossCode = String((error as { code?: string }).code);
      }
    }).catch(() => {});
    expect(crossCode).toBe("42501");
  });
});
