// Confirmation gate tests (Step 16 control, SECURITY.md R8): a destructive
// count adjustment runs only with a confirmation token that is sealed to the same
// company, user, tool and arguments, and that has not expired. Each refusal below is
// checked with the real token path, through /mcp, in the Workers runtime. The database
// is the same fake used by tests/tenancy/cross-tenant.test.ts; nothing reaches Neon.
//
// Scope: the record_stock_movement count_adjustment path is the only path that uses the
// gate for stock. Replay prevention is NOT implemented (a token can be reused until it
// expires); that case is a todo below, not a passing test.
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { protectMcp } from "../../src/identity";
import * as R from "../../src/inventory/repo";
import { createServer } from "../../src/server";
import type { TenantContext } from "../../src/tenant";
import { CONFIRMATION_TTL_SECONDS } from "../../src/confirmations";
import { fallbackConfirmationToken, rawRpc, readJsonRpc, setMcpFetcher, type JsonRpcResponse, type ToolResult } from "../../test/helpers";
import { accessTokenFor, decodeJwt, signUp, type TestUser } from "../../test/oauth";

const COUNT_ARGS = { product_id: 1, reason: "count_adjustment", quantity_change: 2, note: "Shelf count" };
const REFUSED = /not valid|does not match|nothing was changed|Nothing has run/i;

type Person = { user: TestUser; token: string; orgId: string };
let alice: Person; // company A: product 1 is ALPHA-SKU
let bilal: Person; // company B: product 1 is BETA-SKU (same id, different company)

// One product per company, keyed by company id, read by the fake database.
const PRODUCTS: Record<string, { product_id: number; sku: string; name: string }[]> = {};

function fakeDbFor(ctx: TenantContext): TenantDb {
  const run: Query = async (text, params = []) => {
    // Like the RLS policy: a statement may only use the company set for its transaction.
    if (params[0] !== undefined && params[0] !== ctx.orgId) throw Object.assign(new Error("policy"), { code: "42501" });
    const products = PRODUCTS[ctx.orgId] ?? [];
    if (text === R.PRODUCT_SKU_SQL) return products.filter((p) => p.product_id === params[1]).map((p) => ({ sku: p.sku }));
    return [];
  };
  const db: TenantDb = {
    read: async (queries: ReadQuery[]) => Promise.all(queries.map((q) => run(q.text, q.params))),
    write: async (fn) => fn(run),
  };
  return db;
}

const handler = createMcpHandler((request) => createServer(request, fakeDbFor));

async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  return { user, token, orgId: String(decodeJwt(token).payload.org_id) };
}

async function call(person: Person, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await rawRpc("tools/call", { name: "record_stock_movement", arguments: args }, "record_stock_movement", person.token);
  expect(response.status).toBe(200);
  const body = (await readJsonRpc(response)) as JsonRpcResponse;
  if (!body.result) throw new Error(JSON.stringify(body.error));
  return body.result;
}

/** Asks for a token (first call), returns it. */
async function askForToken(person: Person, args: Record<string, unknown> = COUNT_ARGS): Promise<string> {
  const token = fallbackConfirmationToken(await call(person, args));
  expect(token, "the first call must return a confirmation token").toBeTruthy();
  return token!;
}

const text = (result: ToolResult) => result.content?.[0]?.text ?? "";

beforeAll(async () => {
  setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
  alice = await connect(await signUp("Confirm Alice"));
  bilal = await connect(await signUp("Confirm Bilal"));
  PRODUCTS[alice.orgId] = [{ product_id: 1, sku: "ALPHA-SKU", name: "Alpha milk powder" }];
  PRODUCTS[bilal.orgId] = [{ product_id: 1, sku: "BETA-SKU", name: "Beta rice" }];
});
afterAll(() => {
  setMcpFetcher(undefined);
  vi.useRealTimers();
});
beforeEach(() => {
  vi.useRealTimers();
});

describe("confirmation: a valid token is accepted (positive control)", () => {
  it("the same caller, tool and arguments pass the gate", async () => {
    const token = await askForToken(alice);
    const result = await call(alice, { ...COUNT_ARGS, confirmation_token: token });
    // The gate accepted it, so the refusal wording must be absent. Whatever the handler
    // returns next is outside this test's scope.
    expect(text(result)).not.toMatch(REFUSED);
  });
});

describe("confirmation: refusals change nothing", () => {
  it("an altered token is refused", async () => {
    const token = await askForToken(alice);
    // Flip one character in the middle of the sealed token.
    const i = Math.floor(token.length / 2);
    const altered = token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
    const result = await call(alice, { ...COUNT_ARGS, confirmation_token: altered });
    expect(text(result)).toMatch(REFUSED);
  });

  it("a token from another company is refused", async () => {
    const token = await askForToken(alice);
    // Bilal has his own product 1, so only the company binding can refuse this.
    const result = await call(bilal, { ...COUNT_ARGS, confirmation_token: token });
    expect(text(result)).toMatch(REFUSED);
  });

  it("changed arguments are refused", async () => {
    const token = await askForToken(alice);
    const result = await call(alice, { ...COUNT_ARGS, quantity_change: 5, confirmation_token: token });
    expect(text(result)).toMatch(REFUSED);
  });

  it("an expired token is refused after its time limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    vi.setSystemTime(start);
    const token = await askForToken(alice);
    // Control: just inside the limit, the same token is still accepted. Without this,
    // the refusal below could come from the clock setup rather than from expiry.
    vi.setSystemTime(start + (CONFIRMATION_TTL_SECONDS - 60) * 1000);
    const inside = await call(alice, { ...COUNT_ARGS, confirmation_token: token });
    expect(text(inside)).not.toMatch(REFUSED);
    // Past the limit, the same token is refused.
    vi.setSystemTime(start + (CONFIRMATION_TTL_SECONDS + 60) * 1000);
    const after = await call(alice, { ...COUNT_ARGS, confirmation_token: token });
    expect(text(after)).toMatch(REFUSED);
  });
});

describe("confirmation: known gaps", () => {
  // A token can be used more than once inside its 5-minute window. Not implemented:
  // it needs a used-token record (a database migration), which is out of scope here.
  it.todo("a used confirmation token cannot be replayed (not implemented; see the remediation plan)");

  // The same-company, different-user case cannot be reached with a Staff account here:
  // a Staff user is refused count adjustments before the gate runs, so it proves nothing.
  it.todo("a token from another user in the same company is refused (needs a second Manager account)");
});
