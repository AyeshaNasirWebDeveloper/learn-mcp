// Step 09: the MCP Apps wiring, over real MCP requests behind the REAL token
// check (the database is a recording fake, as in order-tools.test.ts).
// Proves:
// - the ui:// resources (four from Step 14) are listed, resolve, carry the MCP Apps MIME type
//   and are self-contained (no external script, style or import);
// - each widget tool points at the right resource (_meta.ui.resourceUri, plus
//   the older "ui/resourceUri" key), and every pointer resolves;
// - tools still return a text answer (the fallback for hosts without widgets);
// - open_order_form only READS the token's company and never writes;
// - a widget's callServerTool is an ordinary tools/call: no token -> 401, a
//   company id in the arguments -> refused, and the company is the token's.
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../src/db";
import { protectMcp } from "../src/identity";
import { FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL } from "../src/order-form";
import { FORM_OPTIONS_MAX } from "../src/order-form-schemas";
import { FIND_CUSTOMER_SQL, FIND_PRODUCTS_SQL, ORDER_TOTAL_SQL } from "../src/order-tools";
import { createServer } from "../src/server";
import { WIDGETS } from "../src/ui/widgets";
import { callTool, rawRpc, readJsonRpc, rpc, setMcpFetcher, testScope, useSignedInUser } from "./helpers";

const fake = {
  tenants: [] as string[],
  reads: [] as ReadQuery[][],
  writes: 0,
  readRows: [] as Record<string, unknown>[][],
  failRead: false,
  answer: (_text: string, _params: unknown[]): Record<string, unknown>[] => [],
};
const writeStatements: { text: string; params: unknown[] }[] = [];

const fakeDb = ({ orgId }: { orgId: string }): TenantDb => {
  fake.tenants.push(orgId);
  return {
    read: async (queries) => {
      fake.reads.push(queries);
      if (fake.failRead) throw Object.assign(new Error("connection reset with secret details"), { code: "08006" });
      return queries.map((_, i) => fake.readRows[i] ?? []);
    },
    write: async <T>(fn: (query: Query) => Promise<T>): Promise<T> => {
      fake.writes += 1;
      return fn(async (text, params = []) => {
        writeStatements.push({ text, params });
        return fake.answer(text, params);
      });
    },
  };
};

const handler = createMcpHandler((ctx) => createServer(ctx, fakeDb));
const protectedHandler = protectMcp((request, authInfo) => handler.fetch(request, { authInfo }));
beforeAll(() => setMcpFetcher(protectedHandler));
afterAll(() => setMcpFetcher(undefined));
useSignedInUser("Widget Tester");

beforeEach(() => {
  fake.tenants = [];
  fake.reads = [];
  fake.writes = 0;
  fake.readRows = [];
  fake.failRead = false;
  fake.answer = () => [];
  writeStatements.length = 0;
});

type Resource = { uri: string; name: string; mimeType?: string };
type Content = { uri: string; mimeType?: string; text?: string; _meta?: Record<string, unknown> };
type Tool = { name: string; description?: string; _meta?: Record<string, unknown>; annotations?: Record<string, unknown>; inputSchema?: { properties?: Record<string, unknown> } };

const resultOf = <T>(r: unknown) => r as T;
const text = (r: { content?: { text: string }[] }) => r.content?.[0]?.text ?? "";

async function listTools(): Promise<Record<string, Tool>> {
  const response = await rpc("tools/list", {});
  const tools = (response.result?.tools ?? []) as Tool[];
  return Object.fromEntries(tools.map((t) => [t.name, t]));
}

async function readResource(uri: string): Promise<Content> {
  const response = await rpc("resources/read", { uri }, uri);
  expect(response.error, JSON.stringify(response.error)).toBeUndefined();
  const contents = resultOf<{ contents: Content[] }>(response.result).contents;
  expect(contents).toHaveLength(1);
  return contents[0];
}

describe("MCP Apps extension", () => {
  it("server/discover declares io.modelcontextprotocol/ui with the MCP Apps MIME type, beside tools and resources", async () => {
    const response = await rpc("server/discover", {});
    expect(response.error, JSON.stringify(response.error)).toBeUndefined();
    const caps = (response.result as unknown as { capabilities?: { extensions?: Record<string, { mimeTypes?: string[] }>; tools?: unknown; resources?: unknown } }).capabilities;
    expect(caps?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes).toEqual([RESOURCE_MIME_TYPE]);
    expect(caps?.tools).toBeDefined();
    expect(caps?.resources).toBeDefined();
  });
});

describe("UI resources", () => {
  it("lists exactly the four ui:// widgets (Step 14 adds task-status) with the MCP Apps MIME type", async () => {
    const response = await rpc("resources/list", {});
    const resources = resultOf<{ resources: Resource[] }>(response.result).resources;
    expect(resources.map((r) => r.uri).sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const r of resources) {
      expect(r.uri).toMatch(/^ui:\/\//);
      expect(r.mimeType).toBe(RESOURCE_MIME_TYPE);
    }
    expect(RESOURCE_MIME_TYPE).toBe("text/html;profile=mcp-app");
  });

  it("each resource resolves to a self-contained HTML page (no external scripts, styles or imports)", async () => {
    for (const widget of Object.values(WIDGETS)) {
      const page = await readResource(widget.uri);
      expect(page.uri).toBe(widget.uri);
      expect(page.mimeType).toBe(RESOURCE_MIME_TYPE);
      const html = page.text ?? "";
      expect(html.startsWith("<!doctype html>")).toBe(true);
      expect(html).toContain('<div id="root"></div>');
      expect(html).toContain("<script>");
      expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
      expect(html).not.toMatch(/<link[^>]*stylesheet/i);
      expect(html).not.toMatch(/from\s*["']https?:\/\//);
      expect(html).not.toContain("window.openai");
      // A widget page is the same for everyone: code only, never data.
      expect(html).not.toContain(testScope().orgId);
      expect(html.length).toBeLessThan(800_000);
    }
    expect(fake.reads).toHaveLength(0);
  });

  it("an unknown ui:// URI is not served", async () => {
    const response = await rpc("resources/read", { uri: "ui://stockroom/nope.html" }, "ui://stockroom/nope.html");
    expect(response.error).toBeDefined();
  });
});

describe("tool to widget links", () => {
  it("list_orders -> OrdersTable, get_sales_summary -> SalesChart, open_order_form -> OrderForm; create_order has no widget", async () => {
    const tools = await listTools();
    const expected: Record<string, string> = {
      list_orders: WIDGETS.ordersTable.uri,
      get_sales_summary: WIDGETS.salesChart.uri,
      open_order_form: WIDGETS.orderForm.uri,
    };
    for (const [name, uri] of Object.entries(expected)) {
      const meta = tools[name]?._meta as { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } | undefined;
      expect(meta?.ui?.resourceUri, name).toBe(uri);
      expect(meta?.["ui/resourceUri"], name).toBe(uri);
    }
    expect(tools.create_order?._meta?.ui).toBeUndefined();
    // Every pointer resolves.
    for (const uri of Object.values(expected)) expect((await readResource(uri)).text?.length).toBeGreaterThan(1000);
  });

  it("descriptions tell the model which tool fits which request", async () => {
    const tools = await listTools();
    expect(tools.list_orders?.description).toMatch(/recent orders/);
    expect(tools.list_orders?.description).toMatch(/use get_sales_summary/);
    expect(tools.get_sales_summary?.description).toMatch(/monthly sales/);
    expect(tools.get_sales_summary?.description).toMatch(/most revenue/);
    expect(tools.open_order_form?.description).toMatch(/create, place or start an order/);
    expect(tools.create_order?.description).toMatch(/call open_order_form instead/);
    expect(tools.find_products?.description).toMatch(/use get_sales_summary/);
    expect(tools.search_sales_policy?.description).toMatch(/POLICIES only/);
  });

  it("open_order_form is read-only and takes no company or user id", async () => {
    const tool = (await listTools()).open_order_form;
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys(tool?.inputSchema?.properties ?? {}).sort()).toEqual(["customer_name", "product_name", "quantity"]);
  });
});

describe("text fallback for hosts without widgets", () => {
  it("list_orders and get_sales_summary still answer in text beside the structured data", async () => {
    fake.readRows = [[{ order_id: "SO-1", order_date: "2025-03-01", customer_id: "7", customer_name: "Mehran", lines: 2, total: "10.00" }]];
    const orders = await callTool("list_orders", { limit: 5 });
    expect(text(orders)).toContain("SO-1");
    expect(orders.structuredContent).toBeDefined();
    fake.readRows = [[{ key: "2025-01", id: null, orders: 3, units: 9, revenue: "100.00" }], [{ orders: 3, units: 9, revenue: "100.00" }]];
    const summary = await callTool("get_sales_summary", { group_by: "month" });
    expect(text(summary)).toContain("Total: 3 order(s)");
  });
});

describe("open_order_form", () => {
  const customers = [
    { customer_id: "7", name: "Mehran Retail", city: "Karachi" },
    { customer_id: "8", name: "Zaitoon Mart", city: "Lahore" },
  ];
  const products = [
    { product_id: "1", name: "Milk Powder", unit_price: "450.00" },
    { product_id: "2", name: "Milk Powder Large", unit_price: "800.00" },
    { product_id: "3", name: "Dishwash Liquid", unit_price: "120.00" },
  ];

  it("reads customers and products of the token's company only, and writes nothing", async () => {
    fake.readRows = [customers, products];
    const result = await callTool("open_order_form", { product_name: "milk powder", quantity: 2 });
    expect(result.isError).toBeFalsy();
    expect(fake.writes).toBe(0);
    expect(fake.tenants).toEqual([testScope().orgId]);
    const [queries] = fake.reads;
    expect(queries.map((q) => q.text)).toEqual([FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL]);
    for (const q of queries) expect(q.params).toEqual([testScope().orgId, FORM_OPTIONS_MAX + 1]);
    const out = result.structuredContent as { prefill: { product_id: number | null; customer_id: number | null; quantity: number | null }; products: unknown[]; truncated: boolean };
    // "milk powder" matches one product exactly, even though two contain it.
    expect(out.prefill).toEqual({ product_id: 1, customer_id: null, quantity: 2 });
    expect(out.products).toHaveLength(3);
    expect(out.truncated).toBe(false);
    expect(text(result)).toContain("NOTHING has been ordered yet");
    expect(text(result)).toContain('"Milk Powder" (#1)');
  });

  it("an ambiguous or unknown name preselects nothing (the user chooses)", async () => {
    fake.readRows = [customers, products];
    const result = await callTool("open_order_form", { product_name: "milk", customer_name: "nobody" });
    const out = result.structuredContent as { prefill: { product_id: number | null; customer_id: number | null } };
    expect(out.prefill.product_id).toBeNull();
    expect(out.prefill.customer_id).toBeNull();
    expect(text(result)).toContain('no single product matched "milk"');
  });

  it("caps the lists at FORM_OPTIONS_MAX and says so", async () => {
    const many = Array.from({ length: FORM_OPTIONS_MAX + 1 }, (_, i) => ({ customer_id: String(i + 1), name: `C${i}`, city: "X" }));
    fake.readRows = [many, products];
    const out = (await callTool("open_order_form", {})).structuredContent as { customers: unknown[]; truncated: boolean };
    expect(out.customers).toHaveLength(FORM_OPTIONS_MAX);
    expect(out.truncated).toBe(true);
  });

  it("validates its input and hides database details on failure", async () => {
    for (const args of [{ quantity: 0 }, { quantity: 1.5 }, { product_name: "x".repeat(101) }]) {
      expect((await callTool("open_order_form", args)).isError, JSON.stringify(args)).toBe(true);
    }
    fake.failRead = true;
    const failed = await callTool("open_order_form", {});
    expect(failed.isError).toBe(true);
    expect(text(failed)).not.toContain("secret details");
  });
});

describe("widget callbacks are ordinary, authenticated tool calls", () => {
  const happy = (t: string, params: unknown[]): Record<string, unknown>[] => {
    if (t === FIND_CUSTOMER_SQL) return [{ customer_id: String(params[1]), name: "Mehran Retail" }];
    if (t === FIND_PRODUCTS_SQL) return [{ product_id: "1", name: "Milk Powder", unit_price: "450.00" }];
    if (t === ORDER_TOTAL_SQL) return [{ total: "900.00" }];
    return [];
  };

  it("the OrderForm's create_order call (customer_id + one item) creates the order for the token's company", async () => {
    fake.answer = happy;
    // Exactly the arguments widgets/order-form/validate.ts builds.
    const result = await callTool("create_order", { customer_id: 7, items: [{ product_id: 1, quantity: 2 }] });
    expect(result.isError).toBeFalsy();
    expect(writeStatements.every((s) => s.params[0] === testScope().orgId)).toBe(true);
    expect((result.structuredContent as { total: string }).total).toBe("900.00");
  });

  it("without a token a widget's tool call is refused with 401 before any query", async () => {
    for (const name of ["create_order", "list_orders", "open_order_form"]) {
      const response = await rawRpc("tools/call", { name, arguments: name === "create_order" ? { customer_id: 7, items: [{ product_id: 1, quantity: 1 }] } : {} }, name, undefined);
      expect(response.status, name).toBe(401);
    }
    expect(fake.reads).toHaveLength(0);
    expect(fake.writes).toBe(0);
  });

  it("a company or user id added by a (tampered) widget is refused, so it can never change the tenant", async () => {
    for (const [name, args] of [
      ["create_order", { customer_id: 7, items: [{ product_id: 1, quantity: 1 }], org_id: "someone-else" }],
      ["create_order", { customer_id: 7, items: [{ product_id: 1, quantity: 1 }], organizationId: "someone-else" }],
      ["list_orders", { cursor: "x", company_id: "someone-else" }],
      ["open_order_form", { product_name: "Milk Powder", tenant_id: "someone-else" }],
      ["get_sales_summary", { group_by: "month", user_id: "someone-else" }],
    ] as const) {
      const response = await readJsonRpc(await rawRpc("tools/call", { name, arguments: args }, name, await currentToken()));
      expect(response.error?.code, `${name} ${JSON.stringify(args)}`).toBe(-32602);
    }
    expect(fake.reads).toHaveLength(0);
    expect(fake.writes).toBe(0);
  });
});

// The signed-in user's token, read back from a request the helpers make.
async function currentToken(): Promise<string> {
  let token = "";
  setMcpFetcher(async (request) => {
    token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    return protectedHandler(request);
  });
  await rpc("tools/list", {});
  setMcpFetcher(protectedHandler);
  return token;
}
