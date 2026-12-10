// Step 12: the queue consumers in the real Workers runtime, with the REAL
// authority check (resolveTenant on the step's D1 `member` table) and an
// in-memory import database (fake-import-db.ts). Proves:
// - valid rows become orders, bad rows are recorded with a reason;
// - a redelivered or concurrently delivered message creates no duplicate and
//   does not inflate the counters (at-least-once delivery);
// - a transient failure retries with a delay, a permanent one is recorded;
// - the dead-letter consumer marks rows failed, also when delivered twice;
// - a removed or demoted user's remaining batches are REFUSED, not written;
// - a forged envelope can never touch another company's import.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import {
  DEAD_LETTER_REASON,
  NOT_AN_ADMIN_REASON,
  NOT_A_MEMBER_REASON,
  PERMANENT_ERROR_REASON,
  handleDeadLetterMessage,
  handleImportMessage,
  isTransient,
  retryDelaySeconds,
  type ConsumerDeps,
} from "../../src/imports/consumer";
import { buildImportMessages, type ImportMessage } from "../../src/imports/messages";
import { createImport } from "../../src/imports/store";
import { consumerDeps } from "../../src/imports/worker-deps";
import { accessTokenFor, decodeJwt, signUp } from "../../test/oauth";
import { FakeImportDb } from "./fake-import-db";

type Person = { orgId: string; userId: string };
let alice: Person;
let bilal: Person;
let fake: FakeImportDb;
let deps: ConsumerDeps;

async function person(name: string): Promise<Person> {
  const user = await signUp(name);
  return { orgId: String(decodeJwt(await accessTokenFor(user)).payload.org_id), userId: user.userId };
}

function message(body: unknown, attempts = 1) {
  return { id: crypto.randomUUID(), timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() } as unknown as Message<unknown> & {
    ack: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
  };
}

/** Creates an import for `who` in the fake DB and returns its messages. */
async function startImport(who: Person, fields: string[][]): Promise<ImportMessage[]> {
  const importId = crypto.randomUUID();
  const rows = fields.map((f, i) => ({ n: i + 1, f }));
  const messages = buildImportMessages({ orgId: who.orgId, userId: who.userId, requestId: "req-test" }, importId, rows);
  await fake.dbFor(who).write((q) => createImport(q, { orgId: who.orgId, importId, userId: who.userId, totalRows: rows.length, batchCount: messages.length }));
  return messages;
}

const good = (i: number) => ["2024-03-01", "105", String(131 + (i % 2)), String(1 + (i % 5))];
const imp = (m: ImportMessage) => fake.company(m.envelope.orgId).imports.get(m.importId)!;
const rowsOf = (m: ImportMessage) => [...fake.company(m.envelope.orgId).rows.entries()].filter(([k]) => k.startsWith(`${m.importId}:`));
const ordersOf = (m: ImportMessage) => [...fake.company(m.envelope.orgId).orders.keys()].filter((k) => k.includes(m.importId.replace(/-/g, "").toUpperCase()));

beforeAll(async () => {
  alice = await person("Alice Importer");
  bilal = await person("Bilal Importer");
});

beforeEach(() => {
  fake = new FakeImportDb();
  for (const p of [alice, bilal]) {
    const c = fake.company(p.orgId);
    c.customers.add(105);
    c.products.add(131).add(132);
  }
  deps = { ...consumerDeps(env), dbFor: fake.dbFor, today: () => "2026-12-03", faultInjection: "off" };
});

describe("main queue: importing a batch", () => {
  it("inserts valid rows, records bad rows with reasons, and finishes with errors", async () => {
    const fields = [good(0), ["2024-03-01", "", "131", "2"], ["2024-03-01", "105", "131", "many"], ["2024-03-01", "999", "131", "1"], ["2024-03-01", "105", "777", "1"], good(5)];
    const [m] = await startImport(alice, fields);
    const msg = message(m);
    await handleImportMessage(msg, deps);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(ordersOf(m)).toHaveLength(2);
    expect(imp(m)).toMatchObject({ status: "completed_with_errors", succeeded_rows: 2, failed_rows: 4, refused_rows: 0 });
    expect(imp(m).finished_at).not.toBeNull();
    const reasons = Object.fromEntries(rowsOf(m).map(([k, v]) => [Number(k.split(":")[1]), v.reason]));
    expect(reasons[2]).toBe("Missing customer_id.");
    expect(reasons[3]).toContain("quantity must be");
    expect(reasons[4]).toBe("No customer with id 999 in your company.");
    expect(reasons[5]).toBe("No product with id 777 in your company.");
    // Every company id given to the database is the envelope's company.
    expect(new Set(fake.opened)).toEqual(new Set([alice.orgId]));
  });

  it("processes several batches; the status is 'processing' until the last one", async () => {
    const messages = await startImport(alice, Array.from({ length: 120 }, (_, i) => good(i)));
    expect(messages).toHaveLength(3);
    await handleImportMessage(message(messages[0]), deps);
    expect(imp(messages[0])).toMatchObject({ status: "processing", succeeded_rows: 50, finished_at: null });
    await handleImportMessage(message(messages[2]), deps);
    await handleImportMessage(message(messages[1]), deps);
    expect(imp(messages[0])).toMatchObject({ status: "completed", succeeded_rows: 120, failed_rows: 0 });
    expect(ordersOf(messages[0])).toHaveLength(120);
  });

  it("a duplicate delivery creates no second order and does not inflate counters", async () => {
    const [m] = await startImport(alice, [good(0), good(1), ["bad", "1", "1", "1"]]);
    await handleImportMessage(message(m), deps);
    const before = structuredClone(imp(m));
    const again = message(m, 2);
    await handleImportMessage(again, deps);
    expect(again.ack).toHaveBeenCalledOnce();
    expect(ordersOf(m)).toHaveLength(2);
    expect(rowsOf(m)).toHaveLength(3);
    expect(imp(m)).toMatchObject({ succeeded_rows: before.succeeded_rows, failed_rows: before.failed_rows, status: before.status });
  });

  it("concurrent deliveries of the same batches are serialised by the import lock", async () => {
    const messages = await startImport(alice, Array.from({ length: 100 }, (_, i) => good(i)));
    await Promise.all([...messages, ...messages, messages[0]].map((m) => handleImportMessage(message(m), deps)));
    expect(ordersOf(messages[0])).toHaveLength(100);
    expect(imp(messages[0])).toMatchObject({ status: "completed", succeeded_rows: 100, failed_rows: 0 });
  });

  it("a transient database failure retries with a delay and writes nothing; the retry succeeds", async () => {
    const [m] = await startImport(alice, [good(0)]);
    fake.failNext.push(Object.assign(new Error("connection terminated"), { code: "08006" }));
    const first = message(m, 1);
    await handleImportMessage(first, deps);
    expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(first.ack).not.toHaveBeenCalled();
    expect(rowsOf(m)).toHaveLength(0);
    const second = message(m, 2);
    await handleImportMessage(second, deps);
    expect(second.ack).toHaveBeenCalledOnce();
    expect(imp(m).status).toBe("completed");
  });

  it("the fault-injection switch (live DLQ test only) forces a retry", async () => {
    const [m] = await startImport(alice, [good(0)]);
    const msg = message(m, 3);
    await handleImportMessage(msg, { ...deps, faultInjection: "transient-db" });
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
    expect(rowsOf(m)).toHaveLength(0);
  });

  it("'transient-db-first' delays only later batches' first delivery; their retry imports them", async () => {
    const messages = await startImport(alice, Array.from({ length: 60 }, (_, i) => good(i)));
    const live = { ...deps, faultInjection: "transient-db-first" };
    const [b0, b1] = [message(messages[0]), message(messages[1])];
    await handleImportMessage(b0, live);
    await handleImportMessage(b1, live);
    expect(b0.ack).toHaveBeenCalledOnce();
    expect(b1.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    const retried = message(messages[1], 2);
    await handleImportMessage(retried, live);
    expect(retried.ack).toHaveBeenCalledOnce();
    expect(imp(messages[0])).toMatchObject({ status: "completed", succeeded_rows: 60 });
  });

  it("a permanent error is not retried: the rows are recorded as failed", async () => {
    const [m] = await startImport(alice, [good(0), good(1)]);
    fake.failNext.push(Object.assign(new Error("check violation"), { code: "23514" }));
    const msg = message(m);
    await handleImportMessage(msg, deps);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(rowsOf(m).map(([, v]) => v.reason)).toEqual([PERMANENT_ERROR_REASON, PERMANENT_ERROR_REASON]);
    expect(imp(m).status).toBe("failed");
  });

  it("a malformed message is dropped (acked) without touching any database", async () => {
    const msg = message({ hello: "world" });
    await handleImportMessage(msg, deps);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(fake.opened).toEqual([]);
  });
});

describe("authority at run time", () => {
  it("removing the user mid-import refuses the remaining batches instead of writing them", async () => {
    const helper = await person("Helper Admin");
    // The helper is an admin of Alice's company and starts the import there.
    await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), alice.orgId, helper.userId, new Date().toISOString())
      .run();
    const who = { orgId: alice.orgId, userId: helper.userId };
    const messages = await startImport(who, Array.from({ length: 150 }, (_, i) => good(i)));
    await handleImportMessage(message(messages[0]), deps);
    expect(ordersOf(messages[0])).toHaveLength(50);

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(alice.orgId, helper.userId).run();
    const second = message(messages[1]);
    await handleImportMessage(second, deps);
    expect(second.ack).toHaveBeenCalledOnce();
    expect(ordersOf(messages[0])).toHaveLength(50);
    expect(imp(messages[0])).toMatchObject({ status: "refused", stop_reason: NOT_A_MEMBER_REASON, succeeded_rows: 50, refused_rows: 50 });

    // A later batch stays refused even if the person is added back meanwhile:
    // a stopped import never resumes on its own.
    await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), alice.orgId, helper.userId, new Date().toISOString())
      .run();
    await handleImportMessage(message(messages[2]), deps);
    expect(ordersOf(messages[0])).toHaveLength(50);
    expect(imp(messages[0])).toMatchObject({ status: "refused", succeeded_rows: 50, refused_rows: 100 });
  });

  it("demoting the user to member refuses the remaining rows", async () => {
    const [m] = await startImport(bilal, [good(0), good(1)]);
    const original = await env.AUTH_DB.prepare(`SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(bilal.orgId, bilal.userId).first<{ role: string }>();
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`).bind(bilal.orgId, bilal.userId).run();
    try {
      await handleImportMessage(message(m), deps);
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?`).bind(original!.role, bilal.orgId, bilal.userId).run();
    }
    expect(ordersOf(m)).toHaveLength(0);
    expect(imp(m)).toMatchObject({ status: "refused", stop_reason: NOT_AN_ADMIN_REASON, refused_rows: 2 });
  });

  it("a forged envelope cannot reach another company's import", async () => {
    const [m] = await startImport(alice, [good(0)]);
    // Bilal's company + Alice's import id: not found in Bilal's company (RLS).
    const asBilal = message({ ...m, envelope: { ...m.envelope, orgId: bilal.orgId, userId: bilal.userId } });
    await handleImportMessage(asBilal, deps);
    // Alice's company + Bilal as the user: Bilal is not a member, and the
    // import is not his anyway, so nothing is recorded in Alice's company.
    const intoAlice = message({ ...m, envelope: { ...m.envelope, userId: bilal.userId } });
    await handleImportMessage(intoAlice, deps);
    expect(asBilal.ack).toHaveBeenCalledOnce();
    expect(intoAlice.ack).toHaveBeenCalledOnce();
    expect(rowsOf(m)).toHaveLength(0);
    expect(imp(m).status).toBe("queued");
    expect(fake.company(bilal.orgId).orders.size).toBe(0);
  });
});

describe("dead-letter queue", () => {
  it("records every unprocessed row as failed, once, and finishes the import", async () => {
    const messages = await startImport(alice, Array.from({ length: 60 }, (_, i) => good(i)));
    await handleImportMessage(message(messages[0]), deps);
    const dlq = message(messages[1], 1);
    await handleDeadLetterMessage(dlq, deps);
    await handleDeadLetterMessage(message(messages[1], 1), deps);
    expect(dlq.ack).toHaveBeenCalledOnce();
    expect(imp(messages[0])).toMatchObject({ status: "completed_with_errors", succeeded_rows: 50, failed_rows: 10 });
    expect(rowsOf(messages[1]).filter(([, v]) => v.reason === DEAD_LETTER_REASON)).toHaveLength(10);
    // A DLQ copy of an ALREADY processed batch changes nothing.
    await handleDeadLetterMessage(message(messages[0]), deps);
    expect(imp(messages[0])).toMatchObject({ succeeded_rows: 50, failed_rows: 10 });
  });

  it("retries when the database is down, and drops malformed messages", async () => {
    const [m] = await startImport(alice, [good(0)]);
    fake.failNext.push(new Error("socket hang up"));
    const msg = message(m, 2);
    await handleDeadLetterMessage(msg, deps);
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    const junk = message("junk");
    await handleDeadLetterMessage(junk, deps);
    expect(junk.ack).toHaveBeenCalledOnce();
  });
});

describe("retry classification and the Worker's queue() entry point", () => {
  it("retries network and connection-class errors, not constraint or routing errors", () => {
    expect(isTransient(new Error("socket closed"))).toBe(true);
    for (const code of ["08006", "53300", "57P01", "40001", "40P01", "57014"]) expect(isTransient({ code })).toBe(true);
    for (const code of ["23505", "23514", "42601", "42501"]) expect(isTransient({ code })).toBe(false);
    expect(isTransient(Object.assign(new Error("x"), { name: "TenantRoutingError" }))).toBe(false);
    expect([1, 2, 3, 4, 9].map(retryDelaySeconds)).toEqual([30, 60, 120, 240, 300]);
  });

  it("ignores (acks) a batch from a queue this step does not own", async () => {
    const ackAll = vi.fn();
    await worker.queue!({ queue: "learn-mcp-step-20-something", messages: [message({})], ackAll, retryAll: vi.fn() } as unknown as MessageBatch<unknown>, env);
    expect(ackAll).toHaveBeenCalledOnce();
  });

  it("with the real (unreachable in tests) database, a valid message is retried, not lost", async () => {
    const [m] = await startImport(alice, [good(0)]);
    const msg = message(m);
    await worker.queue!({ queue: "learn-mcp-step-20-order-imports", messages: [msg], ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<unknown>, env);
    expect(msg.retry).toHaveBeenCalledOnce();
    expect(msg.ack).not.toHaveBeenCalled();
  });
});
