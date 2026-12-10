// Step 12: bulk_import_orders and get_import_status over REAL MCP, behind the
// real token check, with a fake queue and the in-memory import database.
// Proves: the producer answers at once with an import id, cuts rows into
// messages of 50 with the token's tenant envelope, refuses bad files and
// members, records batches it could not queue, and get_import_status shows
// only the caller's own imports (never another company's).
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleImportMessage } from "../../src/imports/consumer";
import type { ImportMessage } from "../../src/imports/messages";
import { UNQUEUED_REASON } from "../../src/imports/tools";
import { setMemoryPlan } from "../../src/billing/memory-store";
import { consumerDeps } from "../../src/imports/worker-deps";
import { protectMcp } from "../../src/identity";
import { createServer } from "../../src/server";
import { callTool, rpc, setMcpFetcher, setToken, testScope } from "../../test/helpers";
import { accessTokenFor, decodeJwt, signUp } from "../../test/oauth";
import { FakeImportDb } from "./fake-import-db";

const HEADER = "order_date,customer_id,product_id,quantity";
let fake: FakeImportDb;
let sent: ImportMessage[][];
let failSends: Set<number>;
let sendCalls: number;
let aliceToken: string;
let bilalToken: string;

const handler = createMcpHandler((ctx) =>
  createServer(ctx, fake.dbFor, undefined, async (messages) => {
    sendCalls += 1;
    if (failSends.has(sendCalls)) throw new Error("queue unavailable");
    sent.push(JSON.parse(JSON.stringify(messages)));
  }),
);

const csvOf = (n: number, bad: Record<number, string> = {}) =>
  `${HEADER}\n${Array.from({ length: n }, (_, i) => bad[i + 1] ?? `2024-05-0${1 + (i % 9)},105,131,${1 + (i % 4)}`).join("\n")}`;
const text = (r: { content?: { text?: string }[] }) => r.content?.[0]?.text ?? "";

beforeAll(async () => {
  setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
  aliceToken = await accessTokenFor(await signUp("Alice Bulk"));
  bilalToken = await accessTokenFor(await signUp("Bilal Bulk"));
});
afterAll(() => setMcpFetcher(undefined));

beforeEach(() => {
  fake = new FakeImportDb();
  sent = [];
  failSends = new Set();
  sendCalls = 0;
  setToken(aliceToken);
  for (const token of [aliceToken, bilalToken]) {
    const c = fake.company(String(decodeJwt(token).payload.org_id));
    c.customers.add(105);
    c.products.add(131);
  }
});

describe("tools/list", () => {
  it("lists both tools with their schemas and annotations", async () => {
    const { result } = await rpc("tools/list", {});
    const tools = (result as { tools: { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] }; annotations: Record<string, unknown> }[] }).tools;
    const bulk = tools.find((t) => t.name === "bulk_import_orders")!;
    const status = tools.find((t) => t.name === "get_import_status")!;
    // Step 20 adds the optional confirmation_token for the cost confirmation's two-call fallback.
    expect(Object.keys(bulk.inputSchema.properties)).toEqual(["csv", "confirmation_token"]);
    expect(bulk.inputSchema.required).toEqual(["csv"]);
    expect(bulk.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(Object.keys(status.inputSchema.properties)).toEqual(["import_id"]);
    expect(status.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
  });
});

describe("bulk_import_orders (producer)", () => {
  it("records the import, queues batches of 50 with the token's envelope, and answers at once", async () => {
    const result = await callTool("bulk_import_orders", { csv: csvOf(120) });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as { import_id: string; status: string; total_rows: number; batches: number; queued_batches: number; unqueued_rows: number };
    expect(out).toMatchObject({ status: "queued", total_rows: 120, batches: 3, queued_batches: 3, unqueued_rows: 0 });
    expect(text(result)).toContain(`import_id ${out.import_id}`);
    const messages = sent.flat();
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    const { orgId, userId } = testScope();
    for (const m of messages) {
      expect(m.importId).toBe(out.import_id);
      expect(m.envelope.orgId).toBe(orgId);
      expect(m.envelope.userId).toBe(userId);
      expect(m.envelope.requestId).toMatch(/^[0-9a-f-]{36}$/);
    }
    // Nothing was imported yet: the tool never waits for the inserts.
    expect(fake.company(orgId).imports.get(out.import_id)).toMatchObject({ status: "queued", total_rows: 120, batch_count: 3, created_by: userId });
    expect(fake.company(orgId).orders.size).toBe(0);
  });

  it.each([
    ["no header", "2024-05-01,105,131,1"],
    ["wrong header", "date,cust,prod,qty\n2024-05-01,105,131,1"],
    ["header only", HEADER],
  ])("refuses a bad file (%s): no import, nothing queued", async (_name, csv) => {
    const result = await callTool("bulk_import_orders", { csv });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Nothing was imported.");
    expect(sent).toEqual([]);
    expect(fake.company(testScope().orgId).imports.size).toBe(0);
  });

  it("refuses an oversized CSV at the schema", async () => {
    const result = await rpc("tools/call", { name: "bulk_import_orders", arguments: { csv: "x".repeat(200_001) } }, "bulk_import_orders");
    expect(result.error ?? (result.result as { isError?: boolean }).isError).toBeTruthy();
    expect(sent).toEqual([]);
  });

  it("records rows of batches that could not be queued as failed (partial enqueue failure)", async () => {
    failSends.add(2); // 520 rows = 11 messages = sends of 10 and 1; the second fails
    // Step 20: on Pro, 520 rows (52 calls) is far below the share that asks for confirmation.
    setMemoryPlan(testScope().orgId, "pro");
    const result = await callTool("bulk_import_orders", { csv: csvOf(520) });
    const out = result.structuredContent as { import_id: string; queued_batches: number; unqueued_rows: number; status: string };
    expect(out).toMatchObject({ queued_batches: 10, unqueued_rows: 20, status: "processing" });
    const c = fake.company(testScope().orgId);
    const failed = [...c.rows.entries()].filter(([k]) => k.startsWith(out.import_id));
    expect(failed).toHaveLength(20);
    expect(failed.every(([, v]) => v.reason === UNQUEUED_REASON)).toBe(true);
  });

  it("a total enqueue failure leaves a FINISHED, failed import (never stuck)", async () => {
    failSends.add(1);
    const result = await callTool("bulk_import_orders", { csv: csvOf(5) });
    const out = result.structuredContent as { import_id: string; status: string; queued_batches: number };
    expect(out).toMatchObject({ status: "failed", queued_batches: 0 });
    expect(text(result)).toContain("could not be queued");
  });

  it("refuses a member (403) and an org_id argument", async () => {
    const { orgId, userId } = testScope();
    const original = await env.AUTH_DB.prepare(`SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).first<{ role: string }>();
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).run();
    try {
      const result = await callTool("bulk_import_orders", { csv: csvOf(1) });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("Forbidden (403)");
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?`).bind(original!.role, orgId, userId).run();
    }
    const forged = await rpc("tools/call", { name: "bulk_import_orders", arguments: { csv: csvOf(1), org_id: "someone-else" } }, "bulk_import_orders");
    expect(JSON.stringify(forged)).toContain("org_id");
    expect(sent).toEqual([]);
  });
});

describe("get_import_status", () => {
  async function importAndConsume(csv: string): Promise<string> {
    const result = await callTool("bulk_import_orders", { csv });
    const id = (result.structuredContent as { import_id: string }).import_id;
    const deps = { ...consumerDeps(env), dbFor: fake.dbFor, today: () => "2026-12-03", faultInjection: "off" };
    for (const m of sent.flat()) {
      const msg = { id: "m", timestamp: new Date(), attempts: 1, body: m, ack: () => {}, retry: () => {} } as unknown as Message<unknown>;
      await handleImportMessage(msg, deps);
    }
    sent = [];
    return id;
  }

  it("follows an import end to end: progress, counts and failed rows with reasons", async () => {
    const queued = await callTool("bulk_import_orders", { csv: csvOf(3) });
    const id = (queued.structuredContent as { import_id: string }).import_id;
    const before = await callTool("get_import_status", { import_id: id });
    expect(before.structuredContent).toMatchObject({ status: "queued", finished: false, processed_rows: 0, total_rows: 3 });
    sent = [];
    const done = await importAndConsume(csvOf(6, { 2: "2024-05-01,,131,1", 5: "2024-05-01,105,131,abc" }));
    const status = await callTool("get_import_status", { import_id: done });
    expect(status.structuredContent).toMatchObject({
      status: "completed_with_errors",
      finished: true,
      total_rows: 6,
      processed_rows: 6,
      succeeded_rows: 4,
      failed_rows: 2,
      refused_rows: 0,
      more_failures: false,
      failures: [
        { row: 2, outcome: "failed", reason: "Missing customer_id." },
        { row: 5, outcome: "failed", reason: "quantity must be a whole number from 1 to 10000." },
      ],
    });
    expect(text(status)).toContain("row 2 (failed): Missing customer_id.");
  });

  it("lists at most 20 failures and says there are more", async () => {
    const bad = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 1, "2024-05-01,105,131,0"]));
    const id = await importAndConsume(csvOf(40, bad));
    const status = await callTool("get_import_status", { import_id: id });
    const out = status.structuredContent as { failures: unknown[]; more_failures: boolean; failed_rows: number };
    expect(out.failures).toHaveLength(20);
    expect(out.more_failures).toBe(true);
    expect(out.failed_rows).toBe(30);
  });

  it("another company cannot see the import; an unknown id gets the same answer", async () => {
    const id = await importAndConsume(csvOf(2));
    setToken(bilalToken);
    const other = await callTool("get_import_status", { import_id: id });
    expect(other.isError).toBe(true);
    expect(text(other)).toContain("No import with id");
    const unknown = await callTool("get_import_status", { import_id: crypto.randomUUID() });
    expect(text(unknown).replace(/[0-9a-f-]{36}/, "ID")).toBe(text(other).replace(/[0-9a-f-]{36}/, "ID"));
    expect(fake.opened.filter((o) => o === String(decodeJwt(bilalToken).payload.org_id)).length).toBeGreaterThan(0);
  });

  it("refuses an id that is not a UUID at the schema", async () => {
    const result = await rpc("tools/call", { name: "get_import_status", arguments: { import_id: "1; DROP TABLE imports" } }, "get_import_status");
    expect(result.error ?? (result.result as { isError?: boolean }).isError).toBeTruthy();
  });
});
