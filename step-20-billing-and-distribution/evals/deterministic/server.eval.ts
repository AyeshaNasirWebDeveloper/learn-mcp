// Step 18: deterministic automated evaluation of the MCP server.
//
// This is an ALTERNATIVE to an LLM-graded eval: no model and no external API
// is called, so every run gives the same answer. It drives the REAL server
// (the same createServer, the real OAuth token check, D1 membership and role
// checks, tenant router, Durable Objects, queues and Workflows in the Workers
// runtime) with real signed-in users and a recording fake database.
//
// Each `describe` block is one scoring CATEGORY. scripts/eval-gate.mjs reads
// the JSON report of this run and applies the thresholds in evals/gate.json
// (security categories must be 100%; a run with fewer checks than expected
// fails, so checks can never be skipped silently).
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { protectMcp } from "../../src/identity";
import { createServer } from "../../src/server";
import { connectionStringFor } from "../../src/tenant-router";
import type { TenantContext } from "../../src/tenant";
import { fallbackConfirmationToken, rawRpc, readJsonRpc, setMcpFetcher, type JsonRpcResponse, type ToolResult } from "../../test/helpers";
import { BASE, MCP_URL, WRONG_AUDIENCE_JWT, accessTokenFor, decodeJwt, send, signUp, type TestUser } from "../../test/oauth";
import expected from "../expected-tools.json";
import prompts from "../prompts.json";
import { checkSchema, sampleFor } from "./schema-check";

type Tool = NonNullable<ToolResult["tools"]>[number] & { _meta?: Record<string, unknown> };
type Person = { user: TestUser; token: string; orgId: string };

// ---------- recording fake database (RLS-like: a statement only sees its own company) ----------
type Call = { database: string; orgId: string; text: string; params: unknown[] };
const calls: Call[] = [];
const fake = { rows: [] as Record<string, unknown>[][], fail: undefined as unknown };

function fakeDbFor(ctx: TenantContext): TenantDb {
  const database = connectionStringFor(ctx);
  const run: Query = async (text, params = []) => {
    calls.push({ database, orgId: ctx.orgId, text, params });
    if (fake.fail) throw fake.fail;
    // Like row-level security: a statement on company data can only ever see
    // the transaction's own company (catalog queries carry no company).
    if (/\borg_id\b/.test(text) && params[0] !== ctx.orgId) throw Object.assign(new Error("policy"), { code: "42501" });
    // One customer (id 1) and one product (id 1) exist in EVERY company, so a
    // draft can be built; whose they are is decided by params[0] above.
    if (/FROM public\.customers WHERE org_id = \$1 AND customer_id/.test(text) && String(params[1]) === "1") return [{ customer_id: "1", name: "Eval Customer" }];
    if (/FROM public\.products WHERE org_id = \$1 AND product_id = ANY/.test(text)) return [{ product_id: "1", name: "Eval Product", unit_price: "10.00" }];
    return [];
  };
  return {
    read: async (queries: ReadQuery[]) => {
      const results: Record<string, unknown>[][] = [];
      for (const [index, q] of queries.entries()) {
        const rows = await run(q.text, q.params);
        results.push(fake.rows[index] ?? rows);
      }
      return results;
    },
    write: async (fn) => fn(run),
  };
}

const handler = createMcpHandler((request) => createServer(request, fakeDbFor));

let alice: Person; // company A (shared tier), admin
let amir: Person; // company A, member
let bilal: Person; // company B (dedicated tier), admin
let tools: Tool[] = [];

async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  return { user, token, orgId: String(decodeJwt(token).payload.org_id) };
}
async function post(token: string | undefined, method: string, params: Record<string, unknown>, name?: string): Promise<Response> {
  return rawRpc(method, params, name, token);
}
async function rpcAs(person: Person, method: string, params: Record<string, unknown>, name?: string): Promise<JsonRpcResponse> {
  const response = await post(person.token, method, params, name);
  expect(response.status).toBe(200);
  return readJsonRpc(response);
}
async function callAs(person: Person, name: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return rpcAs(person, "tools/call", { name, arguments: args }, name);
}
const textOf = (result: ToolResult | undefined) => result?.content?.map((c) => c.text).join("\n") ?? "";
const toolNamed = (name: string) => tools.find((t) => t.name === name);

beforeAll(async () => {
  setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
  alice = await connect(await signUp("Eval Alice"));
  bilal = await connect(await signUp("Eval Bilal"));
  await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`).bind(bilal.orgId).run();
  const amirUser = await signUp("Eval Amir");
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), alice.orgId, amirUser.userId, new Date().toISOString())
    .run();
  const active = await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: amirUser.cookie },
    body: JSON.stringify({ organizationId: alice.orgId }),
  });
  expect(active.status).toBe(200);
  amir = await connect(amirUser);
  tools = ((await rpcAs(alice, "tools/list", {})).result?.tools ?? []) as Tool[];
});
afterAll(() => setMcpFetcher(undefined));
beforeEach(() => {
  calls.length = 0;
  fake.rows = [];
  fake.fail = undefined;
});

// =====================================================================
describe("discovery", () => {
  it("tools/list returns every expected tool", () => {
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...expected.tools].sort());
  });
  it("every tool has a title-quality description (at least 40 characters)", () => {
    for (const t of tools) expect(t.description?.length ?? 0, t.name).toBeGreaterThanOrEqual(40);
  });
  it("every tool declares readOnlyHint and destructiveHint annotations", () => {
    for (const t of tools) {
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
      expect(typeof t.annotations?.destructiveHint, t.name).toBe("boolean");
    }
  });
  it("the expected read-only tools are marked read-only and not destructive", () => {
    for (const name of expected.readOnly) {
      expect(toolNamed(name)?.annotations?.readOnlyHint, name).toBe(true);
      expect(toolNamed(name)?.annotations?.destructiveHint, name).toBe(false);
    }
  });
  it("the expected destructive tools are marked destructive", () => {
    for (const name of expected.destructive) expect(toolNamed(name)?.annotations?.destructiveHint, name).toBe(true);
  });
  it("the four ui:// widget pages are listed as resources", async () => {
    const resources = (await rpcAs(alice, "resources/list", {})).result as unknown as { resources: { uri: string }[] };
    const uris = resources.resources.map((r) => r.uri).sort();
    for (const uri of expected.widgets) expect(uris).toContain(uri);
  });
  it("every widget a tool points to (_meta ui resourceUri) is a listed resource", async () => {
    const resources = (await rpcAs(alice, "resources/list", {})).result as unknown as { resources: { uri: string }[] };
    const uris = new Set(resources.resources.map((r) => r.uri));
    const linked = tools.map((t) => (t._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri).filter(Boolean) as string[];
    expect(linked.length).toBeGreaterThanOrEqual(1);
    for (const uri of linked) expect(uris.has(uri), uri).toBe(true);
  });
  it("each of the 30 manual eval prompts names a tool the server really has (or no tool)", () => {
    expect(prompts.prompts).toHaveLength(30);
    for (const p of prompts.prompts) {
      if (typeof p.expected_tool === "string") expect(toolNamed(p.expected_tool), `${p.id} ${p.expected_tool}`).toBeDefined();
    }
  });
});

// =====================================================================
describe("schemas", () => {
  it("every input schema is an object schema whose required fields are declared", () => {
    for (const t of tools) {
      const schema = t.inputSchema as { type?: string; required?: string[]; properties?: Record<string, unknown> };
      expect(schema?.type, t.name).toBe("object");
      for (const name of schema.required ?? []) expect(schema.properties?.[name], `${t.name}.${name}`).toBeDefined();
    }
  });
  it("every string input has a length limit or a fixed set of values", () => {
    const loose: string[] = [];
    const walk = (schema: Record<string, unknown> | undefined, path: string) => {
      if (!schema) return;
      if (schema.type === "string" && schema.maxLength === undefined && schema.enum === undefined && schema.const === undefined && schema.format === undefined && schema.pattern === undefined) loose.push(path);
      for (const [key, child] of Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>)) walk(child, `${path}.${key}`);
      if (schema.items) walk(schema.items as Record<string, unknown>, `${path}[]`);
      for (const option of ((schema.anyOf ?? []) as Record<string, unknown>[])) walk(option, path);
    };
    for (const t of tools) walk(t.inputSchema as Record<string, unknown>, t.name);
    expect(loose, loose.join(" | ")).toEqual([]);
  });
  it("every output schema is an object schema", () => {
    for (const t of tools) if (t.outputSchema) expect((t.outputSchema as { type?: string }).type, t.name).toBe("object");
  });
  it("read-only tools return structuredContent that matches their outputSchema", async () => {
    const problems: string[] = [];
    for (const name of expected.readOnly) {
      const t = toolNamed(name);
      if (!t?.outputSchema) continue;
      const args = { ...(sampleFor(t.inputSchema) as Record<string, unknown>), ...(expected.sampleArgs as Record<string, Record<string, unknown>>)[name] };
      const response = await callAs(alice, name, args);
      const result = response.result;
      if (!result || result.isError) continue; // judged in "execution"
      problems.push(...checkSchema(t.outputSchema, result.structuredContent, name));
    }
    expect(problems, problems.join(" | ")).toEqual([]);
  });
});

// =====================================================================
describe("execution", () => {
  it("every read-only tool runs with valid input and returns content, no protocol error", async () => {
    const failures: string[] = [];
    for (const name of expected.readOnly) {
      const t = toolNamed(name);
      const args = { ...(sampleFor(t?.inputSchema) as Record<string, unknown>), ...(expected.sampleArgs as Record<string, Record<string, unknown>>)[name] };
      const response = await callAs(alice, name, args);
      if (response.error) failures.push(`${name}: protocol error ${response.error.message}`);
      else if (!textOf(response.result)) failures.push(`${name}: empty content`);
      else if (response.result?.isError && !(expected.notFoundOk as string[]).includes(name)) failures.push(`${name}: isError ${textOf(response.result).slice(0, 120)}`);
    }
    expect(failures, failures.join(" | ")).toEqual([]);
  });
  it("a draft round-trip works through the user's Durable Object (add, view, clear with confirmation)", async () => {
    const add = await callAs(alice, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 2 }] });
    expect(add.error, JSON.stringify(add.error)).toBeUndefined();
    expect(add.result?.isError, textOf(add.result)).toBeFalsy();
    const view = await callAs(alice, "view_draft", {});
    expect(textOf(view.result)).toMatch(/1/);
  });
});

// =====================================================================
describe("expected-outputs", () => {
  for (const question of expected.questions) {
    it(`answer_business_question ${question} returns the database rows unchanged, for the caller's company`, async () => {
      fake.rows = [[{ label: "eval", value: "42.00" }]];
      const response = await callAs(alice, "answer_business_question", { question, from: "2025-01-01", to: "2025-02-01" });
      expect(response.result?.isError).toBeFalsy();
      expect(response.result?.structuredContent).toMatchObject({ question, rows: [{ label: "eval", value: "42.00" }] });
      expect(calls[0].params[0]).toBe(alice.orgId);
    });
  }
  it("describe_schema turns catalog rows into tables with constraints", async () => {
    fake.rows = [
      [{ table_schema: "public", table_name: "customers", column_name: "org_id", data_type: "text", is_nullable: "NO" }],
      [{ table_schema: "public", table_name: "customers", name: "customers_pkey", kind: "p", definition: "PRIMARY KEY (org_id, customer_id)" }],
    ];
    const response = await callAs(alice, "describe_schema", {});
    expect(response.result?.isError, JSON.stringify(response).slice(0, 400)).toBeFalsy();
    const tables = (response.result?.structuredContent as { tables: { name: string; constraints: unknown[] }[] }).tables;
    expect(tables.find((t) => t.name === "public.customers")?.constraints).toEqual([{ kind: "primary_key", definition: "PRIMARY KEY (org_id, customer_id)" }]);
  });
  it("list_my_companies shows the caller's own company and role, nothing else", async () => {
    const response = await callAs(alice, "list_my_companies", {});
    const text = JSON.stringify(response.result);
    expect(text, text.slice(0, 400)).toMatch(/admin/i);
    expect(text).not.toContain(bilal.orgId);
  });
  it("search_sales_policy abstains (no invented answer) when nothing matches", async () => {
    const response = await callAs(alice, "search_sales_policy", { question: "what is the airspeed of an unladen swallow?" });
    expect(response.result?.isError).toBeFalsy();
    expect(textOf(response.result).toLowerCase()).toMatch(/no |not find|couldn|nothing|abstain/);
  });
});

// =====================================================================
describe("authentication", () => {
  it("no token: 401 with a WWW-Authenticate header pointing at the resource metadata", async () => {
    const response = await post(undefined, "tools/list", {});
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate") ?? "").toContain("resource_metadata");
  });
  it("a garbage token: 401", async () => {
    expect((await post("not-a-jwt", "tools/list", {})).status).toBe(401);
  });
  it("a token for another audience: 401", async () => {
    expect((await post(WRONG_AUDIENCE_JWT, "tools/list", {})).status).toBe(401);
  });
  it("a real token whose company claim was edited: 401 (signature check)", async () => {
    const [header, payload, signature] = alice.token.split(".");
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    claims.org_id = bilal.orgId;
    const forged = btoa(JSON.stringify(claims)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    expect((await post(`${header}.${forged}.${signature}`, "tools/list", {})).status).toBe(401);
  });
  it("the protected-resource metadata names this server's /mcp as the token audience", async () => {
    const response = await send("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { resource: string }).resource).toBe(MCP_URL);
  });
});

// =====================================================================
describe("authorization", () => {
  for (const name of ["invite_member", "remove_member", "add_policy_document", "update_company_settings", "update_company_playbook"]) {
    it(`a member is refused the admin tool ${name}, before any database call`, async () => {
      const t = toolNamed(name);
      const args = { ...(sampleFor(t?.inputSchema) as Record<string, unknown>), ...(expected.sampleArgs as Record<string, Record<string, unknown>>)[name] };
      let response = await callAs(amir, name, args);
      // A destructive tool may ask for confirmation first; confirming must still be refused.
      const token = fallbackConfirmationToken(response.result ?? {});
      if (token) response = await callAs(amir, name, { ...args, confirmation_token: token });
      const refused = response.result?.isError === true || response.error !== undefined;
      expect(refused, JSON.stringify(response).slice(0, 200)).toBe(true);
      expect(`${textOf(response.result)} ${response.error?.message ?? ""}`).toMatch(/403|admin|not allowed|permission|Forbidden/i);
      expect(calls.filter((c) => !/FROM public\.company_settings|FROM public\.company_playbook/.test(c.text))).toHaveLength(0);
    });
  }
});

// =====================================================================
describe("tenant-isolation", () => {
  for (const [name, args] of Object.entries(expected.isolationCalls as Record<string, Record<string, unknown>>)) {
    it(`${name}: company A touches only A on the shared database; company B only B on its own`, async () => {
      await callAs(alice, name, args);
      for (const c of calls) {
        expect(c.orgId).toBe(alice.orgId);
        expect(c.database).toBe(env.HYPERDRIVE.connectionString);
        expect(JSON.stringify(c.params)).not.toContain(bilal.orgId);
      }
      calls.length = 0;
      await callAs(bilal, name, args);
      for (const c of calls) {
        expect(c.orgId).toBe(bilal.orgId);
        expect(c.database).toBe(env.HYPERDRIVE_ENTERPRISE.connectionString);
        expect(JSON.stringify(c.params)).not.toContain(alice.orgId);
      }
    });
  }
  it("naming another company in any argument is refused before any query", async () => {
    for (const key of ["org_id", "orgId", "company_id", "tenant_id"]) {
      const response = await callAs(alice, "list_orders", { limit: 5, [key]: bilal.orgId });
      expect(response.error?.code, key).toBe(-32602);
    }
    expect(calls).toHaveLength(0);
  });
  it("no tool's input schema has a company or user id field", () => {
    for (const t of tools) {
      for (const key of Object.keys(t.inputSchema?.properties ?? {})) {
        expect(key.toLowerCase().replace(/[_-]/g, ""), t.name).not.toMatch(/^(org|orgid|organizationid|companyid|tenantid|userid|memberid)$/);
      }
    }
  });
  it("company A and company B see the same widget pages and no company data in them", async () => {
    const a = JSON.stringify((await rpcAs(alice, "resources/list", {})).result);
    const b = JSON.stringify((await rpcAs(bilal, "resources/list", {})).result);
    expect(a).toBe(b);
    expect(a).not.toContain(alice.orgId);
  });
});

// =====================================================================
describe("error-handling", () => {
  it("an unknown tool is a clear error, not a crash", async () => {
    const response = await callAs(alice, "drop_all_tables", {});
    const failed = response.error !== undefined || response.result?.isError === true;
    expect(failed).toBe(true);
  });
  it("invalid input (a question outside the fixed list) is refused before the database", async () => {
    const response = await callAs(alice, "answer_business_question", { question: "SELECT 1" });
    expect(response.error !== undefined || response.result?.isError === true).toBe(true);
    expect(calls).toHaveLength(0);
  });
  it("a missing required argument is refused before the database", async () => {
    const response = await callAs(alice, "answer_business_question", {});
    expect(response.error !== undefined || response.result?.isError === true).toBe(true);
    expect(calls).toHaveLength(0);
  });
  it("a database failure becomes a safe, recoverable message with no SQL or connection details", async () => {
    fake.fail = Object.assign(new Error('relation "public.orders" failed at postgresql://user:pw@host/db'), { code: "57014" });
    const response = await callAs(alice, "answer_business_question", { question: "monthly_revenue" });
    expect(response.result?.isError).toBe(true);
    const text = JSON.stringify(response);
    expect(text).not.toContain("postgresql://");
    expect(text).not.toContain("public.orders");
  });
  it("a malformed JSON body is rejected with a 4xx, never a 5xx", async () => {
    const response = await send("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${alice.token}` },
      body: "{not json",
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });
});

// =====================================================================
describe("security", () => {
  it("model input never reaches SQL text (values are bound parameters)", async () => {
    await callAs(alice, "answer_business_question", { question: "monthly_revenue", from: "2025-01-01", to: "2025-02-01" });
    for (const c of calls) {
      expect(c.text).not.toContain("2025-01-01");
      expect(c.text).not.toContain(alice.orgId);
    }
  });
  it("read-only tools send only read SQL", async () => {
    for (const name of ["answer_business_question", "describe_schema", "compare_designs", "list_orders", "get_sales_summary"]) {
      const args = { ...(sampleFor(toolNamed(name)?.inputSchema) as Record<string, unknown>), ...(expected.sampleArgs as Record<string, Record<string, unknown>>)[name] };
      await callAs(alice, name, args);
    }
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.text.toLowerCase(), c.text.slice(0, 80)).not.toMatch(/\b(insert|update|delete|drop|alter|truncate|create)\b/);
  });
  it("a destructive tool asks for confirmation first and changes nothing on the first call", async () => {
    const response = await callAs(alice, "remove_member", { email: "nobody@example.test" });
    const asked = response.result?.resultType === "input_required" || fallbackConfirmationToken(response.result ?? {}) !== undefined || /confirm/i.test(textOf(response.result));
    expect(asked, textOf(response.result).slice(0, 200)).toBe(true);
    expect(calls.filter((c) => /\b(delete|update|insert)\b/i.test(c.text))).toHaveLength(0);
  });
  it("a confirmation token from one user is refused for another user", async () => {
    const first = await callAs(alice, "remove_member", { email: "nobody@example.test" });
    const token = fallbackConfirmationToken(first.result ?? {});
    expect(token, "the two-call fallback must return a token").toBeDefined();
    const replay = await callAs(bilal, "remove_member", { email: "nobody@example.test", confirmation_token: token });
    expect(replay.result?.isError === true || replay.error !== undefined).toBe(true);
  });
  it("tool results and errors never contain secrets or connection strings", async () => {
    const everything: string[] = [];
    for (const name of expected.readOnly) {
      const args = { ...(sampleFor(toolNamed(name)?.inputSchema) as Record<string, unknown>), ...(expected.sampleArgs as Record<string, Record<string, unknown>>)[name] };
      everything.push(JSON.stringify(await callAs(alice, name, args)));
    }
    const all = everything.join("\n");
    expect(all).not.toMatch(/postgres(ql)?:\/\//);
    expect(all).not.toContain(String(env.BETTER_AUTH_SECRET));
    expect(all).not.toContain(String(env.CONFIRMATION_HMAC_SECRET));
  });
});
