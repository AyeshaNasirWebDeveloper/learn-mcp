// Step 08: the search-by-meaning tools over real MCP requests with real tokens,
// in the Workers runtime, with the deterministic test embedder.
//
// Same two companies as the cross-tenant suite:
//   A "Alpha"  shared tier:    Alice (admin), Amir (member)
//   B "Beta"   dedicated tier: Bilal (admin) -> HYPERDRIVE_ENTERPRISE
//
// The database is a fake that behaves like the real tables for the four
// statements the tools use, and records WHICH database (the router's choice)
// and WHICH company each statement ran for. Passages of every company on a
// database live in ONE list (like a shared table); the only thing that keeps
// them apart is the `org_id = $1` the tool sends, plus the fake's RLS check
// that $1 is the transaction's company. Real forced row-level security on Neon
// is proven in tests/retrieval/policy-search-db.integration.test.ts.
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { testEmbedder, workersAiEmbedder, type Embedder } from "../../src/embed";
import { protectMcp } from "../../src/identity";
import {
  DELETE_DOCUMENT_SQL,
  DELETE_PASSAGES_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_DOCUMENT_SQL,
  INSERT_PASSAGES_SQL,
  SEARCH_POLICY_SQL,
} from "../../src/retrieval";
import { cosineSimilarity, MAX_DOCUMENT_CHARS, testEmbed, toVectorLiteral } from "../../src/retrieval-core";
import { createServer } from "../../src/server";
import { connectionStringFor } from "../../src/tenant-router";
import type { TenantContext } from "../../src/tenant";
import { fallbackConfirmationToken, rawRpc, readJsonRpc, setMcpFetcher, type ToolResult } from "../../test/helpers";
import { BASE, accessTokenFor, decodeJwt, send, signUp, type TestUser } from "../../test/oauth";

type Person = { user: TestUser; token: string; orgId: string };
let alice: Person;
let amir: Person;
let bilal: Person;

// ---------- the fake database ----------
type PassageRow = { org_id: string; document_id: string; line: number; content: string; embedding: number[]; embedding_model: string };
type DocRow = { org_id: string; document_id: string; title: string };
type ProductRow = { org_id: string; product_id: number; name: string; unit_price: string; description: string; embedding: number[] };
type Call = { database: string; orgId: string; text: string; params: unknown[]; write: boolean };

const calls: Call[] = [];
const passages = new Map<string, PassageRow[]>(); // database -> rows of EVERY company
const documents = new Map<string, DocRow[]>();
const products = new Map<string, ProductRow[]>();

const parseVector = (literal: string): number[] => JSON.parse(literal) as number[];
const listFor = <T>(map: Map<string, T[]>, database: string): T[] => {
  if (!map.has(database)) map.set(database, []);
  return map.get(database)!;
};

function fakeDbFor(ctx: TenantContext): TenantDb {
  const database = connectionStringFor(ctx); // the REAL router decides
  const make = (write: boolean): Query => async (text, params = []) => {
    calls.push({ database, orgId: ctx.orgId, text, params, write });
    // Like row-level security: a statement may only ever name the transaction's company.
    if (params[0] !== ctx.orgId) throw Object.assign(new Error("policy"), { code: "42501" });
    const org = params[0] as string;
    const ps = listFor(passages, database);
    const ds = listFor(documents, database);
    if (text === SEARCH_POLICY_SQL) {
      const q = parseVector(params[1] as string);
      return ps
        .filter((p) => p.org_id === org && p.embedding_model === params[2])
        .map((p) => ({
          document_id: p.document_id,
          document_title: ds.find((d) => d.org_id === org && d.document_id === p.document_id)!.title,
          line: p.line,
          content: p.content,
          similarity: cosineSimilarity(q, p.embedding),
        }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, params[3] as number);
    }
    if (text === FIND_PRODUCTS_SQL) {
      const q = parseVector(params[1] as string);
      return listFor(products, database)
        .filter((p) => p.org_id === org)
        .map((p) => ({ ...p, similarity: cosineSimilarity(q, p.embedding) }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, params[3] as number);
    }
    if (!write) throw new Error(`unexpected read: ${text}`);
    if (text === DELETE_PASSAGES_SQL) {
      passages.set(database, ps.filter((p) => !(p.org_id === org && p.document_id === params[1])));
      return [];
    }
    if (text === DELETE_DOCUMENT_SQL) {
      const removed = ds.filter((d) => d.org_id === org && d.document_id === params[1]);
      documents.set(database, ds.filter((d) => !removed.includes(d)));
      return removed.map((d) => ({ document_id: d.document_id }));
    }
    if (text === INSERT_DOCUMENT_SQL) {
      ds.push({ org_id: org, document_id: params[1] as string, title: params[2] as string });
      return [];
    }
    if (text === INSERT_PASSAGES_SQL) {
      const [lines, contents, vectors] = [params[2] as number[], params[3] as string[], params[4] as string[]];
      lines.forEach((line, i) =>
        ps.push({ org_id: org, document_id: params[1] as string, line, content: contents[i], embedding: parseVector(vectors[i]), embedding_model: params[5] as string }),
      );
      return [];
    }
    throw new Error(`unexpected write: ${text}`);
  };
  return {
    read: async (queries: ReadQuery[]) => Promise.all(queries.map((q) => make(false)(q.text, q.params))),
    write: async (fn) => fn(make(true)),
  };
}

// The embedder the server gets can be swapped per test (default: the test embedder).
let embedder: Embedder = testEmbedder;
let embedCalls = 0;
const countingEmbedder: Embedder = {
  get name() {
    return embedder.name;
  },
  embed: (texts) => {
    embedCalls++;
    return embedder.embed(texts);
  },
};
const handler = createMcpHandler((request) => createServer(request, fakeDbFor, countingEmbedder));

// ---------- helpers ----------
async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  return { user, token, orgId: String(decodeJwt(token).payload.org_id) };
}
async function rpc(person: Person, method: string, params: Record<string, unknown>, name?: string) {
  const response = await rawRpc(method, params, name, person.token);
  expect(response.status).toBe(200);
  return readJsonRpc(response);
}
async function tool(person: Person, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const call = async (callArgs: Record<string, unknown>) => {
    const response = await rpc(person, "tools/call", { name, arguments: callArgs }, name);
    if (!response.result) throw new Error(JSON.stringify(response.error));
    return response.result;
  };
  // Step 16: finish the two-call fallback for destructive tools automatically.
  const first = await call(args);
  const token = fallbackConfirmationToken(first);
  return token ? call({ ...args, confirmation_token: token }) : first;
}
const text = (result: ToolResult) => result.content?.[0]?.text ?? "";
type SearchResult = { abstained: boolean; passages: { document_id: string; line: number; text: string; similarity: number }[] };

const ALPHA_DISCOUNTS = [
  "# Discount policy",
  "1. Sales staff may give up to 10% discount on an order without approval.",
  "2. A discount above 10% and up to 15% needs a sales manager's approval.",
  "3. The maximum discount on any order is 15%; nobody may approve more than that.",
].join("\n");
const BETA_DISCOUNTS = [
  "# Discount policy",
  "1. Store staff may give up to 5% discount on a sale without approval.",
  "2. The maximum discount on any sale is 10%; nobody may approve more than that.",
].join("\n");

async function addToCompany(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

beforeAll(async () => {
  setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
  alice = await connect(await signUp("Alice"));
  bilal = await connect(await signUp("Bilal"));
  await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`)
    .bind(bilal.orgId)
    .run();
  const amirUser = await signUp("Amir");
  await addToCompany(alice.orgId, amirUser.userId, "member");
  const active = await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: amirUser.cookie },
    body: JSON.stringify({ organizationId: alice.orgId }),
  });
  expect(active.status).toBe(200);
  amir = await connect(amirUser);

  // Both companies store a document with the SAME id, "discounts", and different rules.
  expect((await tool(alice, "add_policy_document", { document_id: "discounts", title: "Discount policy", text: ALPHA_DISCOUNTS })).isError).toBeFalsy();
  expect((await tool(bilal, "add_policy_document", { document_id: "discounts", title: "Discount policy", text: BETA_DISCOUNTS })).isError).toBeFalsy();

  // Products: the same name in both companies, different ids and prices.
  const [milk, soap] = testEmbed(["Fresh pasteurised milk that must be kept cold in a fridge.", "Three bars of gentle bath soap for washing hands."]);
  listFor(products, env.HYPERDRIVE.connectionString).push(
    { org_id: alice.orgId, product_id: 11, name: "Fresh Milk 1L", unit_price: "220.00", description: "Fresh pasteurised milk that must be kept cold in a fridge.", embedding: milk },
    { org_id: alice.orgId, product_id: 12, name: "Bath Soap 3pc", unit_price: "300.00", description: "Three bars of gentle bath soap for washing hands.", embedding: soap },
  );
  listFor(products, env.HYPERDRIVE_ENTERPRISE.connectionString).push(
    { org_id: bilal.orgId, product_id: 91, name: "Fresh Milk 1L", unit_price: "250.00", description: "Fresh pasteurised milk that must be kept cold in a fridge.", embedding: milk },
  );
});
afterAll(() => setMcpFetcher(undefined));
beforeEach(() => {
  calls.length = 0;
  embedCalls = 0;
  embedder = testEmbedder;
});

describe("tool definitions", () => {
  it("search_sales_policy and find_products are read-only; add_policy_document is destructive and idempotent", async () => {
    const response = await rpc(alice, "tools/list", {});
    const tools = response.result?.tools ?? [];
    for (const name of ["search_sales_policy", "find_products"]) {
      const t = tools.find((x) => x.name === name);
      expect(t?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(t?.outputSchema).toBeDefined();
      expect(t?.description).toMatch(/cite|name/i);
    }
    const add = tools.find((x) => x.name === "add_policy_document");
    expect(add?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(add?.description).toMatch(/Admin only/);
    // No retrieval tool lets the model name a company or a user.
    for (const t of tools) {
      const props = Object.keys(t.inputSchema?.properties ?? {}).map((k) => k.toLowerCase());
      expect(props.some((k) => /org|company|tenant|user/.test(k)), t.name).toBe(false);
    }
  });
});

describe("search_sales_policy", () => {
  it("returns the company's own passages with document, line and similarity, from the shared database for A", async () => {
    const result = await tool(alice, "search_sales_policy", { question: "What is the biggest discount anyone can approve on an order?" });
    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as SearchResult;
    expect(content.abstained).toBe(false);
    expect(content.passages.length).toBeGreaterThan(0);
    expect(content.passages.length).toBeLessThanOrEqual(3);
    expect(content.passages[0]).toMatchObject({ document_id: "discounts", line: 3 });
    expect(content.passages[0].text).toContain("15%");
    expect(text(result)).toContain("(discounts, line 3)");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ database: env.HYPERDRIVE.connectionString, orgId: alice.orgId, write: false });
    expect(calls[0].params[0]).toBe(alice.orgId);
    expect(calls[0].params[2]).toBe("test"); // only passages from the same embedder
  });

  it("the SAME question asked by B gets B's own rule (10%), from B's dedicated database", async () => {
    const result = await tool(bilal, "search_sales_policy", { question: "What is the biggest discount anyone can approve on an order?" });
    const content = result.structuredContent as SearchResult;
    expect(content.passages[0]).toMatchObject({ document_id: "discounts", line: 2 });
    expect(content.passages[0].text).toContain("10%");
    expect(calls[0]).toMatchObject({ database: env.HYPERDRIVE_ENTERPRISE.connectionString, orgId: bilal.orgId });
  });

  it("one company's search never returns another company's passage", async () => {
    // B's distinctive wording, asked by A: A has no such rule, so B's text must never appear.
    for (const [person, other] of [[alice, "5% discount on a sale"], [bilal, "sales manager's approval"]] as const) {
      const result = await tool(person, "search_sales_policy", { question: `Can store staff give a ${other}?` });
      expect(JSON.stringify(result)).not.toContain(other);
      for (const call of calls) expect(call.orgId).toBe(person.orgId);
      calls.length = 0;
    }
    // A member of A searches A's passages too (same company, same database).
    const member = await tool(amir, "search_sales_policy", { question: "maximum discount on an order" });
    expect((member.structuredContent as SearchResult).passages[0].text).toContain("15%");
  });

  it("abstains below the threshold, with a message telling the model to say the policies don't cover it", async () => {
    const result = await tool(alice, "search_sales_policy", { question: "Where can employees park their cars?" });
    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as SearchResult & { message: string };
    expect(content.abstained).toBe(true);
    expect(content.passages).toEqual([]);
    expect(content.message).toMatch(/do not cover/);
    expect(text(result)).toMatch(/^abstained: true/);
  });

  it("refuses a company id argument before embedding or querying anything", async () => {
    for (const key of ["org_id", "company_id", "tenantId"]) {
      const response = await rpc(alice, "tools/call", { name: "search_sales_policy", arguments: { question: "max discount", [key]: bilal.orgId } }, "search_sales_policy");
      expect(response.error?.code).toBe(-32602);
    }
    expect(calls).toHaveLength(0);
    expect(embedCalls).toBe(0);
  });

  it("an embeddings failure becomes a safe, recoverable error and no query runs", async () => {
    // Workers AI returning vectors of the wrong length must be rejected loudly.
    embedder = workersAiEmbedder({ run: async () => ({ shape: [1, 3], data: [[0.1, 0.2, 0.3]] }) });
    const result = await tool(alice, "search_sales_policy", { question: "max discount" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/embeddings service did not return valid vectors/);
    expect(calls).toHaveLength(0);
  });
});

describe("find_products", () => {
  it("finds products by meaning, only in the caller's company and database", async () => {
    const a = await tool(alice, "find_products", { description: "something that must be kept cold in the fridge" });
    const aProducts = (a.structuredContent as { products: { product_id: number; name: string }[] }).products;
    expect(aProducts[0]).toMatchObject({ product_id: 11, name: "Fresh Milk 1L" });
    expect(aProducts.some((p) => p.product_id === 91)).toBe(false);
    expect(calls[0]).toMatchObject({ database: env.HYPERDRIVE.connectionString, orgId: alice.orgId });

    calls.length = 0;
    const b = await tool(bilal, "find_products", { description: "something that must be kept cold in the fridge" });
    const bProducts = (b.structuredContent as { products: { product_id: number }[] }).products;
    expect(bProducts.map((p) => p.product_id)).toEqual([91]);
    expect(calls[0]).toMatchObject({ database: env.HYPERDRIVE_ENTERPRISE.connectionString, orgId: bilal.orgId });
  });

  it("abstains when nothing in the catalog is close", async () => {
    const result = await tool(alice, "find_products", { description: "a spare tyre for a truck" });
    expect((result.structuredContent as { abstained: boolean }).abstained).toBe(true);
  });
});

describe("add_policy_document", () => {
  it("is refused for a member, before embedding or touching the database", async () => {
    const result = await tool(amir, "add_policy_document", { document_id: "returns", title: "Returns", text: "1. No returns." });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Forbidden \(403\)/);
    expect(calls).toHaveLength(0);
    expect(embedCalls).toBe(0);
  });

  it("refuses a document that is too large with a clear message, and stores nothing", async () => {
    const big = Array.from({ length: 200 }, (_, i) => `${i + 1}. ${"x".repeat(45)}`).join("\n");
    expect(big.length).toBeGreaterThan(MAX_DOCUMENT_CHARS);
    const result = await tool(alice, "add_policy_document", { document_id: "huge", title: "Huge", text: big });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/too large/);
    expect(calls).toHaveLength(0);
    expect(embedCalls).toBe(0);
  });

  it("refuses a document with too many rules or an overlong rule", async () => {
    const many = Array.from({ length: 41 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    expect(text(await tool(alice, "add_policy_document", { document_id: "many", title: "Many", text: many }))).toMatch(/41 rules, the limit is 40/);
    const long = `1. ${"y".repeat(601)}`;
    expect(text(await tool(alice, "add_policy_document", { document_id: "long", title: "Long", text: long }))).toMatch(/longer than 600/);
    expect(calls).toHaveLength(0);
  });

  it("replaces the previous version of the document in ONE write transaction, for the caller's company only", async () => {
    const before = listFor(passages, env.HYPERDRIVE_ENTERPRISE.connectionString).length;
    const result = await tool(alice, "add_policy_document", {
      document_id: "discounts",
      title: "Discount policy",
      text: "1. Sales staff may give up to 8% discount.\n2. The maximum discount on any order is 12%.",
    });
    expect(result.structuredContent).toEqual({ document_id: "discounts", title: "Discount policy", passages: 2, replaced_previous_version: true });
    expect(calls.every((c) => c.write && c.orgId === alice.orgId && c.database === env.HYPERDRIVE.connectionString)).toBe(true);
    expect(calls.map((c) => c.text)).toEqual([DELETE_PASSAGES_SQL, DELETE_DOCUMENT_SQL, INSERT_DOCUMENT_SQL, INSERT_PASSAGES_SQL]);
    // A's old rule 3 is gone; B's document (same id, other company and database) is untouched.
    const alpha = listFor(passages, env.HYPERDRIVE.connectionString).filter((p) => p.org_id === alice.orgId);
    expect(alpha.map((p) => p.line)).toEqual([1, 2]);
    expect(listFor(passages, env.HYPERDRIVE_ENTERPRISE.connectionString).length).toBe(before);
    const search = await tool(alice, "search_sales_policy", { question: "maximum discount on any order" });
    expect((search.structuredContent as SearchResult).passages[0].text).toContain("12%");
  });

  it("refuses a bad document id", async () => {
    const response = await rpc(alice, "tools/call", { name: "add_policy_document", arguments: { document_id: "../x", title: "X", text: "1. y" } }, "add_policy_document");
    const refused = response.error !== undefined || response.result?.isError === true;
    expect(refused).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("vectors sent to the database", () => {
  it("are pgvector literals of exactly 1,024 numbers", async () => {
    await tool(alice, "search_sales_policy", { question: "returns" });
    const literal = calls[0].params[1] as string;
    expect(literal).toBe(toVectorLiteral(parseVector(literal)));
    expect(parseVector(literal)).toHaveLength(1024);
  });
});

// Step 18 fix: the manual evals showed clients blaming product descriptions or
// "inconsistent search" when the real cause was that NOTHING was indexed for
// the company. An empty index and "no close match" must now be told apart.
describe("Step 18: empty index vs no match", () => {
  /** Runs fn with the caller's rows removed from one fake table, then puts them back. */
  async function withoutRows<T extends { org_id: string }>(map: Map<string, T[]>, database: string, orgId: string, fn: () => Promise<void>): Promise<void> {
    const saved = listFor(map, database).slice();
    map.set(database, saved.filter((row) => row.org_id !== orgId));
    try {
      await fn();
    } finally {
      map.set(database, saved);
    }
  }

  it("search_sales_policy: a company with no passages gets index_empty: true and a 'nothing loaded' message", async () => {
    await withoutRows(passages, env.HYPERDRIVE.connectionString, alice.orgId, async () => {
      const result = await tool(alice, "search_sales_policy", { question: "can I give 15% off to a new customer?" });
      expect(result.isError).toBeFalsy();
      const content = result.structuredContent as SearchResult & { index_empty: boolean; message: string };
      expect(content).toMatchObject({ abstained: true, index_empty: true, passages: [] });
      expect(content.message).toMatch(/no policy documents loaded/);
      expect(content.message).toMatch(/does NOT mean the policies are silent/);
      expect(text(result)).toMatch(/^abstained: true\. index_empty: true\./);
    });
  });

  it("search_sales_policy: passages exist but none is close -> index_empty: false, 'do not cover' message", async () => {
    const result = await tool(alice, "search_sales_policy", { question: "Where can employees park their cars?" });
    const content = result.structuredContent as SearchResult & { index_empty: boolean; message: string };
    expect(content).toMatchObject({ abstained: true, index_empty: false });
    expect(content.message).toMatch(/do not cover/);
    expect(text(result)).not.toMatch(/index_empty/);
  });

  it("search_sales_policy: a normal answer reports index_empty: false", async () => {
    const result = await tool(alice, "search_sales_policy", { question: "What is the biggest discount anyone can approve on an order?" });
    expect(result.structuredContent).toMatchObject({ abstained: false, index_empty: false });
  });

  it("find_products: no indexed products -> index_empty: true, says it is NOT evidence and points to list_products", async () => {
    await withoutRows(products, env.HYPERDRIVE.connectionString, alice.orgId, async () => {
      const result = await tool(alice, "find_products", { description: "something to keep the kitchen floor clean" });
      const content = result.structuredContent as { abstained: boolean; index_empty: boolean; message: string; products: unknown[] };
      expect(content).toMatchObject({ abstained: true, index_empty: true, products: [] });
      expect(content.message).toMatch(/does NOT mean the catalog lacks/);
      expect(content.message).toMatch(/list_products/);
      expect(text(result)).toMatch(/index_empty: true/);
    });
  });

  it("find_products: indexed products but none close -> index_empty: false; a match -> index_empty: false", async () => {
    const none = await tool(alice, "find_products", { description: "a spare tyre for a truck" });
    expect(none.structuredContent).toMatchObject({ abstained: true, index_empty: false });
    const milk = await tool(alice, "find_products", { description: "something that must be kept cold in the fridge" });
    expect(milk.structuredContent).toMatchObject({ abstained: false, index_empty: false });
  });

  it("an empty index for ONE company says nothing about another company's index (Beta still finds its milk)", async () => {
    await withoutRows(products, env.HYPERDRIVE.connectionString, alice.orgId, async () => {
      const b = await tool(bilal, "find_products", { description: "something that must be kept cold in the fridge" });
      expect(b.structuredContent).toMatchObject({ abstained: false, index_empty: false });
      for (const call of calls) if (call.orgId === bilal.orgId) expect(call.database).toBe(env.HYPERDRIVE_ENTERPRISE.connectionString);
    });
  });
});
