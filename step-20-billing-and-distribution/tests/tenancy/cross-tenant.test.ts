// Cross-tenant suite (book lesson 19.12), over real MCP requests with real
// tokens, in the Workers runtime. Every test acts as one company and tries to
// reach another; it passes only if the attempt FAILS.
//
// Two companies:
//   A "Alpha Traders"   shared tier:    Alice (admin), Amir (member)
//   B "Beta Retail"     dedicated tier: Bilal (admin); its tenant row points at
//                                       HYPERDRIVE_ENTERPRISE (its own database)
//
// The real token check, tenant module and tenant router run. The database is a
// fake that records, per call, WHICH database the router chose (the Hyperdrive
// connection string) and WHICH company the transaction was opened for, and
// keeps company_settings rows per (database, company). Row-level security on the
// real Neon databases is proven separately in
// cross-tenant-db.integration.test.ts (npm run test:db).
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { protectMcp } from "../../src/identity";
import { createServer } from "../../src/server";
import { connectionStringFor } from "../../src/tenant-router";
import type { TenantContext } from "../../src/tenant";
import { fallbackConfirmationToken, rawRpc, readJsonRpc, setMcpFetcher, type JsonRpcResponse, type ToolResult } from "../../test/helpers";
import { BASE, accessTokenFor, decodeJwt, send, signUp, type TestUser } from "../../test/oauth";

type Person = { user: TestUser; token: string; orgId: string };
let alice: Person;
let amir: Person;
let bilal: Person;

// ---------- the recording fake database ----------
type Call = { database: string; orgId: string; text: string; params: unknown[] };
const calls: Call[] = [];
const settingsRows = new Map<string, Record<string, unknown>>(); // `${database}|${orgId}`

function fakeDbFor(ctx: TenantContext): TenantDb {
  // The REAL router decides the database; the fake only records it.
  const database = connectionStringFor(ctx);
  const run: Query = async (text, params = []) => {
    calls.push({ database, orgId: ctx.orgId, text, params });
    // Like RLS: a statement can only ever see the transaction's own company.
    if (params[0] !== undefined && params[0] !== ctx.orgId) throw Object.assign(new Error("policy"), { code: "42501" });
    const key = `${database}|${ctx.orgId}`;
    if (text.includes("INSERT INTO public.company_settings")) {
      settingsRows.set(key, { currency: params[1], fiscal_year_start_month: params[2], sales_threshold: params[3], updated_at: "2026-12-02T00:00:00Z" });
      return [];
    }
    if (text.includes("FROM public.company_settings")) return settingsRows.has(key) ? [settingsRows.get(key)!] : [];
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
async function call(person: Person | string, method: string, params: Record<string, unknown>, name?: string): Promise<Response> {
  return rawRpc(method, params, name, typeof person === "string" ? person : person.token);
}
async function rpcOk(person: Person, method: string, params: Record<string, unknown>, name?: string): Promise<JsonRpcResponse> {
  const response = await call(person, method, params, name);
  expect(response.status).toBe(200);
  return readJsonRpc(response);
}
async function tool(person: Person, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const call = async (callArgs: Record<string, unknown>) => {
    const response = await rpcOk(person, "tools/call", { name, arguments: callArgs }, name);
    if (!response.result) throw new Error(JSON.stringify(response.error));
    return response.result;
  };
  // Step 16: finish the two-call fallback for destructive tools automatically.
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
  // Company B is the dedicated (enterprise) tier.
  await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`)
    .bind(bilal.orgId)
    .run();
  // Amir joins Alice's company A as a member and connects choosing it.
  const amirUser = await signUp("Amir");
  await addToCompany(alice.orgId, amirUser.userId, "member");
  expect((await setActive(amirUser, alice.orgId)).status).toBe(200);
  amir = await connect(amirUser);
});
afterAll(() => setMcpFetcher(undefined));
beforeEach(() => {
  calls.length = 0;
});

describe("setup", () => {
  it("A and B are different companies on different tiers; Amir works in A", async () => {
    expect(alice.orgId).not.toBe(bilal.orgId);
    expect(amir.orgId).toBe(alice.orgId);
    await tool(alice, "list_orders", { limit: 1 });
    await tool(bilal, "list_orders", { limit: 1 });
    const [a, b] = [calls.find((c) => c.orgId === alice.orgId)!, calls.find((c) => c.orgId === bilal.orgId)!];
    expect(a.database).toBe(env.HYPERDRIVE.connectionString);
    expect(b.database).toBe(env.HYPERDRIVE_ENTERPRISE.connectionString);
  });
});

describe("every tool runs as the caller's company, on the caller's database", () => {
  const readTools: [string, Record<string, unknown>][] = [
    ["list_orders", { limit: 5 }],
    ["get_sales_summary", { group_by: "customer" }],
    ["answer_business_question", { question: "best_customers" }],
    ["compare_designs", { question: "top_products" }],
    ["describe_schema", {}],
    ["get_company_settings", {}],
  ];
  for (const [name, args] of readTools) {
    it(`${name}: company A only touches A, on the shared database`, async () => {
      await tool(alice, name, args);
      for (const c of calls) {
        expect(c.orgId).toBe(alice.orgId);
        expect(c.database).toBe(env.HYPERDRIVE.connectionString);
        expect(JSON.stringify(c.params)).not.toContain(bilal.orgId);
      }
    });
    it(`${name}: company B only touches B, on its dedicated database`, async () => {
      await tool(bilal, name, args);
      for (const c of calls) {
        expect(c.orgId).toBe(bilal.orgId);
        expect(c.database).toBe(env.HYPERDRIVE_ENTERPRISE.connectionString);
        expect(JSON.stringify(c.params)).not.toContain(alice.orgId);
      }
    });
  }
});

describe("guessed ids and arguments", () => {
  it("a guessed customer/product id is looked up only inside the caller's company (not found)", async () => {
    const result = await tool(alice, "create_order", { customer_id: 999999, items: [{ product_id: 1, quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("No customer with id 999999");
    expect(calls.every((c) => c.orgId === alice.orgId && c.params[0] === alice.orgId)).toBe(true);
  });

  it("naming company B in any argument is refused before any query", async () => {
    for (const args of [
      { limit: 5, org_id: bilal.orgId },
      { limit: 5, orgId: bilal.orgId },
      { limit: 5, company_id: bilal.orgId },
      { limit: 5, tenant_id: bilal.orgId },
    ]) {
      const response = await rpcOk(alice, "tools/call", { name: "list_orders", arguments: args }, "list_orders");
      expect(response.error?.code).toBe(-32602);
    }
    const nested = await rpcOk(alice, "tools/call", { name: "create_order", arguments: { customer_id: 1, items: [{ product_id: 1, quantity: 1, org_id: bilal.orgId }] } }, "create_order");
    expect(nested.error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  it("naming a user id (to act as someone else) is refused too", async () => {
    const response = await rpcOk(alice, "tools/call", { name: "remove_member", arguments: { email: "x@example.test", user_id: bilal.user.userId } }, "remove_member");
    expect(response.error?.code).toBe(-32602);
  });

  it("no tool's input schema has a company or user id field", async () => {
    const response = await rpcOk(alice, "tools/list", {});
    const tools = response.result?.tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(11);
    for (const t of tools) {
      for (const key of Object.keys(t.inputSchema?.properties ?? {})) {
        expect(key.toLowerCase().replace(/[_-]/g, "")).not.toMatch(/^(org|orgid|organizationid|companyid|tenantid|userid|memberid)$/);
      }
    }
  });
});

describe("resource and prompt URIs", () => {
  // Until Step 08 this server had NO resources, and this test checked that
  // resources/list failed. Step 09 adds three resources (Step 14 a fourth, task-status): the static
  // ui:// widget pages. So the test now checks the stronger property that
  // matters: the ONLY resources are those code-only widget pages (the same for
  // every company, no database call), and a guessed URI naming company B is
  // still never served.
  async function refused(method: string, params: Record<string, unknown>, name?: string): Promise<void> {
    const response = await call(alice, method, params, name);
    const body = await response.text();
    expect(body).not.toContain('"contents"');
    expect(body).not.toContain('"messages"');
    if (response.status === 200) expect(JSON.parse(body.replace(/^[\s\S]*?data:\s*/, "")).error).toBeDefined();
  }

  it("a guessed note, order, settings or widget URI naming company B is not served, and there are no prompts", async () => {
    for (const uri of [
      `note://${bilal.orgId}/1`,
      `order://${bilal.orgId}/WEB-1`,
      `stockroom://org/${bilal.orgId}/settings`,
      `ui://stockroom/orders-table.html?org=${bilal.orgId}`,
      `ui://stockroom/${bilal.orgId}/orders-table.html`,
    ]) {
      await refused("resources/read", { uri }, uri);
    }
    await refused("prompts/get", { name: "summarize", arguments: { topic: "orders" } }, "summarize");
    expect(calls).toHaveLength(0);
  });

  it("the only resources are the five ui:// widget pages (Step 19 adds dashboard): identical for A and B, with no company data and no database call", async () => {
    const listA = await rpcOk(alice, "resources/list", {});
    const listB = await rpcOk(bilal, "resources/list", {});
    const uris = (r: JsonRpcResponse) => ((r.result as { resources?: { uri: string }[] })?.resources ?? []).map((x) => x.uri).sort();
    expect(uris(listA)).toEqual(["ui://stockroom/dashboard.html", "ui://stockroom/order-form.html", "ui://stockroom/orders-table.html", "ui://stockroom/plan-status.html", "ui://stockroom/sales-chart.html", "ui://stockroom/task-status.html"]);
    expect(uris(listB)).toEqual(uris(listA));
    for (const uri of uris(listA)) {
      const a = JSON.stringify((await rpcOk(alice, "resources/read", { uri }, uri)).result);
      const b = JSON.stringify((await rpcOk(bilal, "resources/read", { uri }, uri)).result);
      expect(a).toBe(b);
      for (const id of [alice.orgId, bilal.orgId, alice.user.userId, bilal.user.userId]) expect(a).not.toContain(id);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("KV keys (company settings cache)", () => {
  it("each company's settings live under its own key; A's update never touches B", async () => {
    await tool(bilal, "update_company_settings", { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 5000 });
    const saved = await tool(alice, "update_company_settings", { currency: "EUR" });
    expect(saved.isError).toBeFalsy();
    const a = (await tool(alice, "get_company_settings")).structuredContent;
    const b = (await tool(bilal, "get_company_settings")).structuredContent;
    expect(a?.currency).toBe("EUR");
    expect(b?.currency).toBe("USD");
    expect(JSON.parse((await env.SETTINGS_CACHE.get(`org:${alice.orgId}:settings`)) ?? "{}").orgId).toBe(alice.orgId);
    expect(JSON.parse((await env.SETTINGS_CACHE.get(`org:${bilal.orgId}:settings`)) ?? "{}").orgId).toBe(bilal.orgId);
  });

  it("a cache entry planted under A's key with B's data is ignored (stored company must match)", async () => {
    await env.SETTINGS_CACHE.put(
      `org:${alice.orgId}:settings`,
      JSON.stringify({ orgId: bilal.orgId, settings: { currency: "XXX", fiscal_year_start_month: 3, sales_threshold: "1.00", updated_at: null, is_default: false } }),
    );
    const a = await tool(alice, "get_company_settings");
    expect(a.structuredContent?.currency).not.toBe("XXX");
  });

  it("an update clears the company's cache entry", async () => {
    await tool(alice, "get_company_settings"); // fills the cache
    expect(await env.SETTINGS_CACHE.get(`org:${alice.orgId}:settings`)).not.toBeNull();
    await tool(alice, "update_company_settings", { sales_threshold: 250000 });
    expect(await env.SETTINGS_CACHE.get(`org:${alice.orgId}:settings`)).toBeNull();
    expect((await tool(alice, "get_company_settings")).structuredContent?.sales_threshold).toBe("250000.00");
  });
});

describe("switching to a company you don't belong to", () => {
  it("Better Auth refuses to make B active for Alice, so she can never get a B token", async () => {
    const response = await setActive(alice.user, bilal.orgId);
    expect(response.status).not.toBe(200);
  });

  it("a token whose org_id claim is edited to B fails the signature check (401)", async () => {
    const [header, payload, signature] = alice.token.split(".");
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    claims.org_id = bilal.orgId;
    const forged = `${header}.${btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.${signature}`;
    const response = await call(forged, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("list_my_companies shows only Alice's own companies and says to reconnect to switch", async () => {
    const result = await tool(alice, "list_my_companies");
    const companies = (result.structuredContent as { companies: { name: string; current: boolean }[] }).companies;
    expect(companies).toHaveLength(1);
    expect(companies[0].current).toBe(true);
    expect(text(result)).toContain("reconnect");
    expect(JSON.stringify(result)).not.toContain(bilal.orgId);
  });
});

describe("roles: members are refused admin tools (403-style)", () => {
  for (const [name, args] of [
    ["update_company_settings", { currency: "USD" }],
    ["invite_member", { email: "someone@example.test" }],
    ["remove_member", { email: "someone@example.test" }],
    ["list_company_members", {}],
  ] as const) {
    it(`${name} as a member`, async () => {
      const result = await tool(amir, name, args);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("Forbidden (403)");
      expect(calls).toHaveLength(0);
    });
  }

  it("an admin cannot invite or remove people in ANOTHER company: B's admin removing an A member finds no one", async () => {
    const result = await tool(bilal, "remove_member", { email: amir.user.email });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("No member of your company");
    const still = await call(amir, "tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings");
    expect(still.status).toBe(200);
  });

  it("a demoted admin loses admin tools on the next call, with the same token", async () => {
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`).bind(bilal.orgId, bilal.user.userId).run();
    try {
      const result = await tool(bilal, "update_company_settings", { currency: "GBP" });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("Forbidden (403)");
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "organizationId" = ? AND "userId" = ?`).bind(bilal.orgId, bilal.user.userId).run();
    }
  });
});

describe("a company's life: invite and remove", () => {
  it("an admin invites an existing account, then removes them; the removed person's next call is refused", async () => {
    const carol = await signUp("Carol");
    const invited = await tool(alice, "invite_member", { email: carol.email });
    expect(invited.isError).toBeFalsy();
    expect(await setActive(carol, alice.orgId).then((r) => r.status)).toBe(200);
    const carolInA = await connect(carol);
    expect(carolInA.orgId).toBe(alice.orgId);
    expect((await call(carolInA, "tools/call", { name: "list_orders", arguments: {} }, "list_orders")).status).toBe(200);

    const removed = await tool(alice, "remove_member", { email: carol.email });
    expect(removed.isError).toBeFalsy();
    const after = await call(carolInA, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(after.status).toBe(403);
  });

  it("inviting an email with no account is refused with what to do next", async () => {
    const result = await tool(alice, "invite_member", { email: "nobody-here@example.test" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("create an account");
  });

  it("an admin cannot remove themselves", async () => {
    const result = await tool(alice, "remove_member", { email: alice.user.email });
    expect(result.isError).toBe(true);
  });

  it("a removed member (Amir) is refused with 403 before any query, even with a valid token", async () => {
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(alice.orgId, amir.user.userId).run();
    const response = await call(amir, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(response.status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});

describe("routing failures fail closed", () => {
  it("a dedicated company whose binding is not configured gets 503, never the shared database", async () => {
    const dave = await connect(await signUp("Dave"));
    await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?, 'dedicated', 'HYPERDRIVE_NOT_BOUND')`).bind(dave.orgId).run();
    const response = await call(dave, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(response.status).toBe(503);
    expect(calls).toHaveLength(0);
  });
});
