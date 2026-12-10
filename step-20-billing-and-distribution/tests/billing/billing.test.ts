// Step 20: the billing attack tests, in the real Workers runtime. Real OAuth
// tokens, the real plan gate, the real UsageMeter Durable Object and the real
// webhook rules. Billing rows are in the in-memory store (BILLING_STORE=test);
// the Neon SQL and row-level security of migration 0016 are NOT covered here.
// Stripe is never called: the one Checkout request is intercepted.
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import migrationSql from "../../db/migrations/0016_billing.sql?raw";
import wranglerText from "../../wrangler.jsonc?raw";
import { meteredCalls } from "../../src/billing/gate";
import { memoryBillingStore, memoryCompany, resetMemoryBilling, setMemoryPlan } from "../../src/billing/memory-store";
import { billingPeriod, PLAN_CANCELLED_REASON, PLAN_IDS, PLANS } from "../../src/billing/plans";
import { verifyStripeSignature } from "../../src/billing/stripe";
import { meterFor } from "../../src/billing/usage-client";
import { handleStripeWebhook } from "../../src/billing/webhook";
import type { TenantDb } from "../../src/db";
import { EVENTS_DLQ, EVENTS_QUEUE } from "../../src/events/worker-deps";
import { protectMcp } from "../../src/identity";
import { handleImportMessage } from "../../src/imports/consumer";
import { buildImportMessages } from "../../src/imports/messages";
import { createImport } from "../../src/imports/store";
import { consumerDeps, ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "../../src/imports/worker-deps";
import { createServer } from "../../src/server";
import type { TenantContext } from "../../src/tenant";
import { rawRpc, readJsonRpc, setMcpFetcher, type ToolResult } from "../../test/helpers";
import { accessTokenFor, BASE, decodeJwt, send, signUp, type TestUser } from "../../test/oauth";
import { FakeImportDb } from "../imports/fake-import-db";

// No billing tool touches the sales database.
const noDb: TenantDb = {
  read: async () => {
    throw new Error("billing tests must not read the sales database");
  },
  write: async () => {
    throw new Error("billing tests must not write the sales database");
  },
};
const handler = createMcpHandler((request) => createServer(request, () => noDb));

type Person = { user: TestUser; token: string; orgId: string; userId: string };

async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  const { payload } = decodeJwt(token);
  return { user, token, orgId: String(payload.org_id), userId: String(payload.sub) };
}
const newAdmin = async (name: string) => connect(await signUp(name));

async function newMemberOf(orgId: string, name: string): Promise<Person> {
  const user = await signUp(name);
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, user.userId, "member", new Date().toISOString())
    .run();
  await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: user.cookie },
    body: JSON.stringify({ organizationId: orgId }),
  });
  return connect(user);
}

const ctxOf = (p: Person): TenantContext => ({
  orgId: p.orgId,
  userId: p.userId,
  role: "admin",
  tier: "shared",
  databaseBinding: null,
  requestId: "req-billing-test",
});

async function tool(
  person: Person,
  name: string,
  args: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = {},
): Promise<ToolResult> {
  const response = await rawRpc("tools/call", { name, arguments: args, ...extra }, name, person.token, capabilities);
  const body = await readJsonRpc(response);
  if (!body.result) throw new Error(JSON.stringify(body.error));
  return body.result;
}
const text = (r: ToolResult) => r.content?.[0]?.text ?? "";
const usedBy = (p: Person) => meterFor(p).usage(billingPeriod(new Date()));

// ---------- Stripe fixtures ----------
const WEBHOOK_SECRET = "whsec_test_only_not_a_real_secret";
const PRICES = { pro: "price_test_pro", team: "price_test_team" };

async function sign(body: string, timestamp = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${hex}`;
}

const stripeEvent = (id: string, type: string, created: number, object: Record<string, unknown>) =>
  JSON.stringify({ id, type, created, data: { object } });

async function deliver(body: string) {
  return handleStripeWebhook({
    rawBody: body,
    signatureHeader: await sign(body),
    webhookSecret: WEBHOOK_SECRET,
    prices: PRICES,
    store: memoryBillingStore,
  });
}

beforeAll(() => setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo }))));
afterAll(() => setMcpFetcher(undefined));
beforeEach(() => resetMemoryBilling());
afterEach(() => vi.restoreAllMocks());

describe("plans and config", () => {
  it("migration 0016 seeds exactly the plans in plans.ts", () => {
    for (const id of PLAN_IDS) {
      const row = new RegExp(`\\('${id}',\\s*'${PLANS[id].name}',\\s*${PLANS[id].monthlyToolCalls},\\s*${PLANS[id].priceUsdMonthly}\\)`);
      expect(migrationSql, id).toMatch(row);
    }
  });

  it("the queue names in code are the queues in wrangler.jsonc", () => {
    for (const name of [ORDER_IMPORTS_QUEUE, ORDER_IMPORTS_DLQ, EVENTS_QUEUE, EVENTS_DLQ]) {
      expect(wranglerText, name).toContain(`"${name}"`);
    }
  });

  it("only tools/call is metered, and get_my_plan and upgrade_plan are free", () => {
    const call = (name: string, id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name } });
    expect(meteredCalls({ method: "tools/list" }).count).toBe(0);
    expect(meteredCalls(call("get_my_plan", 1)).count).toBe(0);
    expect(meteredCalls(call("upgrade_plan", 1)).count).toBe(0);
    expect(meteredCalls([call("list_orders", 1), call("get_my_plan", 2), call("create_order", 3)])).toMatchObject({ count: 2, ids: [1, 3] });
  });
});

describe("attack 1: only an admin may start an upgrade", () => {
  it("a member is refused, no Checkout session is requested", async () => {
    const admin = await newAdmin("Upgrade Admin");
    const member = await newMemberOf(admin.orgId, "Upgrade Member");
    expect(member.orgId).toBe(admin.orgId);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await tool(member, "upgrade_plan", { plan: "pro" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("only for company admins");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("attacks 2, 3, 4 and 8: the webhook", () => {
  it("2: a session recorded for company A changes only A, even when metadata names B", async () => {
    const a = await newAdmin("Webhook A");
    const b = await newAdmin("Webhook B");
    await memoryBillingStore.recordCheckout(ctxOf(a), "pro", "cs_test_a");
    const result = await deliver(
      stripeEvent("evt_1", "checkout.session.completed", 100, {
        id: "cs_test_a",
        subscription: "sub_a",
        customer: "cus_a",
        metadata: { orgId: b.orgId, org_id: b.orgId, plan: "team" },
        client_reference_id: b.orgId,
      }),
    );
    expect(result.applied).toBe("applied");
    expect(memoryCompany(a.orgId)?.planId).toBe("pro"); // the plan we recorded, not the "team" in metadata
    expect(memoryCompany(b.orgId)).toBeNull();
  });

  it("2b: a session the server never recorded changes nothing", async () => {
    const result = await deliver(stripeEvent("evt_x", "checkout.session.completed", 100, { id: "cs_unknown" }));
    expect(result.status).toBe(200);
    expect(result.applied).toBeUndefined();
  });

  it("3: the same event delivered twice changes the plan once", async () => {
    const a = await newAdmin("Twice");
    await memoryBillingStore.recordCheckout(ctxOf(a), "pro", "cs_twice");
    const body = stripeEvent("evt_dup", "checkout.session.completed", 100, { id: "cs_twice", subscription: "sub_twice" });
    expect((await deliver(body)).applied).toBe("applied");
    expect((await deliver(body)).applied).toBe("duplicate");
    expect(memoryCompany(a.orgId)?.planId).toBe("pro");
  });

  it("4: an older event arriving after a cancellation does not bring the plan back", async () => {
    const a = await newAdmin("Stale");
    await memoryBillingStore.recordCheckout(ctxOf(a), "pro", "cs_stale");
    await deliver(stripeEvent("evt_c", "checkout.session.completed", 100, { id: "cs_stale", subscription: "sub_stale" }));
    await deliver(stripeEvent("evt_del", "customer.subscription.deleted", 300, { id: "sub_stale", status: "canceled" }));
    const older = await deliver(
      stripeEvent("evt_old", "customer.subscription.updated", 200, {
        id: "sub_stale",
        status: "active",
        items: { data: [{ price: { id: PRICES.team } }] },
      }),
    );
    expect(older.applied).toBe("stale");
    expect(memoryCompany(a.orgId)?.planId).toBe("free");
  });

  it("8: a wrong secret, a changed body, an old timestamp or no header is rejected", async () => {
    const body = stripeEvent("evt_sig", "checkout.session.completed", 100, { id: "cs_sig" });
    const now = Math.floor(Date.now() / 1000);
    expect(await verifyStripeSignature(body, await sign(body), WEBHOOK_SECRET)).toBe(true);
    expect(await verifyStripeSignature(body, await sign(body, now, "whsec_wrong"), WEBHOOK_SECRET)).toBe(false);
    expect(await verifyStripeSignature(`${body} `, await sign(body), WEBHOOK_SECRET)).toBe(false);
    expect(await verifyStripeSignature(body, await sign(body, now - 3600), WEBHOOK_SECRET)).toBe(false);
    expect(await verifyStripeSignature(body, null, WEBHOOK_SECRET)).toBe(false);
  });

  it("8b: the deployed route answers 400 to a bad signature and 200 to a good one", async () => {
    const body = stripeEvent("evt_route", "invoice.paid", 100, { id: "in_1" });
    const post = async (signature: string) =>
      send("/stripe/webhook", { method: "POST", headers: { "stripe-signature": signature }, body });
    expect((await post("t=1,v1=00")).status).toBe(400);
    expect((await post(await sign(body))).status).toBe(200);
    expect((await send("/stripe/webhook")).status).toBe(405);
  });
});

describe("attacks 5 and 7: the usage limit", () => {
  it("5: twenty calls at once with five left run exactly five, and refused calls are not counted", async () => {
    const a = await newAdmin("Burst");
    const limit = PLANS.free.monthlyToolCalls;
    await meterFor(a).reserve(limit, billingPeriod(new Date()), limit - 5);
    const results = await Promise.all(Array.from({ length: 20 }, () => tool(a, "list_my_companies")));
    const refused = results.filter((r) => r.isError);
    expect(results.length - refused.length).toBe(5);
    expect(refused).toHaveLength(15);
    for (const r of refused) expect(text(r)).toContain("Monthly limit reached");
    expect(await usedBy(a)).toBe(limit);

    // At the limit the company can still see its plan.
    const mine = await tool(a, "get_my_plan");
    expect(mine.isError).toBeFalsy();
    expect(mine.structuredContent).toMatchObject({ plan_id: "free", used: limit, remaining: 0 });
    expect(await usedBy(a)).toBe(limit);
  });

  it("7: one company's usage never counts against another's", async () => {
    const a = await newAdmin("Full Company");
    const b = await newAdmin("Quiet Company");
    const limit = PLANS.free.monthlyToolCalls;
    await meterFor(a).reserve(limit, billingPeriod(new Date()), limit);
    expect((await tool(a, "list_my_companies")).isError).toBe(true);
    expect((await tool(b, "list_my_companies")).isError).toBeFalsy();
    expect(await usedBy(b)).toBe(1);
  });

  it("a paid plan raises the limit on the very next call", async () => {
    const a = await newAdmin("Upgraded");
    await meterFor(a).reserve(PLANS.free.monthlyToolCalls, billingPeriod(new Date()), PLANS.free.monthlyToolCalls);
    setMemoryPlan(a.orgId, "pro");
    expect((await tool(a, "list_my_companies")).isError).toBeFalsy();
  });
});

describe("attack 6: a cancellation stops work that is already queued", () => {
  it("the queued import batch writes no order after the plan is cancelled", async () => {
    const a = await newAdmin("Cancel Import");
    await memoryBillingStore.recordCheckout(ctxOf(a), "pro", "cs_cancel");
    await deliver(stripeEvent("evt_buy", "checkout.session.completed", 100, { id: "cs_cancel", subscription: "sub_cancel" }));

    const fake = new FakeImportDb();
    fake.company(a.orgId).customers.add(105);
    fake.company(a.orgId).products.add(131);
    const importId = crypto.randomUUID();
    const rows = [{ n: 1, f: ["2024-03-01", "105", "131", "1"] }];
    const queuedAt = Math.floor(Date.now() / 1000);
    const [m] = buildImportMessages({ orgId: a.orgId, userId: a.userId, requestId: "req-cancel", queuedAt }, importId, rows);
    await fake.dbFor(a).write((q) => createImport(q, { orgId: a.orgId, importId, userId: a.userId, totalRows: 1, batchCount: 1 }));

    // Cancelled while the batch waits in the queue.
    await deliver(stripeEvent("evt_end", "customer.subscription.deleted", queuedAt + 1, { id: "sub_cancel", status: "canceled" }));

    const message = { id: "m1", timestamp: new Date(), body: m, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await handleImportMessage(message as unknown as Message<unknown>, {
      ...consumerDeps(env),
      dbFor: fake.dbFor,
      today: () => "2026-12-10",
      faultInjection: "off",
    });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(fake.company(a.orgId).orders.size).toBe(0);
    expect(JSON.stringify([...fake.company(a.orgId).rows.values()])).toContain(PLAN_CANCELLED_REASON);
  });
});

describe("attack 9: the upgrade state is sealed", () => {
  const URL_CAPABLE = { elicitation: { url: {} } };

  function fakeStripe() {
    let n = 0;
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (!String(input).startsWith("https://api.stripe.com/")) throw new Error("unexpected network call in a test");
      n += 1;
      return Response.json({ id: `cs_test_${n}`, url: `https://checkout.stripe.com/c/pay/cs_test_${n}` });
    });
  }

  it("asks for a URL-mode elicitation, and the plan does not change by itself", async () => {
    const a = await newAdmin("Url Admin");
    const stripe = fakeStripe();
    const first = await tool(a, "upgrade_plan", { plan: "pro" }, {}, URL_CAPABLE);
    expect(first.resultType).toBe("input_required");
    expect(first.inputRequests?.checkout?.params).toMatchObject({ mode: "url", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    expect(memoryCompany(a.orgId)).toBeNull();

    const retry = await tool(
      a,
      "upgrade_plan",
      { plan: "pro" },
      { requestState: first.requestState, inputResponses: { checkout: { action: "accept" } } },
      URL_CAPABLE,
    );
    expect(retry.isError).toBeFalsy();
    expect(stripe).toHaveBeenCalledOnce();
    expect(memoryCompany(a.orgId)).toBeNull();
  });

  it("refuses a changed state, changed arguments and another company's state", async () => {
    const a = await newAdmin("Sealed A");
    const b = await newAdmin("Sealed B");
    fakeStripe();
    const first = await tool(a, "upgrade_plan", { plan: "pro" }, {}, URL_CAPABLE);
    const state = String(first.requestState);
    const flipped = state.slice(0, -4) + (state.endsWith("AAAA") ? "BBBB" : "AAAA");
    const attempts: [Person, Record<string, unknown>, string][] = [
      [a, { plan: "pro" }, flipped],
      [a, { plan: "team" }, state],
      [b, { plan: "pro" }, state],
    ];
    for (const [who, args, requestState] of attempts) {
      const response = await rawRpc(
        "tools/call",
        { name: "upgrade_plan", arguments: args, requestState, inputResponses: { checkout: { action: "accept" } } },
        "upgrade_plan",
        who.token,
        URL_CAPABLE,
      );
      const body = await readJsonRpc(response);
      expect(body.error !== undefined || body.result?.isError === true).toBe(true);
    }
  });

  it("falls back to a plain link for a client without URL elicitation", async () => {
    const a = await newAdmin("Link Admin");
    fakeStripe();
    const result = await tool(a, "upgrade_plan", { plan: "team" });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("https://checkout.stripe.com/c/pay/cs_test_1");
  });
});

describe("attack 10: arguments cannot choose a company or a plan", () => {
  it("a company id in the arguments is refused before any tool runs, and is not counted", async () => {
    const a = await newAdmin("Args A");
    const b = await newAdmin("Args B");
    const response = await rawRpc("tools/call", { name: "get_my_plan", arguments: { org_id: b.orgId } }, "get_my_plan", a.token);
    const body = await readJsonRpc(response);
    expect(body.error?.message).toContain("is not allowed");
    expect(await usedBy(a)).toBe(0);
  });

  it("an extra plan or limit argument is rejected and changes nothing", async () => {
    const a = await newAdmin("Args Plan");
    const response = await rawRpc("tools/call", { name: "get_my_plan", arguments: { plan: "team" } }, "get_my_plan", a.token);
    const body = await readJsonRpc(response);
    expect(body.error !== undefined || body.result?.isError === true).toBe(true);
    expect((await tool(a, "get_my_plan")).structuredContent).toMatchObject({ plan_id: "free", monthly_limit: 300 });
  });
});

describe("cost confirmation: a large import asks first, and each yes works once", () => {
  const FORM_CAPABLE = { elicitation: { form: {} } };
  // 400 rows cost 40 calls: 13% of the Free plan's 300, above the 10% line.
  const csv = `order_date,customer_id,product_id,quantity\n${"2024-01-05,1,1,1\n".repeat(400)}`;
  const confirmWith = (requestState: string | undefined) => ({
    requestState,
    inputResponses: { confirm: { action: "accept", content: { confirmation: "bulk_import_orders" } } },
  });

  it("states the cost, runs nothing before the yes, and refuses a replayed yes", async () => {
    const a = await newAdmin("Cost Form");
    const first = await tool(a, "bulk_import_orders", { csv }, {}, FORM_CAPABLE);
    expect(first.resultType).toBe("input_required");
    expect(JSON.stringify(first.inputRequests)).toContain("about 40 of your company's 300");
    expect(await usedBy(a)).toBe(1); // only the call itself

    // After the yes the cost is charged. This test has no sales database, so the
    // import itself then reports that it could not start.
    const yes = await tool(a, "bulk_import_orders", { csv }, confirmWith(first.requestState), FORM_CAPABLE);
    expect(text(yes)).toContain("could not be started");
    expect(await usedBy(a)).toBe(41);

    const replay = await tool(a, "bulk_import_orders", { csv }, confirmWith(first.requestState), FORM_CAPABLE);
    expect(replay.isError).toBe(true);
    expect(text(replay)).toContain("already used");
    expect(await usedBy(a)).toBe(42); // the replay cost one call, not forty
  });

  it("refuses another company's yes and uses the two-call fallback without a form", async () => {
    const a = await newAdmin("Cost A");
    const b = await newAdmin("Cost B");
    const first = await tool(a, "bulk_import_orders", { csv }, {}, FORM_CAPABLE);
    const stolen = await tool(b, "bulk_import_orders", { csv }, confirmWith(first.requestState), FORM_CAPABLE);
    expect(stolen.isError).toBe(true);
    expect(await usedBy(b)).toBe(1);

    const asked = await tool(b, "bulk_import_orders", { csv });
    expect(text(asked)).toContain("confirmation_token");
    expect(await usedBy(b)).toBe(2);
  });

  it("a small import needs no confirmation", async () => {
    const a = await newAdmin("Cost Small");
    const small = await tool(a, "bulk_import_orders", { csv: "order_date,customer_id,product_id,quantity\n2024-01-05,1,1,1" });
    expect(text(small)).not.toContain("confirmation_token");
    expect(await usedBy(a)).toBe(1);
  });
});

describe("ChatGPT listing mode: limits stay, upgrade promotion goes", () => {
  const vars = env as unknown as { UPGRADE_PROMOTION: string };
  afterEach(() => {
    vars.UPGRADE_PROMOTION = "on";
  });

  it("hides upgrade_plan and every upgrade or checkout mention, and still enforces the limit", async () => {
    vars.UPGRADE_PROMOTION = "off";
    const a = await newAdmin("Listing");
    const list = await readJsonRpc(await rawRpc("tools/list", {}, undefined, a.token));
    const names = (list.result?.tools ?? []).map((t) => t.name);
    expect(names).toContain("get_my_plan");
    expect(names).not.toContain("upgrade_plan");

    await meterFor(a).reserve(PLANS.free.monthlyToolCalls, billingPeriod(new Date()), PLANS.free.monthlyToolCalls);
    const refused = await tool(a, "list_my_companies");
    expect(refused.isError).toBe(true);
    expect(text(refused)).not.toMatch(/upgrade|checkout|stripe/i);
    const mine = await tool(a, "get_my_plan");
    expect(mine.structuredContent).toMatchObject({ upgrade: { available: false, how: null } });
    expect(text(mine)).not.toMatch(/upgrade|checkout|stripe/i);
  });

  it("with promotion on, the limit message names the upgrade route", async () => {
    const a = await newAdmin("Promotion On");
    await meterFor(a).reserve(PLANS.free.monthlyToolCalls, billingPeriod(new Date()), PLANS.free.monthlyToolCalls);
    expect(text(await tool(a, "list_my_companies"))).toContain("upgrade_plan");
  });
});

describe("payment edges", () => {
  it("an unpaid Checkout grants nothing; the later async success does", async () => {
    const a = await newAdmin("Unpaid");
    await memoryBillingStore.recordCheckout(ctxOf(a), "pro", "cs_unpaid");
    await deliver(stripeEvent("evt_u1", "checkout.session.completed", 100, { id: "cs_unpaid", payment_status: "unpaid" }));
    expect(memoryCompany(a.orgId)).toBeNull();
    await deliver(stripeEvent("evt_u2", "checkout.session.async_payment_succeeded", 110, { id: "cs_unpaid", payment_status: "paid" }));
    expect(memoryCompany(a.orgId)?.planId).toBe("pro");
  });

  it("a company with a paid plan cannot start a second subscription", async () => {
    const a = await newAdmin("Already Pro");
    setMemoryPlan(a.orgId, "pro");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await tool(a, "upgrade_plan", { plan: "team" });
    expect(text(result)).toContain("already has a Pro subscription");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("declining the Checkout link is reported as not opened", async () => {
    const a = await newAdmin("Decline");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "cs_d", url: "https://checkout.stripe.com/c/pay/cs_d" }));
    const caps = { elicitation: { url: {} } };
    const first = await tool(a, "upgrade_plan", { plan: "pro" }, {}, caps);
    const declined = await tool(a, "upgrade_plan", { plan: "pro" }, { requestState: first.requestState, inputResponses: { checkout: { action: "decline" } } }, caps);
    expect(declined.isError).toBe(true);
    expect(text(declined)).toContain("was not opened");
  });

  it("Stripe's return pages exist and change nothing", async () => {
    for (const path of ["/billing/done", "/billing/cancelled"]) {
      const response = await send(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
    }
  });
});
