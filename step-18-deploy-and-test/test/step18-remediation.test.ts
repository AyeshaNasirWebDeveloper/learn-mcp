// Step 18 eval remediation: regression tests for the fixes made after the
// manual Claude and ChatGPT evaluation (60 runs).
//
// Behind the REAL token check, with a fake TenantDb that answers each fixed
// statement by its SQL text and records every read. Each test names the eval
// finding it guards:
// - list_products: an exact catalog list by category (eval-29: "what do we
//   sell in Beverages?" could not be answered, clients listed 3 of 5 items),
// - get_sales_summary: server-computed sums of the shown rows (eval-22: a
//   client mis-added a top 10 and named the wrong best seller by units),
//   quarter and category groupings (eval-09: a client misread the top category),
//   and the data range when a period is empty (eval-06/14/22: "this year"),
// - answer_business_question: products_bought_together (eval-10: basket
//   analysis was unsupported), column names in the text, empty-range note,
// - compare_designs: both full answers in the text (eval-07/17: a client said
//   the flat sheet's own rows were not returned).
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CATALOG_CATEGORIES_SQL, CATALOG_PRODUCTS_SQL } from "../src/catalog";
import { ANOMALY_QUERIES, FLAT_QUESTIONS } from "../src/compare";
import type { Query, ReadQuery, TenantDb } from "../src/db";
import { protectMcp } from "../src/identity";
import { SUMMARY_TOTALS_SQL, summarizeShown, summarySql } from "../src/order-tools";
import { DATA_RANGE_SQL, QUESTIONS, emptyRangeNote } from "../src/questions";
import { createServer } from "../src/server";
import { callTool, rpc, setMcpFetcher, testScope, useSignedInUser } from "./helpers";

type Row = Record<string, unknown>;
const fake = {
  reads: [] as ReadQuery[][],
  respond: (_text: string, _params: unknown[]): Row[] => [],
};

const fakeDb = (): TenantDb => ({
  read: async (queries) => {
    fake.reads.push(queries);
    return queries.map((q) => fake.respond(q.text, q.params));
  },
  write: async <T>(_fn: (query: Query) => Promise<T>): Promise<T> => {
    throw new Error("these tests never write");
  },
});

const handler = createMcpHandler((ctx) => createServer(ctx, fakeDb));
beforeAll(() => setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo }))));
afterAll(() => setMcpFetcher(undefined));
useSignedInUser("Remediation Tester");

beforeEach(() => {
  fake.reads = [];
  fake.respond = () => [];
});

const text = (r: { content?: { text: string }[] }) => r.content?.[0]?.text ?? "";
const allReads = () => fake.reads.flat();

// The verified 2025 top 10 by revenue for the seeded staging companies (same
// sample for Alpha and Beta), read from the database on 2026-12-08.
const TOP10 = [
  { key: "Laundry Powder 1kg", id: 204, orders: 60, units: 109, revenue: "58860.00" },
  { key: "Black Tea 500g", id: 195, orders: 40, units: 52, revenue: "50960.00" },
  { key: "Cheddar Cheese 200g", id: 197, orders: 40, units: 71, revenue: "46150.00" },
  { key: "Herbal Shampoo 400ml", id: 203, orders: 40, units: 64, revenue: "46080.00" },
  { key: "Butter 100g", id: 196, orders: 40, units: 128, revenue: "39680.00" },
  { key: "Green Tea 100g", id: 202, orders: 40, units: 71, revenue: "33660.00" },
  { key: "Dishwash Liquid 500ml", id: 199, orders: 40, units: 113, revenue: "31640.00" },
  { key: "Toothpaste 150g", id: 212, orders: 40, units: 99, revenue: "28710.00" },
  { key: "Floor Cleaner 1L", id: 200, orders: 40, units: 71, revenue: "27690.00" },
  { key: "Mango Juice 1L", id: 205, orders: 40, units: 80, revenue: "25600.00" },
];
const TOTALS_2025 = { orders: 250, units: 1615, revenue: "536650.00" };

describe("list_products (eval-29: list the catalog by category)", () => {
  it("is listed, read-only, and takes no company or user argument", async () => {
    const tools = (await rpc("tools/list", {})).result?.tools ?? [];
    const t = tools.find((x) => x.name === "list_products");
    expect(t?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    const props = Object.keys(t?.inputSchema?.properties ?? {}).map((k) => k.toLowerCase());
    expect(props.some((k) => /org|company|tenant|user/.test(k))).toBe(false);
  });

  it("lists one category exactly: the category is a bound parameter ($2), the company is $1", async () => {
    fake.respond = (sql, params) => {
      if (sql === CATALOG_CATEGORIES_SQL) return [{ name: "Beverages" }, { name: "Dairy" }];
      if (sql === CATALOG_PRODUCTS_SQL && params[1] === "beverages")
        return [195, 202, 205, 207, 209].map((id, i) => ({
          product_id: id,
          name: ["Black Tea 500g", "Green Tea 100g", "Mango Juice 1L", "Mineral Water 1.5L", "Saffron Threads 2g"][i],
          category: "Beverages",
          unit_price: "100.00",
        }));
      return [];
    };
    const result = await callTool("list_products", { category: "beverages" });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as { category_found: boolean; products: { product_id: number }[]; truncated: boolean };
    expect(out.category_found).toBe(true);
    expect(out.products.map((p) => p.product_id)).toEqual([195, 202, 205, 207, 209]);
    expect(out.truncated).toBe(false);
    expect(text(result)).toMatch(/5 product\(s\) in "Beverages", the complete list/);
    for (const q of allReads()) expect(q.params[0]).toBe(testScope().orgId);
    const products = allReads().find((q) => q.text === CATALOG_PRODUCTS_SQL)!;
    expect(products.params).toEqual([testScope().orgId, "beverages", 51]);
  });

  it("input never reaches the SQL text", async () => {
    await callTool("list_products", { category: "x'); DROP TABLE products; --" });
    for (const q of allReads()) expect(q.text).not.toContain("DROP");
  });

  it("an unknown category says so and lists the real categories (never invents products)", async () => {
    fake.respond = (sql) => (sql === CATALOG_CATEGORIES_SQL ? [{ name: "Beverages" }, { name: "Dairy" }] : []);
    const result = await callTool("list_products", { category: "Electronics" });
    expect(result.structuredContent).toMatchObject({ category_found: false, products: [] });
    expect(text(result)).toMatch(/There is no category named "Electronics"/);
    expect(text(result)).toMatch(/"Beverages", "Dairy"/);
  });

  it("reports truncation when more products exist than the limit", async () => {
    fake.respond = (sql) =>
      sql === CATALOG_PRODUCTS_SQL ? [1, 2, 3].map((id) => ({ product_id: id, name: `P${id}`, category: "C", unit_price: "1.00" })) : [{ name: "C" }];
    const result = await callTool("list_products", { limit: 2 });
    expect(result.structuredContent).toMatchObject({ truncated: true });
    expect((result.structuredContent as { products: unknown[] }).products).toHaveLength(2);
  });
});

describe("get_sales_summary (eval-09, eval-22 and the date-relative prompts)", () => {
  it("summarizeShown adds the verified top 10 exactly: PKR 389,030 (not 387,160), Butter has the most units (128)", () => {
    const shown = summarizeShown(TOP10, TOTALS_2025.revenue);
    expect(shown).toEqual({
      groups: 10,
      units: 858,
      revenue: "389030.00",
      share_of_total_revenue_percent: 72.5,
      most_units: { key: "Butter 100g", units: 128 },
    });
  });

  it("states the shown sums and the most-units product in the text, and does not add up orders across products", async () => {
    fake.respond = (sql) => (sql === summarySql("product") ? TOP10 : sql === SUMMARY_TOTALS_SQL ? [TOTALS_2025] : []);
    const result = await callTool("get_sales_summary", { group_by: "product", limit: 10 });
    const t = text(result);
    expect(t).toMatch(/The 10 product row\(s\) shown add up to 858 unit\(s\) and 389030\.00 \(72\.5% of total revenue\)/);
    expect(t).toMatch(/orders are not added up/);
    expect(t).toMatch(/Most units among the rows shown: "Butter 100g" \(128\)/);
    expect(result.structuredContent).toMatchObject({ shown: { revenue: "389030.00", most_units: { key: "Butter 100g", units: 128 } }, data_range: null });
    // A non-empty range costs no extra read.
    expect(fake.reads).toHaveLength(1);
  });

  it("groups by category and by quarter with fixed SQL (composite joins on org_id)", async () => {
    expect(summarySql("category")).toMatch(/JOIN public\.categories AS cat ON cat\.org_id = p\.org_id AND cat\.category_id = p\.category_id/);
    expect(summarySql("category")).toMatch(/JOIN public\.products AS p ON p\.org_id = i\.org_id/);
    expect(summarySql("quarter")).toMatch(/to_char\(o\.order_date, 'YYYY-"Q"Q'\)/);
    for (const group of ["quarter", "category"]) {
      fake.reads = [];
      const result = await callTool("get_sales_summary", { group_by: group });
      expect(result.isError).toBeFalsy();
      for (const q of allReads()) expect(q.params[0]).toBe(testScope().orgId);
    }
  });

  it("an empty range (\"this year\" = 2026) reads the data range once and tells the user which dates have data", async () => {
    fake.respond = (sql) =>
      sql === SUMMARY_TOTALS_SQL
        ? [{ orders: 0, units: 0, revenue: "0.00" }]
        : sql === DATA_RANGE_SQL
          ? [{ first_order_date: "2025-01-01", last_order_date: "2025-12-31", orders: 250 }]
          : [];
    const result = await callTool("get_sales_summary", { group_by: "product", from: "2026-01-01", to: "2026-12-09" });
    expect(fake.reads).toHaveLength(2);
    expect(fake.reads[1]).toEqual([{ text: DATA_RANGE_SQL, params: [testScope().orgId] }]);
    expect(text(result)).toMatch(/No sales in this range\. Your company's orders run from 2025-01-01 to 2025-12-31 \(250 orders\)/);
    expect(result.structuredContent).toMatchObject({ data_range: { first_order_date: "2025-01-01", last_order_date: "2025-12-31", orders: 250 } });
  });

  it("a company with no orders at all is told so", () => {
    expect(emptyRangeNote({ first_order_date: null, last_order_date: null, orders: 0 })).toBe("Your company has no orders recorded yet.");
  });
});

describe("answer_business_question (eval-10 basket analysis, column names, empty range)", () => {
  it("runs products_bought_together for the token's company with a bound limit", async () => {
    fake.respond = (sql) =>
      sql === QUESTIONS.products_bought_together.sql ? [{ product_a: "Butter 100g", product_b: "Fresh Milk 1L", orders_together: 7 }] : [];
    const result = await callTool("answer_business_question", { question: "products_bought_together", limit: 3 });
    expect(result.isError).toBeFalsy();
    const [q] = allReads();
    expect(q.params).toEqual([testScope().orgId, "2025-01-01", "2026-01-01", 3]);
    expect(text(result)).toMatch(/columns: product_a \| product_b \| orders_together\n- Butter 100g \| Fresh Milk 1L \| 7/);
  });

  it("counts each pair once per order and never pairs a product with itself", () => {
    const sql = QUESTIONS.products_bought_together.sql;
    expect(sql).toMatch(/b\.product_id > a\.product_id/);
    expect(sql).toMatch(/count\(DISTINCT o\.order_id\)/);
  });

  it("an empty range adds the data-range note", async () => {
    fake.respond = (sql) => (sql === DATA_RANGE_SQL ? [{ first_order_date: "2025-01-01", last_order_date: "2025-12-31", orders: 250 }] : []);
    const result = await callTool("answer_business_question", { question: "top_products", from: "2026-01-01", to: "2026-12-09" });
    expect(text(result)).toMatch(/\(no rows\)\nNo sales in this range\. Your company's orders run from 2025-01-01 to 2025-12-31/);
    expect(fake.reads[1]).toEqual([{ text: DATA_RANGE_SQL, params: [testScope().orgId] }]);
  });
});

describe("compare_designs (eval-07, eval-17: both full answers in the text)", () => {
  it("returns the normalized AND flat rows with column names, plus every multi-product order", async () => {
    fake.respond = (sql) => {
      if (sql === QUESTIONS.revenue_by_category.sql) return [{ category: "Household", units: 1, revenue: "140940.00" }];
      if (sql === FLAT_QUESTIONS.revenue_by_category.sql)
        return [
          { category: "Household", sheet_rows: 1, revenue: "132240.00" },
          { category: "Household; Personal Care", sheet_rows: 1, revenue: "4860.00" },
        ];
      if (sql === ANOMALY_QUERIES.multi_product_cells)
        return [
          { order_id: "SO-2025-0025", products_in_one_cell: "Trash Bags 30pc; Dishwash Liquid 500ml", quantities_in_one_cell: "1; 1" },
          { order_id: "SO-2025-0075", products_in_one_cell: "Laundry Powder 1kg; Herbal Shampoo 400ml", quantities_in_one_cell: "1; 1" },
        ];
      if (sql.includes("sheet_rows")) return [{ sheet_rows: 3 }];
      return [];
    };
    const result = await callTool("compare_designs", { question: "revenue_by_category" });
    const t = text(result);
    expect(t).toMatch(/Normalized tables answer:\ncolumns: category \| units \| revenue\n- Household \| 1 \| 140940\.00/);
    expect(t).toMatch(/Flat sheet answer:\ncolumns: category \| sheet_rows \| revenue\n- Household \| 1 \| 132240\.00\n- Household; Personal Care \| 1 \| 4860\.00/);
    expect(t).toMatch(/order SO-2025-0025: .*; order SO-2025-0075: /);
    for (const q of allReads()) expect(q.params[0]).toBe(testScope().orgId);
  });
});
