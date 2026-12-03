// Tenant and user isolation, proven through real MCP requests with real tokens.
//
// Setup (once for this file):
//   Ayesha  : signs up -> her own company "A", role admin
//   Bilal   : signs up -> his own company "B", role admin (another tenant)
//   Chanda  : signs up, is then ADDED to company A as a member, and connects
//             choosing company A (same tenant as Ayesha, different user)
//
// Step 05: the Step 04 KV notes tests were removed with the notes tools. Sales
// data belongs to a COMPANY (not to one user), so the sales-tool tests below
// prove that every query is scoped to the caller's own company from the token:
// another company never gets Ayesha's company, a member of her company gets her
// company, and an org_id argument is ignored. They use the real token check
// with a fake database runner that records each query (no Neon needed); the
// real-database side (an unknown company gets zero rows) is in
// test/sales-db.integration.test.ts.
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ReadQuery } from "../src/db";
import { protectMcp } from "../src/identity";
import { createServer } from "../src/server";
import { listCompanyMembersOutputSchema } from "../src/schemas";
import { rawRpc, readJsonRpc, setMcpFetcher, type JsonRpcResponse, type ToolResult } from "./helpers";
import { BASE, accessTokenFor, decodeJwt, send, signUp, type TestUser } from "./oauth";

type Person = { user: TestUser; token: string; orgId: string };
let ayesha: Person;
let bilal: Person;
let chanda: Person;

async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  return { user, token, orgId: String(decodeJwt(token).payload.org_id) };
}

async function call(person: Person, method: string, params: Record<string, unknown>, name?: string): Promise<JsonRpcResponse> {
  const response = await rawRpc(method, params, name, person.token);
  expect(response.status).toBe(200);
  return readJsonRpc(response);
}

async function tool(person: Person, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await call(person, "tools/call", { name, arguments: args }, name);
  if (!response.result) throw new Error(JSON.stringify(response.error));
  return response.result;
}

const text = (result: ToolResult) => result.content?.[0]?.text ?? "";

beforeAll(async () => {
  ayesha = await connect(await signUp("Ayesha"));
  bilal = await connect(await signUp("Bilal"));

  // Chanda joins Ayesha's company as a member (what an accepted invitation does),
  // then picks that company as her active one before connecting.
  const chandaUser = await signUp("Chanda");
  await env.AUTH_DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
  )
    .bind(crypto.randomUUID(), ayesha.orgId, chandaUser.userId, new Date().toISOString())
    .run();
  const setActive = await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: chandaUser.cookie },
    body: JSON.stringify({ organizationId: ayesha.orgId }),
  });
  expect(setActive.status).toBe(200);
  chanda = await connect(chandaUser);
});

describe("setup sanity", () => {
  it("puts Ayesha and Bilal in different companies and Chanda in Ayesha's", () => {
    expect(ayesha.orgId).not.toBe(bilal.orgId);
    expect(chanda.orgId).toBe(ayesha.orgId);
    expect(chanda.user.userId).not.toBe(ayesha.user.userId);
  });
});

describe("sales tools: every query uses the caller's own company", () => {
  const calls: ReadQuery[][] = [];
  const fakeRun = async (queries: ReadQuery[]) => {
    calls.push(queries);
    return queries.map(() => []);
  };
  const fakeHandler = createMcpHandler((ctx) => createServer(ctx, () => ({ read: fakeRun, write: async () => { throw new Error("no writes in this test"); } })));
  beforeAll(() => setMcpFetcher(protectMcp((request, authInfo) => fakeHandler.fetch(request, { authInfo }))));
  afterAll(() => setMcpFetcher(undefined));
  beforeEach(() => {
    calls.length = 0;
  });

  const companiesUsed = () => [...new Set(calls.flat().map((query) => query.params[0]))];

  it("another company's user (Bilal) only ever queries his own company", async () => {
    await tool(bilal, "answer_business_question", { question: "best_customers" });
    await tool(bilal, "compare_designs", { question: "best_customers" });
    expect(companiesUsed()).toEqual([bilal.orgId]);
    expect(JSON.stringify(calls)).not.toContain(ayesha.orgId);
  });

  it("a company id passed as an argument is refused before any query (Step 07)", async () => {
    const a = await call(bilal, "tools/call", { name: "answer_business_question", arguments: { question: "top_products", org_id: ayesha.orgId } }, "answer_business_question");
    const b = await call(bilal, "tools/call", { name: "compare_designs", arguments: { question: "largest_orders", orgId: ayesha.orgId } }, "compare_designs");
    expect(a.error?.code).toBe(-32602);
    expect(b.error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  it("a member of Ayesha's company (Chanda) queries Ayesha's company: sales data is company-wide", async () => {
    await tool(chanda, "answer_business_question", { question: "monthly_revenue" });
    expect(companiesUsed()).toEqual([ayesha.orgId]);
  });
});

describe("roles", () => {
  it("an admin sees exactly the members of her own company", async () => {
    const result = await tool(ayesha, "list_company_members", {});
    expect(result.isError).toBeFalsy();
    const { members } = listCompanyMembersOutputSchema.parse(result.structuredContent);
    expect(members.map((member) => [member.userId, member.role]).sort()).toEqual(
      [
        [ayesha.user.userId, "admin"],
        [chanda.user.userId, "member"],
      ].sort(),
    );
    expect(members.some((member) => member.userId === bilal.user.userId)).toBe(false);
  });

  it("a member gets a 403-style error from the admin-only tool", async () => {
    const result = await tool(chanda, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect(result.structuredContent).toBeUndefined();
  });

  it("a demotion takes effect on the next call, with the same token", async () => {
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`)
      .bind(bilal.orgId, bilal.user.userId)
      .run();
    try {
      const result = await tool(bilal, "list_company_members", {});
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("Forbidden (403)");
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "organizationId" = ? AND "userId" = ?`)
        .bind(bilal.orgId, bilal.user.userId)
        .run();
    }
  });

  it("a removed member is refused with 403 on the next call, even with a valid token", async () => {
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`)
      .bind(chanda.orgId, chanda.user.userId)
      .run();
    const response = await rawRpc("tools/call", { name: "list_company_members", arguments: {} }, "list_company_members", chanda.token);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });

  it("a removed member cannot reach the sales tools either (403 before any query)", async () => {
    const response = await rawRpc(
      "tools/call",
      { name: "answer_business_question", arguments: { question: "monthly_revenue" } },
      "answer_business_question",
      chanda.token,
    );
    expect(response.status).toBe(403);
  });
});
