// The sales tools without a database. The test builds the SAME server as the
// Worker (src/server.ts createServer) but with a fake read runner that records
// every query, and puts it behind the REAL token check (protectMcp: signature,
// audience, D1 membership and role). So these tests prove what the server would
// send for a real signed-in user:
// - every query's $1 is the company from the caller's token,
// - every table is filtered by org_id and every JOIN matches org_id,
// - the model's input never reaches the SQL text,
// - the tools are read-only and return structured results.
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ANOMALY_QUERIES, FLAT_QUESTIONS, buildComparePlan } from "../src/compare";
import type { ReadQuery } from "../src/db";
import { protectMcp } from "../src/identity";
import { QUESTIONS, QUESTION_NAMES, buildQuestionQuery } from "../src/questions";
import { createServer } from "../src/server";
import { callTool, rpc, setMcpFetcher, testScope, useSignedInUser } from "./helpers";

const fake = {
  calls: [] as { queries: ReadQuery[] }[],
  rows: [] as Record<string, unknown>[][],
  fail: undefined as unknown,
};

const fakeRun = async (queries: ReadQuery[]): Promise<Record<string, unknown>[][]> => {
  fake.calls.push({ queries });
  if (fake.fail) throw fake.fail;
  return queries.map((_, index) => fake.rows[index] ?? []);
};

const fakeHandler = createMcpHandler((ctx) => createServer(ctx, () => ({ read: fakeRun, write: async () => { throw new Error("no writes in this test"); } })));
const fakeMcp = protectMcp((request, authInfo) => fakeHandler.fetch(request, { authInfo }));

beforeAll(() => setMcpFetcher(fakeMcp));
afterAll(() => setMcpFetcher(undefined));

useSignedInUser("Sales Tester");

beforeEach(() => {
  fake.calls = [];
  fake.rows = [];
  fake.fail = undefined;
});

// ---------- Static checks over every fixed query ----------

/** Every `JOIN <table> AS <alias> ON ...` must compare org_id on both sides. */
function joinsWithoutOrgId(sql: string): string[] {
  const problems: string[] = [];
  for (const match of sql.matchAll(/JOIN\s+([a-z_.]+)\s+AS\s+(\w+)\s+ON\s+([^\n]+)/gi)) {
    const [, table, alias, on] = match;
    if (!new RegExp(`\\b${alias}\\.org_id\\s*=\\s*\\w+\\.org_id\\b|\\b\\w+\\.org_id\\s*=\\s*${alias}\\.org_id\\b`).test(on)) {
      problems.push(`${table} AS ${alias}: ${on.trim()}`);
    }
  }
  return problems;
}

const allTenantQueries = (): { name: string; query: ReadQuery }[] => [
  ...QUESTION_NAMES.map((name) => ({
    name,
    query: buildQuestionQuery(name, "org-A", { from: "2025-01-01", to: "2026-01-01", limit: 5 }),
  })),
  // The flat-sheet version of each question (what compare_designs runs) ...
  ...QUESTION_NAMES.map((name) => ({
    name: `flat ${name}`,
    query: buildComparePlan(name, "org-A", { from: "2025-01-01", to: "2026-01-01", limit: 5 }).queries[1],
  })),
  // ... and the three anomaly-detail queries.
  ...Object.keys(ANOMALY_QUERIES).map((kind) => ({
    name: `anomaly ${kind}`,
    query: { text: ANOMALY_QUERIES[kind as keyof typeof ANOMALY_QUERIES], params: ["org-A", "2025-01-01", "2026-01-01"] },
  })),
];

describe("fixed SQL (static checks)", () => {
  it("has exactly eleven questions, each with a flat-sheet version", () => {
    // Step 18 added products_bought_together (basket analysis).
    expect(QUESTION_NAMES).toHaveLength(11);
    expect(Object.keys(QUESTIONS).sort()).toEqual([...QUESTION_NAMES].sort());
    expect(Object.keys(FLAT_QUESTIONS).sort()).toEqual([...QUESTION_NAMES].sort());
  });

  it("the flat versions read only staging.flat_sales and never cast a list cell", () => {
    for (const name of QUESTION_NAMES) {
      const sql = FLAT_QUESTIONS[name].sql;
      expect(sql, name).toMatch(/FROM staging.flat_sales AS f/);
      expect(sql, name).not.toMatch(/public./);
      expect(sql, name).not.toMatch(/(quantity|unit_price)s*::/);
    }
  });

  for (const { name, query } of allTenantQueries()) {
    it(`${name}: $1 is the company, filtered by org_id = $1, every JOIN matches org_id`, () => {
      expect(query.params[0]).toBe("org-A");
      expect(query.text).toMatch(/org_id = \$1\b/);
      expect(joinsWithoutOrgId(query.text)).toEqual([]);
      // Only placeholders that have a parameter: no more, no fewer.
      const used = new Set([...query.text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect(Math.max(...used)).toBe(query.params.length);
      // Nothing from the input is written into the SQL text.
      expect(query.text).not.toContain("org-A");
      expect(query.text).not.toContain("2025-01-01");
      expect(query.text.toLowerCase()).not.toMatch(/\b(insert|update|delete|drop|alter|truncate|create)\b/);
    });
  }

  it("the static check really catches a JOIN without org_id", () => {
    expect(joinsWithoutOrgId("FROM a AS x\nJOIN public.orders AS o\n  ON o.order_id = x.order_id")).toHaveLength(1);
  });
});

// ---------- Through real MCP requests with a real token ----------

describe("tools over MCP (fake database)", () => {
  it("lists the three sales tools as read-only", async () => {
    const response = await rpc("tools/list", {});
    const tools = response.result?.tools ?? [];
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).toBe(false);
      expect(tool?.outputSchema).toBeDefined();
    }
  });

  it("answer_business_question sends the TOKEN's company as $1 and the dates as parameters", async () => {
    fake.rows = [[{ month: "2025-01", orders: "20", revenue: "41000.00" }]];
    const result = await callTool("answer_business_question", { question: "monthly_revenue", from: "2025-01-01", to: "2025-02-01" });
    expect(result.isError).toBeFalsy();
    expect(fake.calls).toHaveLength(1);
    const [query] = fake.calls[0].queries;
    expect(query.params).toEqual([testScope().orgId, "2025-01-01", "2025-02-01"]);
    expect(result.structuredContent).toEqual({
      question: "monthly_revenue",
      from: "2025-01-01",
      to: "2025-02-01",
      rows: [{ month: "2025-01", orders: "20", revenue: "41000.00" }],
    });
  });

  // Step 07: a company id argument is now REFUSED before any query (identity.ts),
  // not silently ignored.
  it("refuses a company id passed as an argument, before touching the database", async () => {
    const response = await rpc(
      "tools/call",
      { name: "answer_business_question", arguments: { question: "top_products", org_id: "someone-else", limit: 3 } },
      "answer_business_question",
    );
    expect(response.error?.code).toBe(-32602);
    expect(response.error?.message).toContain("never take a company or user id");
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses an invalid question before touching the database", async () => {
    const response = await rpc("tools/call", { name: "answer_business_question", arguments: { question: "SELECT 1" } }, "answer_business_question");
    const refused = response.error !== undefined || response.result?.isError === true;
    expect(refused).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });

  it("compare_designs runs the normalized and flat versions of the SAME question for the token's company", async () => {
    fake.rows = [
      [{ city: "Hyderabad", customers: "2", revenue: "100.00" }],
      [{ city: "Karachi", customers: "1", revenue: "60.00" }, { city: "Hyderabad", customers: "2", revenue: "40.00" }],
      [{ customer: "Mehran Retail", cities_in_sheet: "Hyderabad, Karachi", city_now: "Hyderabad" }],
      [{ sheet_rows: "3" }],
    ];
    const result = await callTool("compare_designs", { question: "revenue_by_city" });
    expect(result.isError).toBeFalsy();
    const queries = fake.calls[0].queries;
    // normalized answer, flat answer, the customer_cities anomaly, the sheet row count
    expect(queries).toHaveLength(4);
    expect(queries[0].text).toBe(QUESTIONS.revenue_by_city.sql);
    expect(queries[1].text).toBe(FLAT_QUESTIONS.revenue_by_city.sql);
    for (const query of queries) expect(query.params).toEqual([testScope().orgId, "2025-01-01", "2026-01-01"]);
    const content = result.structuredContent as { anomalies: Record<string, unknown>; findings: string[]; flat: { note: string } };
    expect(Object.keys(content.anomalies)).toEqual(["customer_cities"]);
    expect(content.findings.join(" ")).toContain("Mehran Retail");
    expect(content.findings.join(" ")).toContain("Total revenue is the same in both designs: 100.00");
  });

  it("compare_designs says when the company has no flat sheet", async () => {
    fake.rows = [[], [], [{ sheet_rows: "0" }]];
    const result = await callTool("compare_designs", { question: "monthly_revenue" });
    expect((result.structuredContent as { findings: string[] }).findings[0]).toMatch(/no flat sales sheet/);
  });

  it("describe_schema reads catalog metadata only (no company data)", async () => {
    fake.rows = [
      [{ table_schema: "public", table_name: "customers", column_name: "org_id", data_type: "text", is_nullable: "NO" }],
      [{ table_schema: "public", table_name: "customers", name: "customers_pkey", kind: "p", definition: "PRIMARY KEY (org_id, customer_id)" }],
    ];
    const result = await callTool("describe_schema", {});
    expect(result.isError).toBeFalsy();
    const sql = fake.calls[0].queries.map((q) => q.text).join("\n");
    expect(sql).toMatch(/information_schema\.columns/);
    expect(sql).toMatch(/pg_catalog\.pg_constraint/);
    expect(sql).not.toMatch(/FROM public\.|FROM staging\./);
    const tables = (result.structuredContent as { tables: { name: string; constraints: unknown[] }[] }).tables;
    expect(tables.find((t) => t.name === "public.customers")?.constraints).toEqual([
      { kind: "primary_key", definition: "PRIMARY KEY (org_id, customer_id)" },
    ]);
  });

  // Step 18 regression: the text summary used to drop CHECK constraints, so a
  // client said there were none and that zero or negative quantities and
  // prices were allowed. These rows are the real order_items and products
  // definitions read from pg_constraint on the step-18 branch.
  describe("describe_schema reports every constraint kind (CHECK included)", () => {
    const columnRows = [
      { table_schema: "public", table_name: "products", column_name: "unit_price", data_type: "numeric", is_nullable: "NO" },
      { table_schema: "public", table_name: "order_items", column_name: "quantity", data_type: "integer", is_nullable: "NO" },
      { table_schema: "public", table_name: "order_items", column_name: "unit_price", data_type: "numeric", is_nullable: "NO" },
    ];
    const constraintRows = [
      { table_schema: "public", table_name: "products", name: "products_pkey", kind: "p", definition: "PRIMARY KEY (org_id, product_id)" },
      { table_schema: "public", table_name: "products", name: "products_org_id_name_key", kind: "u", definition: "UNIQUE (org_id, name)" },
      { table_schema: "public", table_name: "products", name: "products_category_fkey", kind: "f", definition: "FOREIGN KEY (org_id, category_id) REFERENCES categories(org_id, category_id)" },
      { table_schema: "public", table_name: "products", name: "products_unit_price_check", kind: "c", definition: "CHECK ((unit_price >= (0)::numeric))" },
      { table_schema: "public", table_name: "order_items", name: "order_items_pkey", kind: "p", definition: "PRIMARY KEY (org_id, order_id, product_id)" },
      { table_schema: "public", table_name: "order_items", name: "order_items_order_fkey", kind: "f", definition: "FOREIGN KEY (org_id, order_id) REFERENCES orders(org_id, order_id)" },
      { table_schema: "public", table_name: "order_items", name: "order_items_quantity_check", kind: "c", definition: "CHECK ((quantity > 0))" },
      { table_schema: "public", table_name: "order_items", name: "order_items_unit_price_check", kind: "c", definition: "CHECK ((unit_price >= (0)::numeric))" },
    ];
    type Described = { name: string; columns: { name: string; nullable: boolean }[]; constraints: { kind: string; definition: string }[] };
    const textOf = (result: { content?: unknown }) =>
      ((result.content ?? []) as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    const section = (text: string, table: string) => text.split("\n").reduce<{ on: boolean; lines: string[] }>(
      (acc, line) => {
        if (/^\S/.test(line)) acc.on = line.startsWith(`${table}:`);
        if (acc.on) acc.lines.push(line);
        return acc;
      },
      { on: false, lines: [] },
    ).lines.join("\n");

    it("structured output keeps CHECK constraints with their definitions, next to the other kinds", async () => {
      fake.rows = [columnRows, constraintRows];
      const result = await callTool("describe_schema", {});
      expect(result.isError).toBeFalsy();
      const tables = (result.structuredContent as { tables: Described[] }).tables;
      const items = tables.find((t) => t.name === "public.order_items");
      expect(items?.constraints.filter((c) => c.kind === "check").map((c) => c.definition)).toEqual([
        "CHECK ((quantity > 0))",
        "CHECK ((unit_price >= (0)::numeric))",
      ]);
      expect(items?.constraints.map((c) => c.kind).sort()).toEqual(["check", "check", "foreign_key", "primary_key"]);
      expect(items?.columns).toEqual([
        { name: "quantity", type: "integer", nullable: false },
        { name: "unit_price", type: "numeric", nullable: false },
      ]);
    });

    it("the text a client reads lists every kind, with counts taken from the catalog rows", async () => {
      fake.rows = [columnRows, constraintRows];
      const text = textOf(await callTool("describe_schema", {}));
      // Counts come from the rows above (3 CHECK, 2 PK, 2 FK, 1 UNIQUE), not from a fixed number.
      expect(text).toContain("3 CHECK");
      expect(text).toContain("2 PRIMARY KEY");
      expect(text).toContain("2 FOREIGN KEY");
      expect(text).toContain("1 UNIQUE");
      expect(text).toContain("(8 total)");
      const products = section(text, "public.products");
      expect(products).toContain("primary key: PRIMARY KEY (org_id, product_id)");
      expect(products).toContain("unique: UNIQUE (org_id, name)");
      expect(products).toContain("foreign keys: FOREIGN KEY (org_id, category_id) REFERENCES categories(org_id, category_id)");
      expect(products).toContain("check constraints: CHECK ((unit_price >= (0)::numeric))");
    });

    it("regression: the text shows the checks that forbid zero/negative quantities and negative prices", async () => {
      fake.rows = [columnRows, constraintRows];
      const items = section(textOf(await callTool("describe_schema", {})), "public.order_items");
      expect(items).toContain("check constraints: CHECK ((quantity > 0)); CHECK ((unit_price >= (0)::numeric))");
      expect(items).not.toMatch(/check constraints: none/);
      // The old summary had a single "keys:" line that left CHECK out.
      expect(items).not.toMatch(/^\s*keys:/m);
    });

    it("says \"none\" only for a kind the catalog really has none of", async () => {
      fake.rows = [columnRows, constraintRows];
      const text = textOf(await callTool("describe_schema", {}));
      expect(section(text, "public.order_items")).toContain("unique: none");
      // A table with no catalog rows at all shows "none" for every kind, not a blank.
      const customers = section(text, "public.customers");
      for (const label of ["primary key", "foreign keys", "unique", "check constraints"]) expect(customers).toContain(`${label}: none`);
    });

    it("the tool description tells the client to report CHECK constraints and not to infer absence", async () => {
      const list = await rpc("tools/list", {}, "describe_schema");
      const tool = (list.result?.tools as { name: string; description?: string }[]).find((t) => t.name === "describe_schema");
      expect(tool?.description).toMatch(/CHECK constraints with their exact SQL definitions/);
      expect(tool?.description).toMatch(/never because a summary left it out/);
    });
  });

  it("a database error becomes a safe message with no SQL or connection details", async () => {
    fake.fail = Object.assign(new Error("relation \"public.orders\" ... postgresql://secret@host"), { code: "57014" });
    const result = await callTool("answer_business_question", { question: "monthly_revenue" });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result);
    expect(text).not.toContain("postgresql://");
    expect(text).not.toContain("public.orders");
  });
});

