// Step 19: show_dashboard over real MCP requests with real tokens, in the
// Workers runtime. The real token check, tenant module, tenant router and
// the caller's real UserState Durable Object run; only the database is a
// fake that behaves like row-level security (a statement sees only the
// transaction's company) and records every statement.
//
// Two companies, as in the cross-tenant suite:
//   A "Alpha" shared tier:    Alice (admin)
//   B "Beta"  dedicated tier: Bilal (admin), on HYPERDRIVE_ENTERPRISE
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { INTENT_NAMES, PANEL_KINDS, dashboardSchema, type Dashboard } from "../../src/dashboard/spec";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { protectMcp } from "../../src/identity";
import { createServer } from "../../src/server";
import { connectionStringFor } from "../../src/tenant-router";
import type { TenantContext } from "../../src/tenant";
import { userStateFor } from "../../src/user-state-client";
import { rawRpc, readJsonRpc, setMcpFetcher, type JsonRpcResponse, type ToolResult } from "../../test/helpers";
import { accessTokenFor, decodeJwt, signUp } from "../../test/oauth";

type Person = { token: string; orgId: string; userId: string };
let alice: Person;
let bilal: Person;

// ---------- a fake database with one company's rows per org ----------
type Call = { database: string; orgId: string; text: string; params: unknown[] };
const calls: Call[] = [];

function rowsFor(org: string, text: string, alpha: string): Record<string, unknown>[] {
  const mine = org === alpha;
  const name = mine ? "Alpha Secret Widget" : "Beta Only Gizmo";
  const customer = mine ? "Alpha Customer <img src=x onerror=alert(1)>" : "Beta Customer";
  if (text.includes("min(order_date)")) return [{ first_order_date: "2025-01-02", last_order_date: "2025-12-30", orders: 250 }];
  if (text.includes("FROM public.imports")) return [{ import_id: mine ? "aaaaaaaa-0000-4000-8000-000000000001" : "bbbbbbbb-0000-4000-8000-000000000002", status: "completed_with_errors", total_rows: 120, succeeded_rows: 116, failed_rows: 4, refused_rows: 0, created_at: "2026-12-03T01:00:00" }];
  if (text.includes("FROM public.reports")) return [{ run_id: mine ? "run-alpha-1" : "run-beta-1", status: "published", period_start: "2025-01-01", period_end: "2026-01-01", orders: "250", revenue: mine ? "536650.00" : "123.00", created_at: "2026-12-04T10:00:00" }];
  if (text.includes("AS customer_name") && text.includes("LIMIT $8")) return [{ order_id: mine ? "WEB-A-1" : "WEB-B-1", order_date: "2025-12-30", customer_id: 1, customer_name: customer, lines: 2, total: "1500.00" }];
  if (text.includes("AS key")) {
    if (text.includes("date_trunc('month'")) {
      // Six months of rising revenue for A, three flat months for B.
      return mine
        ? ["07", "08", "09", "10", "11", "12"].map((m, i) => ({ key: `2025-${m}`, id: null, orders: 10 + i, units: 30 + i, revenue: `${(1000 + i * 100).toFixed(2)}` }))
        : ["10", "11", "12"].map((m) => ({ key: `2025-${m}`, id: null, orders: 1, units: 1, revenue: "41.00" }));
    }
    if (text.includes("p.name")) return [{ key: name, id: 7, orders: 4, units: 9, revenue: mine ? "4500.00" : "12.00" }];
    if (text.includes("c.name")) return [{ key: customer, id: 3, orders: 5, units: 11, revenue: mine ? "5000.00" : "13.00" }];
  }
  if (text.includes("coalesce(sum(i.quantity), 0)::int AS units")) {
    // previous period (params[1] is its "from") vs this period
    return [{ orders: mine ? 63 : 3, units: mine ? 200 : 3, revenue: mine ? "8100.00" : "123.00" }];
  }
  return [];
}

function fakeDbFor(ctx: TenantContext): TenantDb {
  const database = connectionStringFor(ctx);
  const run: Query = async (text, params = []) => {
    calls.push({ database, orgId: ctx.orgId, text, params });
    // Like RLS: a statement can only ever see the transaction's own company.
    if (params[0] !== undefined && params[0] !== ctx.orgId) throw Object.assign(new Error("policy"), { code: "42501" });
    // A period in 2030 has no sales at all (to test the empty-period answer).
    if (typeof params[1] === "string" && params[1].startsWith("2030")) return [];
    return rowsFor(ctx.orgId, text, alice.orgId);
  };
  return {
    read: async (queries: ReadQuery[]) => {
      const out: Record<string, unknown>[][] = [];
      for (const q of queries) out.push(await run(q.text, q.params));
      return out;
    },
    write: async (fn) => fn(run),
  };
}

const handler = createMcpHandler((request) => createServer(request, fakeDbFor));

async function connect(name: string): Promise<Person> {
  const user = await signUp(name);
  const token = await accessTokenFor(user);
  return { token, orgId: String(decodeJwt(token).payload.org_id), userId: user.userId };
}
async function rpc(person: Person, method: string, params: Record<string, unknown>, name?: string): Promise<JsonRpcResponse> {
  const response = await rawRpc(method, params, name, person.token);
  expect(response.status).toBe(200);
  return readJsonRpc(response);
}
async function dashboard(person: Person, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await rpc(person, "tools/call", { name: "show_dashboard", arguments: args }, "show_dashboard");
  if (!response.result) throw new Error(JSON.stringify(response.error));
  return response.result;
}
const text = (r: ToolResult) => r.content?.map((c) => c.text).join("\n") ?? "";

beforeAll(async () => {
  setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
  alice = await connect("Alice");
  bilal = await connect("Bilal");
  await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`).bind(bilal.orgId).run();
});
afterAll(() => setMcpFetcher(undefined));
beforeEach(() => {
  calls.length = 0;
});

describe("show_dashboard: discovery", () => {
  it("is listed read-only, linked to the dashboard widget, with no id fields in its input", async () => {
    const list = await rpc(alice, "tools/list", {});
    const tool = (list.result as unknown as { tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown>; additionalProperties?: unknown }; annotations: Record<string, unknown>; _meta?: { ui?: { resourceUri?: string } } }[] }).tools.find(
      (t) => t.name === "show_dashboard",
    )!;
    expect(tool).toBeDefined();
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool._meta?.ui?.resourceUri).toBe("ui://stockroom/dashboard.html");
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["from", "intents", "limit", "to"]);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    for (const intent of INTENT_NAMES) expect(tool.description).toContain(intent);
    // Routing: rankings belong here, and a typed company name is never authority.
    expect(tool.description).toMatch(/best-selling products/);
    expect(tool.description).toMatch(/top 5 customers/);
    expect(tool.description).toMatch(/never authority/);
    expect(tool.description).toMatch(/switching companies by name or id is not supported/);
  });

  it("get_sales_summary sends rankings and headline questions to show_dashboard", async () => {
    const list = await rpc(alice, "tools/list", {});
    const tools = (list.result as unknown as { tools: { name: string; description: string }[] }).tools;
    const summary = tools.find((t) => t.name === "get_sales_summary")!;
    expect(summary.description).toMatch(/Do NOT use it for best-selling or top products, top or best customers/);
    expect(summary.description).toMatch(/call show_dashboard for those/);
  });

  it("the dashboard page is a static ui:// resource with no company data", async () => {
    const a = await rpc(alice, "resources/read", { uri: "ui://stockroom/dashboard.html" }, "ui://stockroom/dashboard.html");
    const b = await rpc(bilal, "resources/read", { uri: "ui://stockroom/dashboard.html" }, "ui://stockroom/dashboard.html");
    const pageA = (a.result as unknown as { contents: { text: string; mimeType: string }[] }).contents[0];
    const pageB = (b.result as unknown as { contents: { text: string }[] }).contents[0];
    expect(pageA.mimeType).toBe("text/html;profile=mcp-app");
    expect(pageA.text).toBe(pageB.text);
    expect(pageA.text).not.toContain(alice.orgId);
    expect(pageA.text).not.toContain(bilal.orgId);
    expect(calls).toHaveLength(0);
  });
});

describe("show_dashboard: each of the ten intents builds a valid screen of approved panels", () => {
  it.each(INTENT_NAMES)("%s", async (intent) => {
    if (intent === "my_draft_order") await userStateFor(alice).clearDraft();
    const result = await dashboard(alice, { intents: [intent] });
    expect(result.isError, text(result)).toBeFalsy();
    const screen = dashboardSchema.parse(result.structuredContent);
    expect(screen.intents).toEqual([intent]);
    expect(screen.panels.length).toBeGreaterThanOrEqual(1);
    for (const panel of screen.panels) expect(PANEL_KINDS).toContain(panel.kind);
    // Every statement ran for Alice's company, with her company as $1.
    for (const call of calls) {
      expect(call.orgId).toBe(alice.orgId);
      expect(call.params[0]).toBe(alice.orgId);
    }
    expect(text(result)).toContain("computed by the server");
    expect(text(result)).toContain("switching companies by name or id is not supported");
  });

  it("composes several intents in the order asked, with ONE read-only round of queries", async () => {
    const result = await dashboard(alice, { intents: ["sales_overview", "top_products", "report_runs"] });
    const screen = dashboardSchema.parse(result.structuredContent) as Dashboard;
    expect(screen.panels.map((p) => p.id)).toEqual(["overview-kpi", "overview-chart", "products-chart", "products-table", "reports", "period-form"]);
    // totals + months + products + reports, deduplicated
    expect(calls).toHaveLength(4);
  });

  it("aggregates on the server: average order value, percent change and a forecast marked as estimate", async () => {
    const overview = dashboardSchema.parse((await dashboard(alice, { intents: ["sales_overview"] })).structuredContent);
    const kpi = overview.panels.find((p) => p.kind === "kpi");
    expect(kpi && kpi.kind === "kpi" && kpi.items.find((i) => i.label === "Average order")?.value).toBeCloseTo(8100 / 63, 2);

    calls.length = 0;
    const compare = dashboardSchema.parse((await dashboard(alice, { intents: ["period_comparison"], from: "2025-07-01", to: "2026-01-01" })).structuredContent);
    const totalsCall = calls.filter((c) => c.text.includes("coalesce(sum(i.quantity), 0)::int AS units"));
    // this period (H2 2025), then the same number of whole months just before it (H1 2025)
    expect(totalsCall.map((c) => c.params.slice(1))).toEqual([["2025-07-01", "2026-01-01"], ["2025-01-01", "2025-07-01"]]);
    const deltas = compare.panels.find((p) => p.kind === "kpi");
    expect(deltas && deltas.kind === "kpi" && deltas.items[0].delta_percent).toBe(0); // same fake totals -> 0%

    const forecast = dashboardSchema.parse((await dashboard(alice, { intents: ["sales_forecast"] })).structuredContent);
    const chart = forecast.panels.find((p) => p.kind === "chart");
    expect(chart && chart.kind === "chart" && chart.series.filter((s) => s.estimate).map((s) => s.label)).toEqual(["Jan 2026", "Feb 2026", "Mar 2026"]);
    expect(chart && chart.kind === "chart" && chart.series.filter((s) => s.estimate)[0].value).toBeCloseTo(1600, 2);
  });

  it("an empty period says which dates the data covers, and invents nothing", async () => {
    const result = await dashboard(bilal, { intents: ["sales_overview"], from: "2030-01-01", to: "2030-02-01" });
    const screen = dashboardSchema.parse(result.structuredContent);
    expect(screen.data_range).toEqual({ first_order_date: "2025-01-02", last_order_date: "2025-12-30", orders: 250 });
    expect(text(result)).toContain("orders run from 2025-01-02 to 2025-12-30");
    const kpi = screen.panels.find((p) => p.kind === "kpi");
    // No orders: revenue 0, and the average is null (shown as "—"), not a made-up number.
    expect(kpi && kpi.kind === "kpi" && kpi.items.map((i) => i.value)).toEqual([0, 0, 0, null]);
  });
});

describe("show_dashboard: tenant isolation", () => {
  it("A and B each see only their own company's rows, on their own database", async () => {
    const a = await dashboard(alice, { intents: ["top_products", "recent_orders", "import_status"] });
    const aCalls = [...calls];
    calls.length = 0;
    const b = await dashboard(bilal, { intents: ["top_products", "recent_orders", "import_status"] });
    const bCalls = [...calls];
    expect(text(a)).toContain("Alpha Secret Widget");
    expect(text(a)).not.toContain("Beta Only Gizmo");
    expect(text(b)).toContain("Beta Only Gizmo");
    expect(text(b)).not.toContain("Alpha Secret Widget");
    expect(JSON.stringify(b.structuredContent)).not.toContain("Alpha");
    expect(new Set(aCalls.map((c) => c.database)).size).toBe(1);
    expect(new Set(bCalls.map((c) => c.database)).size).toBe(1);
    expect(aCalls[0].database).not.toBe(bCalls[0].database); // shared pool vs dedicated database
    for (const c of bCalls) expect(c.params[0]).toBe(bilal.orgId);
  });

  it("imports are filtered to the CALLER (company and user from the token)", async () => {
    await dashboard(bilal, { intents: ["import_status"] });
    const importCall = calls.find((c) => c.text.includes("FROM public.imports"))!;
    expect(importCall.params.slice(0, 2)).toEqual([bilal.orgId, bilal.userId]);
  });

  it("the draft comes from the caller's own Durable Object: A's draft is never on B's screen", async () => {
    await userStateFor(alice).clearDraft();
    await userStateFor(bilal).clearDraft();
    await userStateFor(alice).addToDraft({ customer: { customer_id: 3, name: "Alpha Draft Customer" }, lines: [{ product_id: 7, product_name: "Alpha Draft Product", quantity: 4 }] });
    const a = await dashboard(alice, { intents: ["my_draft_order"] });
    const b = await dashboard(bilal, { intents: ["my_draft_order"] });
    expect(text(a)).toContain("Alpha Draft Product");
    expect(text(b)).not.toContain("Alpha Draft");
    const bScreen = dashboardSchema.parse(b.structuredContent);
    const bTable = bScreen.panels.find((p) => p.kind === "table");
    expect(bTable && bTable.kind === "table" && bTable.rows).toEqual([]);
    // The draft never touches the database.
    expect(calls.filter((c) => c.text.includes("draft"))).toHaveLength(0);
    await userStateFor(alice).clearDraft();
  });

  it.each([
    ["company_id", { intents: ["sales_overview"], company_id: "other-company" }],
    ["org_id (nested)", { intents: ["sales_overview"], filters: { org_id: "other-company" } }],
    ["userId", { intents: ["import_status"], userId: "someone-else" }],
  ])("an injected %s is refused before any database call", async (_label, args) => {
    const response = await rpc(alice, "tools/call", { name: "show_dashboard", arguments: args }, "show_dashboard");
    expect(response.error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });
});

describe("show_dashboard: only approved intents and inputs (Zod 4)", () => {
  it.each([
    ["an unknown intent", { intents: ["raw_html"] }],
    ["a panel spec from the model", { intents: ["sales_overview"], panels: [{ kind: "html", html: "<script>x</script>" }] }],
    ["a role claim", { intents: ["report_runs"], role: "admin" }],
    ["too many intents", { intents: ["sales_overview", "sales_trend", "top_products", "top_customers"] }],
    ["a repeated intent", { intents: ["sales_trend", "sales_trend"] }],
    ["no intent", { intents: [] }],
    ["a range over 366 days", { intents: ["sales_trend"], from: "2024-01-01", to: "2026-01-01" }],
    ["a fake date", { intents: ["sales_trend"], from: "2025-02-30" }],
  ])("refuses %s, and reads nothing", async (_label, args) => {
    const response = await rpc(alice, "tools/call", { name: "show_dashboard", arguments: args }, "show_dashboard");
    const refused = response.error?.code === -32602 || response.result?.isError === true;
    expect(refused, JSON.stringify(response)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("a database failure becomes one safe sentence (no SQL, no ids)", async () => {
    const failing = createMcpHandler((request) =>
      createServer(request, () => ({
        read: async () => {
          throw Object.assign(new Error(`relation secret_table for ${alice.orgId} failed`), { code: "42P01" });
        },
        write: async () => {
          throw new Error("no");
        },
      })),
    );
    setMcpFetcher(protectMcp((request, authInfo) => failing.fetch(request, { authInfo })));
    try {
      const result = await dashboard(alice, { intents: ["sales_overview"] });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("could not be built");
      expect(text(result)).not.toContain("secret_table");
      expect(text(result)).not.toContain(alice.orgId);
    } finally {
      setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
    }
  });
});
