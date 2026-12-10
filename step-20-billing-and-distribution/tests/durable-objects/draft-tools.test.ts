// Step 11: the draft-order tools and the write rate limit over REAL MCP
// requests with REAL tokens (OAuth flow, token check, tenant module), and the
// REAL UserState Durable Object. Only Neon is replaced by a fake that keeps a
// small catalog and the saved orders in memory, per company.
//
// Concurrency is tested with SIMULTANEOUS tool calls (Promise.all), not by
// calling one after another.
import { runInDurableObject } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { protectMcp } from "../../src/identity";
import {
  FIND_CUSTOMER_SQL,
  FIND_ORDER_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_LINE_SQL,
  INSERT_ORDER_SQL,
  ORDER_LINES_SQL,
  ORDER_TOTAL_SQL,
} from "../../src/order-tools";
import { createServer } from "../../src/server";
import type { TenantContext } from "../../src/tenant";
import { WRITE_LIMIT, type UserState } from "../../src/user-state";
import { userStateFor } from "../../src/user-state-client";
import { fallbackConfirmationToken, rawRpc, readJsonRpc, setMcpFetcher, type ToolResult } from "../../test/helpers";
import { BASE, accessTokenFor, decodeJwt, send, signUp, type TestUser } from "../../test/oauth";

// ---------- the fake business database ----------
type Order = { orgId: string; order_id: string; customer_id: number; order_date: string; lines: { product_id: number; quantity: number }[] };
const CUSTOMERS = new Map([[7, "Karachi Mart"], [8, "Lahore Foods"]]);
const PRODUCTS = new Map(Array.from({ length: 30 }, (_, i) => [i + 1, { name: `Product ${i + 1}`, price: (100 + i).toFixed(2) }]));
const fake = {
  orders: new Map<string, Order>(), // `${orgId}|${order_id}`
  writes: 0,
  removedProducts: new Set<number>(),
  // Simulates a failure AFTER commit (the order is saved, the reply is lost).
  failAfterCommit: false,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeDbFor(ctx: TenantContext): TenantDb {
  const answer = (text: string, params: unknown[]): Record<string, unknown>[] => {
    if (params[0] !== ctx.orgId) throw Object.assign(new Error("policy"), { code: "42501" });
    if (text === FIND_CUSTOMER_SQL) {
      const id = Number(params[1]);
      return CUSTOMERS.has(id) ? [{ customer_id: id, name: CUSTOMERS.get(id) }] : [];
    }
    if (text === FIND_PRODUCTS_SQL) {
      return (params[1] as number[])
        .filter((id) => PRODUCTS.has(id) && !fake.removedProducts.has(id))
        .map((id) => ({ product_id: id, name: PRODUCTS.get(id)!.name, unit_price: PRODUCTS.get(id)!.price }));
    }
    return [];
  };
  return {
    read: async (queries: ReadQuery[]) => queries.map((q) => answer(q.text, q.params)),
    write: async <T>(fn: (query: Query) => Promise<T>): Promise<T> => {
      fake.writes += 1;
      const pending: Order[] = [];
      const query: Query = async (text, params = []) => {
        await sleep(5); // a real round trip takes time: widens any race window
        if (text === FIND_ORDER_SQL) {
          const o = fake.orders.get(`${params[0]}|${params[1]}`);
          return o ? [{ order_id: o.order_id, order_date: o.order_date, customer_id: o.customer_id, customer_name: CUSTOMERS.get(o.customer_id) }] : [];
        }
        if (text === ORDER_LINES_SQL) {
          const o = fake.orders.get(`${params[0]}|${params[1]}`)!;
          return o.lines.map((l) => ({ product_id: l.product_id, product_name: PRODUCTS.get(l.product_id)!.name, quantity: l.quantity, unit_price: PRODUCTS.get(l.product_id)!.price }));
        }
        if (text === INSERT_ORDER_SQL) {
          const key = `${params[0]}|${params[1]}`;
          if (fake.orders.has(key) || pending.some((o) => o.order_id === params[1])) throw Object.assign(new Error("duplicate"), { code: "23505" });
          pending.push({ orgId: String(params[0]), order_id: String(params[1]), customer_id: Number(params[2]), order_date: String(params[3]), lines: [] });
          return [];
        }
        if (text === INSERT_LINE_SQL) {
          pending.find((o) => o.order_id === params[1])!.lines.push({ product_id: Number(params[2]), quantity: Number(params[3]) });
          return [];
        }
        if (text === ORDER_TOTAL_SQL) return [{ total: "123.00" }];
        return answer(text, params);
      };
      const result = await fn(query); // throws -> "rolled back": pending is dropped
      for (const o of pending) fake.orders.set(`${o.orgId}|${o.order_id}`, o); // "COMMIT"
      if (fake.failAfterCommit) throw Object.assign(new Error("connection lost"), { code: "08006" });
      return result;
    },
  };
}

const handler = createMcpHandler((request) => createServer(request, fakeDbFor));

// ---------- people ----------
type Person = { user: TestUser; token: string; orgId: string; userId: string };
async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  const { payload } = decodeJwt(token);
  return { user, token, orgId: String(payload.org_id), userId: String(payload.sub) };
}
async function newPerson(name: string): Promise<Person> {
  return connect(await signUp(name));
}
async function tool(person: Person, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const call = async (callArgs: Record<string, unknown>) => {
    const response = await rawRpc("tools/call", { name, arguments: callArgs }, name, person.token);
    expect(response.status).toBe(200);
    const body = await readJsonRpc(response);
    if (!body.result) throw new Error(JSON.stringify(body.error));
    return body.result;
  };
  // Step 16: destructive tools ask once. These tests are about the tool, not
  // the confirmation, so finish the two-call fallback automatically.
  const first = await call(args);
  const token = fallbackConfirmationToken(first);
  return token ? call({ ...args, confirmation_token: token }) : first;
}
const text = (r: ToolResult) => r.content?.[0]?.text ?? "";
const ordersOf = (orgId: string) => [...fake.orders.values()].filter((o) => o.orgId === orgId);

beforeAll(() => setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo }))));
afterAll(() => setMcpFetcher(undefined));
beforeEach(() => {
  fake.failAfterCommit = false;
  fake.removedProducts.clear();
});

// ---------- tools/list ----------
describe("tools/list", () => {
  it("lists the four draft tools with the right annotations and no company/user input", async () => {
    const person = await newPerson("Lister");
    const response = await readJsonRpc(await rawRpc("tools/list", {}, undefined, person.token));
    const byName = Object.fromEntries((response.result?.tools ?? []).map((t) => [t.name, t]));
    expect(byName.add_to_draft?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.view_draft?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(byName.clear_draft?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.submit_draft?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const props = Object.keys(byName[name]?.inputSchema?.properties ?? {});
      expect(props.filter((p) => /org|company|tenant|user|member/i.test(p))).toEqual([]);
    }
  });
});

// ---------- the multi-message flow ----------
describe("a draft order built over several calls", () => {
  it("customer, then products in three calls, view, submit: ONE order, draft cleared", async () => {
    const rep = await newPerson("Rep");
    expect(text(await tool(rep, "view_draft"))).toContain("empty");
    await tool(rep, "add_to_draft", { customer_id: 7 });
    await tool(rep, "add_to_draft", { items: [{ product_id: 12, quantity: 3 }] });
    await tool(rep, "add_to_draft", { items: [{ product_id: 4, quantity: 5 }] });
    const added = await tool(rep, "add_to_draft", { items: [{ product_id: 12, quantity: 2 }] });
    expect(added.isError).toBeFalsy();

    const view = await tool(rep, "view_draft");
    const draft = (view.structuredContent as { draft: { customer: unknown; lines: unknown[]; submit_unfinished: boolean } }).draft;
    expect(draft.customer).toEqual({ customer_id: 7, name: "Karachi Mart" });
    expect(draft.lines).toEqual([
      { product_id: 12, product_name: "Product 12", quantity: 5 },
      { product_id: 4, product_name: "Product 4", quantity: 5 },
    ]);
    expect(draft.submit_unfinished).toBe(false);
    expect(text(view)).toContain('"Karachi Mart"');

    const submitted = await tool(rep, "submit_draft");
    expect(submitted.isError).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({ customer_id: 7, already_saved: false });
    const orders = ordersOf(rep.orgId);
    expect(orders).toHaveLength(1);
    expect(orders[0]!.lines).toEqual([{ product_id: 12, quantity: 5 }, { product_id: 4, quantity: 5 }]);
    expect((await tool(rep, "view_draft")).structuredContent).toEqual({ draft: null });
  });

  it("unknown ids are refused and the draft stays as it was", async () => {
    const rep = await newPerson("Rep 2");
    await tool(rep, "add_to_draft", { items: [{ product_id: 1, quantity: 1 }] });
    const badProduct = await tool(rep, "add_to_draft", { items: [{ product_id: 999, quantity: 1 }] });
    expect(badProduct.isError).toBe(true);
    expect(text(badProduct)).toContain("No product with id 999");
    const badCustomer = await tool(rep, "add_to_draft", { customer_id: 404 });
    expect(badCustomer.isError).toBe(true);
    const view = (await tool(rep, "view_draft")).structuredContent as { draft: { customer: unknown; lines: unknown[] } };
    expect(view.draft.customer).toBeNull();
    expect(view.draft.lines).toHaveLength(1);
  });

  it("submit refuses an empty draft and a draft with no customer, and creates nothing", async () => {
    const rep = await newPerson("Rep 3");
    expect(text(await tool(rep, "submit_draft"))).toContain("no products");
    await tool(rep, "add_to_draft", { items: [{ product_id: 1, quantity: 1 }] });
    expect(text(await tool(rep, "submit_draft"))).toContain("no customer");
    expect(ordersOf(rep.orgId)).toHaveLength(0);
  });

  it("clear_draft deletes it; clearing again says there was nothing", async () => {
    const rep = await newPerson("Rep 4");
    await tool(rep, "add_to_draft", { customer_id: 8, items: [{ product_id: 2, quantity: 1 }] });
    expect((await tool(rep, "clear_draft")).structuredContent).toEqual({ cleared: true });
    expect((await tool(rep, "clear_draft")).structuredContent).toEqual({ cleared: false });
    expect((await tool(rep, "view_draft")).structuredContent).toEqual({ draft: null });
  });
});

// ---------- submit safety ----------
describe("submit_draft never creates two orders", () => {
  it("THREE simultaneous submit_draft calls create exactly one order", async () => {
    const rep = await newPerson("Rep 5");
    await tool(rep, "add_to_draft", { customer_id: 7, items: [{ product_id: 3, quantity: 2 }] });
    const results = await Promise.all([tool(rep, "submit_draft"), tool(rep, "submit_draft"), tool(rep, "submit_draft")]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(results.filter((r) => r.isError && text(r).includes("already being submitted"))).toHaveLength(2);
    expect(ordersOf(rep.orgId)).toHaveLength(1);
    expect((await tool(rep, "view_draft")).structuredContent).toEqual({ draft: null });
  });

  it("the order is saved but the reply is lost: the draft stays locked, and the retry finds the saved order", async () => {
    const rep = await newPerson("Rep 6");
    await tool(rep, "add_to_draft", { customer_id: 7, items: [{ product_id: 5, quantity: 1 }] });
    fake.failAfterCommit = true;
    const failed = await tool(rep, "submit_draft");
    expect(failed.isError).toBe(true);
    fake.failAfterCommit = false;
    expect(ordersOf(rep.orgId)).toHaveLength(1); // it WAS saved
    const view = (await tool(rep, "view_draft")).structuredContent as { draft: { submit_unfinished: boolean } };
    expect(view.draft.submit_unfinished).toBe(true);
    // Editing now could make the retry differ from what was saved: refused.
    expect(text(await tool(rep, "add_to_draft", { items: [{ product_id: 6, quantity: 1 }] }))).toContain("did not finish");
    const retry = await tool(rep, "submit_draft");
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent).toMatchObject({ already_saved: true, order_id: ordersOf(rep.orgId)[0]!.order_id });
    expect(text(retry)).toContain("nothing new was created");
    expect(ordersOf(rep.orgId)).toHaveLength(1);
    expect((await tool(rep, "view_draft")).structuredContent).toEqual({ draft: null });
  });

  it("a product removed from the catalog before submit: nothing saved, draft kept and editable", async () => {
    const rep = await newPerson("Rep 7");
    await tool(rep, "add_to_draft", { customer_id: 7, items: [{ product_id: 10, quantity: 1 }, { product_id: 11, quantity: 1 }] });
    fake.removedProducts.add(11);
    const result = await tool(rep, "submit_draft");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("No product with id 11");
    expect(ordersOf(rep.orgId)).toHaveLength(0);
    const view = (await tool(rep, "view_draft")).structuredContent as { draft: { lines: unknown[]; submit_unfinished: boolean } };
    expect(view.draft.lines).toHaveLength(2);
    expect(view.draft.submit_unfinished).toBe(false);
    expect((await tool(rep, "add_to_draft", { items: [{ product_id: 12, quantity: 1 }] })).isError).toBeFalsy();
  });
});

describe("submit_draft and clear_draft at the same moment", () => {
  it("never more than one order, never an inconsistent draft (repeated, simultaneous)", async () => {
    for (let round = 0; round < 4; round++) {
      const rep = await newPerson(`Racer ${round}`);
      await tool(rep, "add_to_draft", { customer_id: 7, items: [{ product_id: 3, quantity: 2 }] });
      const [submit, clear] = await Promise.all([tool(rep, "submit_draft"), tool(rep, "clear_draft")]);
      const orders = ordersOf(rep.orgId);
      expect(orders.length).toBe(submit.isError ? 0 : 1);
      // Whatever the order of events, the draft ends up empty and consistent.
      expect((await tool(rep, "view_draft")).structuredContent).toEqual({ draft: null });
      // If the clear won, the submit found nothing; if the submit won, the clear was refused or came after.
      if (submit.isError) expect(text(submit)).toMatch(/no products|already being submitted/);
      expect(clear.structuredContent === undefined ? text(clear) : "ok").toBeTruthy();
    }
  });
});

// ---------- rate limit ----------
describe(`rate limit: at most ${WRITE_LIMIT} write calls per user per minute`, () => {
  it("25 SIMULTANEOUS add_to_draft calls: exactly 20 succeed, 5 get a recoverable error, no unit lost", async () => {
    const rep = await newPerson("Burst");
    const results = await Promise.all(Array.from({ length: 25 }, () => tool(rep, "add_to_draft", { items: [{ product_id: 1, quantity: 1 }] })));
    const ok = results.filter((r) => !r.isError);
    const limited = results.filter((r) => r.isError && text(r).startsWith("Rate limit reached"));
    expect(ok).toHaveLength(20);
    expect(limited).toHaveLength(5);
    for (const r of limited) expect(text(r)).toMatch(/Wait \d+ second\(s\) \(until \d{4}-\d{2}-\d{2}T/);
    // Exactly the 20 allowed calls reached the draft.
    const view = (await tool(rep, "view_draft")).structuredContent as { draft: { lines: { quantity: number }[] } };
    expect(view.draft.lines).toEqual([{ product_id: 1, product_name: "Product 1", quantity: 20 }]);
  });

  it("EVERY write tool is refused once the limit is used up (and changes nothing); read tools still work", async () => {
    const admin = await newPerson("Limited Admin");
    // Every tool the server marks as not read-only must be in this table, so a
    // new write tool without a rate-limit check fails this test.
    const writeArgs: Record<string, Record<string, unknown>> = {
      update_company_settings: { currency: "PKR" },
      update_company_playbook: { sales_targets: "10 orders a week" },
      invite_member: { email: "nobody@example.test" },
      remove_member: { email: "nobody@example.test" },
      create_order: { customer_id: 7, items: [{ product_id: 1, quantity: 1 }] },
      add_policy_document: { document_id: "returns", title: "Returns", text: "1. Returns within 7 days." },
      add_to_draft: { items: [{ product_id: 1, quantity: 1 }] },
      clear_draft: {},
      submit_draft: {},
      // Step 12: the import producer is a write tool too.
      bulk_import_orders: { csv: "order_date,customer_id,product_id,quantity\n2024-01-05,1,1,1" },
      // Step 13: starting and approving a sales report are write tools too.
      start_sales_report: { year: 2024 },
      approve_report: { run_id: "rpt-00000000-0000-4000-8000-000000000000" },
      // Step 14: generating and cancelling a sales report are write tools too.
      generate_sales_report: { from_month: "2024-01", to_month: "2024-03" },
      cancel_sales_report: { run_id: "rpt-00000000-0000-4000-8000-000000000000" },
      // Step 16: subscribing and unsubscribing a webhook are write tools too.
      subscribe_to_events: { url: "https://example.com/hooks/stockroom", event_type: "all" },
      unsubscribe_from_events: { subscription_id: "00000000-0000-4000-8000-000000000000" },
      // Step 20: starting an upgrade creates a Checkout session, so it is a write tool.
      upgrade_plan: { plan: "pro" },
    };
    const list = await readJsonRpc(await rawRpc("tools/list", {}, undefined, admin.token));
    const writeTools = (list.result?.tools ?? []).filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort();
    expect(writeTools).toEqual(Object.keys(writeArgs).sort());

    for (let i = 0; i < WRITE_LIMIT; i++) expect((await tool(admin, "clear_draft")).isError).toBeFalsy();
    const writesBefore = fake.writes;
    for (const [name, args] of Object.entries(writeArgs)) {
      const result = await tool(admin, name, args);
      expect(result.isError, name).toBe(true);
      expect(text(result), name).toContain("Rate limit reached");
      expect(text(result), name).toContain(`then try ${name} again`);
    }
    expect(fake.writes).toBe(writesBefore); // no write transaction was opened
    expect((await tool(admin, "view_draft")).structuredContent).toEqual({ draft: null });
    expect((await tool(admin, "list_orders", { limit: 1 })).isError).toBeFalsy();
  });

  it("read-only tools do not use the quota: 30 simultaneous reads, then 20 writes still pass", async () => {
    const rep = await newPerson("Reader");
    await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? tool(rep, "view_draft") : tool(rep, "list_orders", { limit: 1 }))));
    const writes = await Promise.all(Array.from({ length: WRITE_LIMIT }, () => tool(rep, "clear_draft")));
    expect(writes.filter((r) => r.isError)).toHaveLength(0);
    expect(text(await tool(rep, "clear_draft"))).toContain("Rate limit reached");
  });

  it("two users in the SAME company have separate counters and separate drafts", async () => {
    const admin = await newPerson("Counter Admin");
    const colleagueUser = await signUp("Counter Colleague");
    await addToCompany(admin.orgId, colleagueUser.userId, "member");
    await setActive(colleagueUser, admin.orgId);
    const colleague = await connect(colleagueUser);
    expect(colleague.orgId).toBe(admin.orgId);
    await tool(admin, "add_to_draft", { items: [{ product_id: 2, quantity: 1 }] });
    await Promise.all(Array.from({ length: WRITE_LIMIT - 1 }, () => tool(admin, "view_draft").then(() => tool(admin, "add_to_draft", { items: [{ product_id: 2, quantity: 1 }] }))));
    expect(text(await tool(admin, "clear_draft"))).toContain("Rate limit reached");
    expect((await tool(colleague, "clear_draft")).isError).toBeFalsy();
    expect((await tool(colleague, "view_draft")).structuredContent).toEqual({ draft: null });
    // The admin's refused clear_draft did not delete their draft.
    const mine = (await tool(admin, "view_draft")).structuredContent as { draft: { lines: { quantity: number }[] } };
    expect(mine.draft.lines[0]!.quantity).toBe(WRITE_LIMIT);
  });

  it("after the minute passes, writes are allowed again", async () => {
    const rep = await newPerson("Patient");
    for (let i = 0; i < WRITE_LIMIT; i++) await tool(rep, "clear_draft");
    expect(text(await tool(rep, "clear_draft"))).toContain("Rate limit reached");
    // Move the stored calls just over a minute into the past (instead of waiting).
    await runInDurableObject(userStateFor(rep), (_i: UserState, state) => {
      const writes = state.storage.kv.get<number[]>("writes")!;
      state.storage.kv.put("writes", writes.map(() => Date.now() - 61_000));
    });
    expect((await tool(rep, "clear_draft")).isError).toBeFalsy();
  });
});

// ---------- tenant isolation ----------
async function addToCompany(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}
async function setActive(user: TestUser, organizationId: string): Promise<void> {
  const response = await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: user.cookie },
    body: JSON.stringify({ organizationId }),
  });
  expect(response.status).toBe(200);
}

describe("tenant isolation: the same user in two companies has two drafts and two limits", () => {
  let inOwn: Person;
  let inOther: Person;
  beforeAll(async () => {
    const owner = await newPerson("Other Company Owner");
    const user = await signUp("Two Companies");
    inOwn = await connect(user); // the user's personal company
    await addToCompany(owner.orgId, user.userId, "member");
    await setActive(user, owner.orgId);
    inOther = await connect(user); // the same user, connected to the other company
  });

  it("same user id, different companies, different objects", () => {
    expect(inOwn.userId).toBe(inOther.userId);
    expect(inOwn.orgId).not.toBe(inOther.orgId);
    expect(userStateFor(inOwn).id.equals(userStateFor(inOther).id)).toBe(false);
  });

  it("a draft built in one company is not visible, submittable or clearable from the other", async () => {
    await tool(inOwn, "add_to_draft", { customer_id: 7, items: [{ product_id: 20, quantity: 4 }] });
    expect((await tool(inOther, "view_draft")).structuredContent).toEqual({ draft: null });
    expect(text(await tool(inOther, "submit_draft"))).toContain("no products");
    expect((await tool(inOther, "clear_draft")).structuredContent).toEqual({ cleared: false });
    const mine = (await tool(inOwn, "view_draft")).structuredContent as { draft: { lines: unknown[] } };
    expect(mine.draft.lines).toEqual([{ product_id: 20, product_name: "Product 20", quantity: 4 }]);
    expect(ordersOf(inOther.orgId)).toHaveLength(0);
  });

  it("using up the limit in one company does not limit the other", async () => {
    for (let i = 0; i < WRITE_LIMIT; i++) await tool(inOther, "clear_draft");
    expect(text(await tool(inOther, "clear_draft"))).toContain("Rate limit reached");
    expect((await tool(inOwn, "clear_draft")).isError).toBeFalsy();
  });

  it("a tool argument naming a user or company is refused before any object is touched", async () => {
    for (const key of ["user_id", "userId", "org_id", "company_id", "tenant"]) {
      const response = await readJsonRpc(
        await rawRpc("tools/call", { name: "add_to_draft", arguments: { [key]: inOwn.userId, items: [{ product_id: 1, quantity: 1 }] } }, "add_to_draft", inOther.token),
      );
      expect(response.error?.code, key).toBe(-32602);
    }
    expect((await tool(inOther, "view_draft")).structuredContent).toEqual({ draft: null });
  });
});
