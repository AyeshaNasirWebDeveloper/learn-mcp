// Cross-tenant suite (application level), over real MCP requests with real
// tokens, in the Workers runtime. A cross-tenant leak is a release blocker.
//
// Three companies' people:
//   A "Alpha Traders"  Alice (manager), Amir (staff)  - both members of A
//   B "Beta Stores"    Bilal (manager)
//
// The real token check, the role lookup in D1 and the tool handlers run. The
// database is a fake that behaves like the row-level security policy: a
// statement only sees rows of the company set for its transaction, and it
// records every statement so the tests can prove what each one was given.
// Forced row-level security in Neon is proven separately by
// tests/tenancy/rls.integration.test.ts (npm run test:db), which is NOT RUN yet.
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { protectMcp } from "../../src/identity";
import * as R from "../../src/inventory/repo";
import { createServer } from "../../src/server";
import type { TenantContext } from "../../src/tenant";
import { fallbackConfirmationToken, rawRpc, readJsonRpc, setMcpFetcher, type JsonRpcResponse, type ToolResult } from "../../test/helpers";
import { BASE, accessTokenFor, decodeJwt, send, signUp, type TestUser } from "../../test/oauth";

type Person = { user: TestUser; token: string; orgId: string };
let alice: Person;
let amir: Person;
let bilal: Person;

// ---------- the company data the fake database holds ----------
type Company = {
  playbook: Record<string, unknown>;
  products: Record<string, unknown>[];
  pos: { header: Record<string, unknown>; lines: Record<string, unknown>[] }[];
};
const COMPANIES: Record<string, Company> = {};

const product = (id: number, sku: string, name: string, supplierId: number, onHand: number) => ({
  product_id: id, sku, name, supplier_id: supplierId, supplier_name: "Supplier", reorder_level: 10, reorder_quantity: 20,
  unit_cost_minor: 250, on_hand: onHand, inbound: 0,
});

// ---------- the recording fake database (row-level security behaviour) ----------
type Call = { orgId: string; text: string; params: unknown[] };
const calls: Call[] = [];

function fakeDbFor(ctx: TenantContext): TenantDb {
  const company = COMPANIES[ctx.orgId];
  const run: Query = async (text, params = []) => {
    calls.push({ orgId: ctx.orgId, text, params });
    // Like the RLS policy: a statement's company must be the transaction's company.
    if (params[0] !== undefined && params[0] !== ctx.orgId) throw Object.assign(new Error("policy"), { code: "42501" });
    if (!company) return [];
    if (text === R.PLAYBOOK_SQL) return [company.playbook];
    if (text === R.PRODUCT_PAGE_SQL) return company.products.map((p) => ({ ...p }));
    if (text === R.PRODUCT_SKU_SQL) return company.products.filter((p) => p.product_id === params[1]).map((p) => ({ sku: p.sku }));
    if (text === R.ONE_PRODUCT_SQL) return company.products.filter((p) => p.product_id === params[1]);
    if (text === R.RECENT_MOVEMENTS_FOR_PRODUCT_SQL) return [];
    if (text === R.PO_HEADER_SQL) return company.pos.filter((po) => po.header.po_id === params[1]).map((po) => po.header);
    if (text === R.PO_LINES_SQL) return company.pos.filter((po) => po.header.po_id === params[1]).flatMap((po) => po.lines);
    if (text === R.KPI_SQL) return [{ total_products: company.products.length, out_count: 0, low_count: 0, no_cost_count: 0, inventory_value_minor: null }];
    if (text === R.OPEN_PO_COUNT_SQL) return [{ open_count: company.pos.length }];
    if (text === R.RECENT_MOVEMENTS_SQL) return [];
    if (text === R.REVIEW_CANDIDATES_SQL) return company.products.map((p) => ({ ...p }));
    if (text.includes("FROM public.suppliers AS s") && text.includes("ORDER BY s.supplier_id")) return [];
    // The product-ownership check of createDraftOrder: only this company's products are returned.
    if (text.startsWith("SELECT product_id, supplier_id FROM public.products WHERE org_id")) {
      const wanted = new Set<number>((params[1] as number[]) ?? []);
      return company.products.filter((p) => wanted.has(Number(p.product_id))).map((p) => ({ product_id: p.product_id, supplier_id: p.supplier_id }));
    }
    // The draft insert returns its new id; the draft is then held in this company's fake orders.
    if (text.startsWith("INSERT INTO public.purchase_orders")) {
      const poId = 900 + company.pos.length;
      company.pos.push({ header: { po_id: poId, po_number: "PO-" + poId, supplier_id: params[2], supplier_name: "Alpha supplier", status: "draft", notes: String(params[2] ?? "") }, lines: [] });
      return [{ po_id: poId }];
    }
    // The supplier-ownership check of createDraftOrder: a supplier exists only if this company has a product of it.
    if (text.startsWith("SELECT supplier_id FROM public.suppliers WHERE org_id")) return company.products.some((p) => p.supplier_id === params[1]) ? [{ supplier_id: params[1] }] : [];
    if (text.includes("SELECT p.product_id, p.sku, p.name, p.supplier_id, s.name") || text.includes("FROM public.products AS p WHERE p.org_id = $1 ORDER BY")) {
      return company.products.map((p) => ({ product_id: p.product_id, sku: p.sku, name: p.name, supplier_id: p.supplier_id }));
    }
    // Writes: the purchase-order head, its lines, and the status update. The fake returns
    // what a committed row would show; the tests check the statements, not the storage.
    if (text.includes("FOR UPDATE") && text.includes("purchase_orders")) {
      return company.pos.filter((po) => po.header.po_id === params[1]).map((po) => ({ po_id: po.header.po_id, po_number: po.header.po_number, status: po.header.status }));
    }
    if (text.includes("SELECT i.item_id, i.product_id")) return company.pos.filter((po) => po.header.po_id === params[1]).flatMap((po) => po.lines.map((l, index) => ({ item_id: index + 1, product_id: l.product_id, quantity: l.quantity, received_quantity: l.received_quantity, unit_cost_minor: l.unit_cost_minor })));
    return [];
  };
  return {
    read: async (queries: ReadQuery[]) => Promise.all(queries.map((q) => run(q.text, q.params))),
    write: async (fn) => fn(run),
  };
}

const handler = createMcpHandler((request) => createServer(request, fakeDbFor));

// ---------- helpers ----------
async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  return { user, token, orgId: String(decodeJwt(token).payload.org_id) };
}
async function rpcOk(person: Person | string, method: string, params: Record<string, unknown>, name?: string): Promise<JsonRpcResponse> {
  const response = await rawRpc(method, params, name, typeof person === "string" ? person : person.token);
  expect(response.status).toBe(200);
  return readJsonRpc(response);
}
async function tool(person: Person, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const call = async (callArgs: Record<string, unknown>) => {
    const response = await rpcOk(person, "tools/call", { name, arguments: callArgs }, name);
    if (!response.result) throw new Error(JSON.stringify(response.error));
    return response.result;
  };
  // Destructive or consequential tools ask first; finish the two-call fallback here.
  const first = await call(args);
  const token = fallbackConfirmationToken(first);
  return token ? call({ ...args, confirmation_token: token }) : first;
}
const text = (result: ToolResult) => result.content?.[0]?.text ?? "";

async function addToCompany(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}
async function setActive(user: TestUser, organizationId: string): Promise<Response> {
  return send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: user.cookie },
    body: JSON.stringify({ organizationId }),
  });
}

beforeAll(async () => {
  setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
  alice = await connect(await signUp("Alice"));
  bilal = await connect(await signUp("Bilal"));
  const amirUser = await signUp("Amir");
  await addToCompany(alice.orgId, amirUser.userId, "member");
  expect((await setActive(amirUser, alice.orgId)).status).toBe(200);
  amir = await connect(amirUser);

  COMPANIES[alice.orgId] = {
    playbook: { low_stock_percent: 100, staff_submit_limit_minor: 5000, reorder_notes: "ALPHA-NOTE: slow in winter", updated_by: "x" },
    products: [product(1, "ALPHA-SKU", "Alpha milk powder", 10, 3)],
    pos: [{
      header: { po_id: 101, po_number: "PO-1001", supplier_id: 10, supplier_name: "Alpha supplier", status: "submitted", notes: "ALPHA-PO-NOTE" },
      lines: [{ product_id: 1, sku: "ALPHA-SKU", name: "Alpha milk powder", quantity: 10, received_quantity: 0, unit_cost_minor: 250, line_total_minor: 2500 }],
    }],
  };
  COMPANIES[bilal.orgId] = {
    playbook: { low_stock_percent: 150, staff_submit_limit_minor: 0, reorder_notes: "BETA-NOTE: keep two weeks of cover", updated_by: "y" },
    products: [product(2, "BETA-SKU", "Beta rice", 20, 0)],
    pos: [{
      header: { po_id: 202, po_number: "PO-2002", supplier_id: 20, supplier_name: "Beta supplier", status: "draft", notes: "BETA-PO-NOTE" },
      lines: [{ product_id: 2, sku: "BETA-SKU", name: "Beta rice", quantity: 5, received_quantity: 0, unit_cost_minor: 100, line_total_minor: 500 }],
    }],
  };
});
afterAll(() => setMcpFetcher(undefined));
beforeEach(() => {
  calls.length = 0;
});

describe("setup", () => {
  it("A and B are different companies; Amir works in Alice's company", () => {
    expect(alice.orgId).not.toBe(bilal.orgId);
    expect(amir.orgId).toBe(alice.orgId);
  });
});

describe("every tool runs as the caller's company, and the database only sees that company", () => {
  const readTools: [string, Record<string, unknown>][] = [
    ["list_products", { limit: 5 }],
    ["review_low_stock", {}],
    ["run_weekly_reorder_review", {}],
    ["show_kpi_dashboard", {}],
    ["list_purchase_orders", {}],
    ["open_reorder_form", {}],
  ];
  for (const [name, args] of readTools) {
    it(`${name}: company A only touches A's statements`, async () => {
      await tool(alice, name, args);
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) expect(c.orgId).toBe(alice.orgId);
      expect(JSON.stringify(calls.map((c) => c.params))).not.toContain(bilal.orgId);
    });
  }

  it("list_products shows only the caller's own products", async () => {
    const result = await tool(alice, "list_products", { limit: 50 });
    expect(text(result)).toContain("ALPHA-SKU");
    expect(text(result)).not.toContain("BETA-SKU");
  });

  it("list_products for company B shows only B's products", async () => {
    const result = await tool(bilal, "list_products", { limit: 50 });
    expect(text(result)).toContain("BETA-SKU");
    expect(text(result)).not.toContain("ALPHA-SKU");
  });
});

describe("a foreign id is reported as not found, never as existing", () => {
  it("get_product with company B's product id, asked by company A, is not found", async () => {
    const result = await tool(alice, "get_product", { product_id: 2 });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("No product with that id in your company");
    expect(text(result)).not.toContain("BETA");
  });

  it("get_purchase_order with company B's order id is not found for company A", async () => {
    const result = await tool(alice, "get_purchase_order", { po_id: 202 });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("No purchase order with that id in your company");
  });

  it("reorder_stock on a foreign product is not found, and nothing is written", async () => {
    const result = await tool(alice, "reorder_stock", { product_id: 2 });
    expect(result.isError).toBe(true);
    expect(calls.some((c) => c.text.includes("INSERT INTO public.purchase_orders"))).toBe(false);
  });

  it("update_purchase_order_status on a foreign order is not found, and nothing changes", async () => {
    const result = await tool(alice, "update_purchase_order_status", { po_id: 202, to_status: "submitted" });
    expect(result.isError).toBe(true);
    expect(calls.some((c) => c.text.includes("UPDATE public.purchase_orders"))).toBe(false);
  });
});

describe("tenant identity cannot come from tool arguments", () => {
  it("naming company B in any argument is refused before any statement runs", async () => {
    for (const args of [
      { limit: 5, org_id: bilal.orgId },
      { limit: 5, orgId: bilal.orgId },
      { limit: 5, company_id: bilal.orgId },
      { limit: 5, tenant: bilal.orgId },
    ]) {
      calls.length = 0;
      const response = await rawRpc("tools/call", { name: "list_products", arguments: args }, "list_products", alice.token);
      const body = await readJsonRpc(response);
      expect(body.error?.code, JSON.stringify(args)).toBe(-32602);
      expect(calls, JSON.stringify(args)).toHaveLength(0);
    }
  });

  it("a role or user id in arguments is refused, so Staff cannot claim Manager", async () => {
    for (const args of [{ role: "admin" }, { user_id: "x" }, { userId: alice.user.userId }]) {
      calls.length = 0;
      const body = await readJsonRpc(await rawRpc("tools/call", { name: "update_inventory_playbook", arguments: { low_stock_percent: 100, ...args } }, "update_inventory_playbook", amir.token));
      expect(body.error?.code, JSON.stringify(args)).toBe(-32602);
      expect(calls).toHaveLength(0);
    }
  });
});

describe("roles: staff cannot do manager actions", () => {
  it("staff cannot record a count adjustment (manager only)", async () => {
    const result = await tool(amir, "record_stock_movement", { product_id: 1, reason: "count_adjustment", quantity_change: 2, note: "count" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect(calls.some((c) => c.text.includes("INSERT INTO public.stock_movements"))).toBe(false);
  });

  it("staff cannot receive or cancel an order", async () => {
    for (const to of ["received", "cancelled"] as const) {
      calls.length = 0;
      const result = await tool(amir, "update_purchase_order_status", { po_id: 101, to_status: to });
      expect(result.isError, to).toBe(true);
      expect(text(result), to).toContain("Forbidden (403)");
      expect(calls.some((c) => c.text.includes("UPDATE public.purchase_orders")), to).toBe(false);
    }
  });

  it("staff cannot change the playbook", async () => {
    const result = await tool(amir, "update_inventory_playbook", { low_stock_percent: 50 });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
  });

  it("staff may create a draft, but its supplier and products must be the company's own", async () => {
    const result = await tool(amir, "reorder_stock", { product_id: 1, quantity: 4 });
    expect(result.isError).not.toBe(true);
    expect(calls.some((c) => c.text.includes("INSERT INTO public.purchase_orders"))).toBe(true);
  });

  it("a manager can change the playbook", async () => {
    const result = await tool(alice, "update_inventory_playbook", { low_stock_percent: 120 });
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain("Saved.");
  });
});

describe("the cancel confirmation", () => {
  it("cancelling a purchase order needs a confirmation the first time (form or fallback)", async () => {
    const first = await rawRpc("tools/call", { name: "update_purchase_order_status", arguments: { po_id: 101, to_status: "cancelled" } }, "update_purchase_order_status", alice.token);
    const body = await readJsonRpc(first);
    const isInputRequired = body.result?.resultType === "input_required";
    const fallback = fallbackConfirmationToken(body.result ?? {});
    expect(isInputRequired || fallback !== undefined).toBe(true);
    // Nothing was written before the confirmation.
    expect(calls.some((c) => c.text.includes("UPDATE public.purchase_orders"))).toBe(false);
  });

  it("with the confirmation token, the cancel goes through and is written for the caller's company only", async () => {
    await tool(alice, "update_purchase_order_status", { po_id: 101, to_status: "cancelled" });
    const updates = calls.filter((c) => c.text.includes("UPDATE public.purchase_orders"));
    expect(updates.length).toBeGreaterThan(0);
    for (const c of updates) expect(c.orgId).toBe(alice.orgId);
  });
});

describe("resources and skills are company-scoped", () => {
  it("the catalogue resource for company A lists A's products only", async () => {
    const body = await rpcOk(alice, "resources/read", { uri: "stockroom://catalog" }, "stockroom://catalog");
    const contents = JSON.stringify(body.result);
    expect(contents).toContain("ALPHA-SKU");
    expect(contents).not.toContain("BETA-SKU");
  });

  it("the playbook skill for each company carries only that company's notes", async () => {
    const aliceSkill = await rpcOk(alice, "resources/read", { uri: "skill://company-reorder-playbook/SKILL.md" }, "skill://company-reorder-playbook/SKILL.md");
    const bilalSkill = await rpcOk(bilal, "resources/read", { uri: "skill://company-reorder-playbook/SKILL.md" }, "skill://company-reorder-playbook/SKILL.md");
    expect(JSON.stringify(aliceSkill)).toContain("ALPHA-NOTE");
    expect(JSON.stringify(aliceSkill)).not.toContain("BETA-NOTE");
    expect(JSON.stringify(bilalSkill)).toContain("BETA-NOTE");
    expect(JSON.stringify(bilalSkill)).not.toContain("ALPHA-NOTE");
  });

  it("the skills list for company A has no trace of company B", async () => {
    const body = await rpcOk(alice, "skills/list", {});
    expect(JSON.stringify(body.result)).not.toContain("BETA");
  });
});

describe("the company's own text is data, and is never returned to another company", () => {
  it("purchase-order notes of company B are not visible to company A", async () => {
    const result = await tool(alice, "list_purchase_orders", {});
    expect(text(result)).not.toContain("BETA-PO-NOTE");
  });
});

describe("cache scope", () => {
  it("company-specific resources are marked private", async () => {
    const list = await rpcOk(alice, "resources/list", {});
    const catalogue = JSON.stringify(list.result);
    expect(catalogue).toContain("stockroom://catalog");
    const read = await rpcOk(alice, "resources/read", { uri: "stockroom://catalog" }, "stockroom://catalog");
    expect(JSON.stringify(read.result)).toMatch(/"cacheScope":"private"/);
  });
});

afterAll(() => {
  // Leave the fake companies as they were (the file-level data is per test run).
  for (const key of Object.keys(COMPANIES)) delete COMPANIES[key];
});

describe("tool list: annotations and screens", () => {
  it("every tool declares whether it is read-only, and the four screens point at their ui:// resource", async () => {
    const body = await rpcOk(alice, "tools/list", {});
    const tools = (body.result as { tools: { name: string; annotations?: { readOnlyHint?: boolean }; _meta?: { ui?: { resourceUri?: string } } }[] }).tools;
    expect(tools.length).toBeGreaterThanOrEqual(16);
    for (const t of tools) expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
    const screens = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(Object.keys(screens).sort()).toEqual([
      "create_purchase_order", "get_purchase_order", "list_products", "open_reorder_form",
      "reorder_stock", "review_low_stock", "show_kpi_dashboard", "update_purchase_order_status",
    ]);
    expect(Object.values(screens).every((uri) => String(uri).startsWith("ui://stockroom-inventory/"))).toBe(true);
    expect(new Set(Object.values(screens))).toEqual(new Set([
      "ui://stockroom-inventory/stock-table-v2.html", "ui://stockroom-inventory/reorder-form.html",
      "ui://stockroom-inventory/purchase-order-card.html", "ui://stockroom-inventory/kpi-dashboard.html",
    ]));
  });
});
