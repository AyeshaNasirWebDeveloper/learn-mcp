// Integration tests against the REAL Neon database in DATABASE_URL (.dev.vars).
// Run only with `npm run test:db` (Node, vitest.db.config.ts); `npm test`
// excludes this file and points DATABASE_URL at an unreachable host.
//
// Safety:
// - Every query goes through runReadOnly: ONE read-only transaction per call,
//   sent as one HTTPS request (Neon's HTTP driver). No Pool or WebSocket is
//   opened, so there is no connection to leave open.
// - Before anything else, the test checks that it is connected to the Neon
//   branch named in NEON_DEV_BRANCH_ID (.dev.vars). If that is missing or
//   different, every test fails before any other query runs.
// - The one write attempt is `UPDATE ... WHERE false` inside the read-only
//   transaction: Postgres refuses it (25006) before running it, and even if it
//   ran it would match no rows.
// - afterAll re-counts every table and compares with the known values, to show
//   the database is exactly as before.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANOMALY_QUERIES, buildComparePlan } from "../src/compare";
import { runReadOnly, toSafeError } from "../src/db";
import { QUESTION_NAMES, buildQuestionQuery } from "../src/questions";
import { COLUMNS_QUERY, CONSTRAINTS_QUERY, formatSchemaText, shapeSchema } from "../src/schema-info";

const enabled = process.env.RUN_DB_TESTS === "1" && Boolean(process.env.DATABASE_URL);
const env = { DATABASE_URL: process.env.DATABASE_URL ?? "" };
const YEAR = { from: "2025-01-01", to: "2026-01-01", limit: 5 };
const RANGE = ["2025-01-01", "2026-01-01"];
const UNKNOWN_ORG = "no-such-company-0000";

// Row counts of the demo company after migrations 0001-0004. Only org 'demo'
// is counted: other companies (for example one seeded with
// scripts/seed-company.mjs) may also have rows, and must not break this guard.
// schema_migrations has no org_id, so it is a total count.
const EXPECTED_COUNTS = {
  flat_sales: 468,
  sales_lines_1nf: 473,
  categories: 5,
  customers: 15,
  products: 21,
  orders: 250,
  order_items: 473,
  schema_migrations: 16, // Step 20: 0016_billing; Step 08: 0008_policy_search, 0009_policy_passages_hnsw; Step 10: 0010_company_playbook; Step 12: 0011_order_imports; Step 13: 0012_sales_reports; Step 14: 0013_report_tasks; Step 15: 0014_events, 0015_event_delivery
};
const COUNTS_QUERY = {
  text: `
SELECT (SELECT count(*) FROM staging.flat_sales      WHERE org_id = $1) AS flat_sales,
       (SELECT count(*) FROM staging.sales_lines_1nf WHERE org_id = $1) AS sales_lines_1nf,
       (SELECT count(*) FROM public.categories       WHERE org_id = $1) AS categories,
       (SELECT count(*) FROM public.customers        WHERE org_id = $1) AS customers,
       (SELECT count(*) FROM public.products         WHERE org_id = $1) AS products,
       (SELECT count(*) FROM public.orders           WHERE org_id = $1) AS orders,
       (SELECT count(*) FROM public.order_items      WHERE org_id = $1) AS order_items,
       (SELECT count(*) FROM public.schema_migrations)                  AS schema_migrations`,
  params: ["demo"],
};
const counts = async () => {
  const [[row]] = await runReadOnly(env.DATABASE_URL, null, [COUNTS_QUERY]);
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
};

async function failureCode(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return toSafeError(error).code;
  }
  return "no error";
}

describe.skipIf(!enabled)("Neon dev branch (read-only)", () => {
  beforeAll(async () => {
    const expected = process.env.NEON_DEV_BRANCH_ID;
    if (!expected) throw new Error("Set NEON_DEV_BRANCH_ID in .dev.vars to the dev branch id (br-...) before running test:db.");
    const [[row]] = await runReadOnly(env.DATABASE_URL, null, [
      { text: "SELECT current_setting('neon.branch_id', true) AS branch", params: [] },
    ]);
    if (row.branch !== expected) throw new Error("DATABASE_URL is not the expected Neon dev branch: refusing to run.");
    expect(await counts()).toEqual(EXPECTED_COUNTS);
  });

  afterAll(async () => {
    // Nothing above may have changed a row.
    expect(await counts()).toEqual(EXPECTED_COUNTS);
  });

  it("refuses a write (25006) and stops a slow query (57014), changing nothing", async () => {
    const write = await failureCode(() =>
      runReadOnly(env.DATABASE_URL, null, [{ text: "UPDATE public.customers SET city = city WHERE false", params: [] }]),
    );
    expect(write).toBe("25006");

    // 200 ms statement_timeout against a 2 s sleep.
    const slow = await failureCode(() => runReadOnly(env.DATABASE_URL, null, [{ text: "SELECT pg_sleep(2)", params: [] }], 200));
    expect(slow).toBe("57014");
  }, 300_000);

  for (const name of QUESTION_NAMES) {
    it(`${name}: rows for org 'demo', nothing for an unknown company`, async () => {
      const [demoRows] = await runReadOnly(env.DATABASE_URL, null, [buildQuestionQuery(name, "demo", YEAR)]);
      expect(demoRows.length).toBeGreaterThan(0);
      const [otherRows] = await runReadOnly(env.DATABASE_URL, null, [buildQuestionQuery(name, UNKNOWN_ORG, YEAR)]);
      if (name === "average_order_value") {
        expect(otherRows).toHaveLength(1); // an aggregate always returns one row
        expect(String(otherRows[0].orders)).toBe("0");
      } else {
        expect(otherRows).toEqual([]);
      }
    }, 300_000);
  }

  it("known answers for the demo year", async () => {
    const [monthly] = await runReadOnly(env.DATABASE_URL, null, [buildQuestionQuery("monthly_revenue", "demo", YEAR)]);
    expect(monthly.reduce((sum, row) => sum + Math.round(Number(row.revenue) * 100), 0) / 100).toBe(536650);
    const [neverSold] = await runReadOnly(env.DATABASE_URL, null, [buildQuestionQuery("products_never_sold", "demo", YEAR)]);
    expect(neverSold.map((row) => row.product)).toEqual(["Rose Water 250ml"]);
  }, 300_000);

  it("compare_designs: the flat sheet shows the planted anomalies, the normalized tables do not", async () => {
    // revenue_by_city: Mehran Retail is counted in both Karachi and Hyderabad.
    const city = await runReadOnly(env.DATABASE_URL, null, buildComparePlan("revenue_by_city", "demo", YEAR).queries);
    const flatCustomers = city[1].reduce((sum, row) => sum + Number(row.customers), 0);
    const normalizedCustomers = city[0].reduce((sum, row) => sum + Number(row.customers), 0);
    expect(normalizedCustomers).toBe(15);
    expect(flatCustomers).toBe(16);
    expect(city[2].map((row) => row.customer)).toEqual(["Mehran Retail"]);

    // top_products: combined 'A; B' names appear only in the flat answer; Green Tea has two prices.
    const top = await runReadOnly(env.DATABASE_URL, null, buildComparePlan("top_products", "demo", { ...YEAR, limit: 20 }).queries);
    expect(top[0].some((row) => String(row.product).includes(";"))).toBe(false);
    expect(top[2]).toHaveLength(5); // multi-product cells
    expect(top[3].map((row) => row.product)).toEqual(["Green Tea 100g"]);

    // products_never_sold: the flat sheet cannot answer; normalized finds Rose Water.
    const never = await runReadOnly(env.DATABASE_URL, null, buildComparePlan("products_never_sold", "demo", YEAR).queries);
    expect(never[1]).toEqual([]);
    expect(never[0].map((row) => row.product)).toEqual(["Rose Water 250ml"]);

    // monthly_revenue: the totals agree.
    const monthly = await runReadOnly(env.DATABASE_URL, null, buildComparePlan("monthly_revenue", "demo", YEAR).queries);
    const total = (rows: Record<string, unknown>[]) => rows.reduce((sum, row) => sum + Math.round(Number(row.revenue) * 100), 0);
    expect(total(monthly[1])).toBe(total(monthly[0]));
  }, 300_000);

  it("compare_designs queries return nothing for an unknown company", async () => {
    for (const name of QUESTION_NAMES) {
      const results = await runReadOnly(env.DATABASE_URL, null, buildComparePlan(name, UNKNOWN_ORG, YEAR).queries);
      const [, flat] = results;
      if (name === "average_order_value") expect(String(flat[0].orders)).toBe("0");
      else expect(flat).toEqual([]);
    }
    for (const text of Object.values(ANOMALY_QUERIES)) {
      const [rows] = await runReadOnly(env.DATABASE_URL, null, [{ text, params: [UNKNOWN_ORG, ...RANGE] }]);
      expect(rows).toEqual([]);
    }
  }, 300_000);

  // Step 18: describe_schema against the REAL catalog (read-only). Nothing is
  // hard-coded: the text's counts must equal what pg_constraint returned, and
  // every CHECK definition the catalog has must appear in the text.
  it("describe_schema: the text lists every catalog constraint, CHECK included, with matching counts", async () => {
    const [columns, constraints] = await runReadOnly(env.DATABASE_URL, null, [COLUMNS_QUERY, CONSTRAINTS_QUERY]);
    const tables = shapeSchema(columns, constraints);
    const text = formatSchemaText(tables);
    const count = (kind: string) => constraints.filter((row) => row.kind === kind).length;
    expect(count("c")).toBeGreaterThan(0);
    expect(text).toContain(`${count("c")} CHECK (`);
    expect(text).toContain(`${count("p")} PRIMARY KEY`);
    expect(text).toContain(`${count("f")} FOREIGN KEY`);
    expect(text).toContain(`${count("u")} UNIQUE`);
    expect(text).toContain(`(${constraints.length} total)`);
    for (const row of constraints) expect(text, String(row.name)).toContain(String(row.definition));
    // The regression: order_items forbids zero/negative quantities and negative prices.
    const items = tables.find((t) => t.name === "public.order_items");
    expect(items?.constraints.filter((c) => c.kind === "check").map((c) => c.definition).join(" ")).toMatch(/quantity > 0/);
    expect(items?.constraints.filter((c) => c.kind === "check").map((c) => c.definition).join(" ")).toMatch(/unit_price >= /);
  }, 300_000);
});
