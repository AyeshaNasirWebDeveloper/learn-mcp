// Step 16: unit tests for the events pieces that do not need a database or a
// network: webhook URL safety and signing, the opaque poll cursor, the queue
// consumer's duplicate and retry rules, and the once-per-month threshold.
//
// The cross-tenant database proof lives in
// tests/tenancy/cross-tenant-db.integration.test.ts (`npm run test:db`).
import { describe, expect, it, vi } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import type { TenantContext, TenantEnvelope } from "../../src/tenant";
import { EVENT_DESCRIPTORS, decodeEventCursor, encodeEventCursor, pollEvents } from "../../src/events/extension";
import { EVENT_DEAD_LETTER_REASON, handleEventDeadLetterMessage, handleEventMessage, type EventConsumerDeps } from "../../src/events/consumer";
import { MONTH_SALES_SQL, listRecentEvents, maybeInsertThresholdEvent } from "../../src/events/service";
import { assertSafeWebhookUrl, signWebhook } from "../../src/events/subscriptions";

const A = "company-a";
const B = "company-b";
const USER = "user-1";
const REQUEST = "request-1";
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;

const ctx: TenantContext = { orgId: A, userId: USER, role: "admin", tier: "shared", databaseBinding: null, requestId: REQUEST };
const envelope: TenantEnvelope = { orgId: A, userId: USER, requestId: REQUEST };

const row = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  event_id: crypto.randomUUID(),
  event_type: "order.created",
  payload: { event_type: "order.created", org_id: A },
  status: "pending",
  created_at: "2026-12-04T10:00:00.000Z",
  ...overrides,
});

describe("webhook safety", () => {
  it("accepts a public https URL and refuses http, credentials, local and private hosts", () => {
    expect(assertSafeWebhookUrl("https://hooks.example.com/stockroom/events")).toBe("https://hooks.example.com/stockroom/events");
    for (const url of [
      "http://hooks.example.com/events",
      "https://localhost/events",
      "https://orders.localhost/events",
      "https://127.0.0.1/events",
      "https://10.0.0.5/events",
      "https://172.16.0.1/events",
      "https://192.168.1.10/events",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/events",
      "https://[fd00::1]/events",
      "https://user:pass@hooks.example.com/events",
      "https://metadata.google.internal/computeMetadata",
      "https://api.internal/events",
    ]) {
      expect(() => assertSafeWebhookUrl(url), url).toThrow();
    }
  });

  it("signs a delivery with the Standard Webhooks scheme, deterministically per body", async () => {
    const first = await signWebhook(SECRET, "evt-1", 1_767_000_000, '{"a":1}');
    expect(first).toMatch(/^v1,[A-Za-z0-9+/]+={0,2}$/);
    expect(await signWebhook(SECRET, "evt-1", 1_767_000_000, '{"a":1}')).toBe(first);
    expect(await signWebhook(SECRET, "evt-1", 1_767_000_000, '{"a":2}')).not.toBe(first);
    await expect(signWebhook("not-a-secret", "evt-1", 1, "{}")).rejects.toThrow();
  });
});

describe("poll cursor", () => {
  it("round-trips an opaque cursor and rejects a forged one", () => {
    const cursor = { t: "2026-12-04T10:00:00.000Z", i: "11111111-1111-4111-8111-111111111111" };
    expect(decodeEventCursor(encodeEventCursor(cursor))).toEqual(cursor);
    expect(decodeEventCursor("not-a-cursor")).toBeNull();
    expect(decodeEventCursor(btoa('{"t":"nope","i":""}'))).toBeNull();
  });

  it("starts from now when the cursor is null, then reads only the caller's company after the cursor", async () => {
    const reads: ReadQuery[][] = [];
    const db = {
      read: async (queries: ReadQuery[]) => {
        reads.push(queries);
        return [[row({ event_id: "22222222-2222-4222-8222-222222222222" })]];
      },
    } as unknown as TenantDb;

    const start = await pollEvents(db, A, "order.created", null);
    expect(start.events).toEqual([]);
    expect(reads).toHaveLength(0);
    const decoded = decodeEventCursor(start.cursor);
    expect(decoded?.i).toBe("00000000-0000-0000-0000-000000000000");

    const page = await pollEvents(db, A, "order.created", start.cursor, 2);
    expect(reads).toHaveLength(1);
    expect(reads[0][0].params[0]).toBe(A);
    expect(reads[0][0].params[1]).toBe("order.created");
    expect(reads[0][0].params[4]).toBe(3); // maxEvents + 1 to detect more
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ eventId: "22222222-2222-4222-8222-222222222222", name: "order.created" });
    expect(page.hasMore).toBe(false);
  });

  it("refuses an event type this server does not emit", async () => {
    const db = { read: async () => [[]] } as unknown as TenantDb;
    await expect(pollEvents(db, A, "order.deleted", null)).rejects.toThrow(/unknown event type/);
  });

  it("describes exactly the two events", () => {
    expect(EVENT_DESCRIPTORS.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const descriptor of EVENT_DESCRIPTORS) expect(descriptor.delivery).toContain("webhook");
  });
});

describe("queue consumer", () => {
  const message = (body: unknown) => {
    const ack = vi.fn();
    const retry = vi.fn();
    return { id: "m1", attempts: 1, body, ack, retry } as unknown as Message<unknown> & { ack: ReturnType<typeof vi.fn>; retry: ReturnType<typeof vi.fn> };
  };

  const deps = (overrides: Partial<EventConsumerDeps> = {}): EventConsumerDeps => ({
    authorize: async () => ctx,
    companyRoute: async (orgId) => ({ orgId, tier: "shared", databaseBinding: null }),
    dbFor: () => {
      throw new Error("not used in this test");
    },
    deliver: vi.fn(async () => ({ ok: true, status: 200 })),
    ...overrides,
  });

  it("ignores a duplicate delivery (the row is already claimed or published) without calling a webhook", async () => {
    const db = {
      read: async () => [[]],
      write: async <T>(fn: (query: Query) => Promise<T>) => fn(async () => []),
    } as unknown as TenantDb;
    const deliver = vi.fn(async () => ({ ok: true, status: 200 }));
    const m = message({ eventId: crypto.randomUUID(), envelope });
    await handleEventMessage(m, deps({ dbFor: () => db, deliver }));
    expect(deliver).not.toHaveBeenCalled();
    expect(m.ack).toHaveBeenCalledOnce();
    expect(m.retry).not.toHaveBeenCalled();
  });

  it("delivers only the event's own company's subscriptions, then marks it published", async () => {
    const queries: { text: string; params: unknown[] }[] = [];
    const reads: ReadQuery[][] = [];
    const claimed = row({ event_id: "33333333-3333-4333-8333-333333333333" });
    const db = {
      read: async (queriesIn: ReadQuery[]) => {
        reads.push(queriesIn);
        return [[{ id: "sub-1", event_type: "order.created", target_url: "https://hooks.example.com/a", secret: SECRET, refresh_before: null }]];
      },
      write: async <T>(fn: (query: Query) => Promise<T>) =>
        fn(async (text, params = []) => {
          queries.push({ text, params });
          if (text.includes("SET status = 'publishing'")) return [claimed];
          return [];
        }),
    } as unknown as TenantDb;
    let seen: unknown;
    const deliver = vi.fn(async (_subscription: unknown, occurrence: unknown) => {
      seen = occurrence;
      return { ok: true, status: 200 };
    });
    const m = message({ eventId: String(claimed.event_id), envelope });
    await handleEventMessage(m, deps({ dbFor: () => db, deliver }));

    expect(reads[0][0].params[0]).toBe(A);
    expect(deliver).toHaveBeenCalledOnce();
    expect(seen).toMatchObject({ eventId: claimed.event_id, name: "order.created", cursor: expect.any(String) });
    expect(queries.some((q) => q.text.includes("SET status = 'published'"))).toBe(true);
    expect(m.ack).toHaveBeenCalledOnce();
    expect(m.retry).not.toHaveBeenCalled();
  });

  it("returns the row to pending and retries when a webhook fails", async () => {
    const queries: string[] = [];
    const claimed = row({ event_id: "44444444-4444-4444-8444-444444444444" });
    const db = {
      read: async () => [[{ id: "sub-1", event_type: "order.created", target_url: "https://hooks.example.com/a", secret: SECRET, refresh_before: null }]],
      write: async <T>(fn: (query: Query) => Promise<T>) =>
        fn(async (text) => {
          queries.push(text);
          if (text.includes("SET status = 'publishing'")) return [claimed];
          return [];
        }),
    } as unknown as TenantDb;
    const m = message({ eventId: String(claimed.event_id), envelope });
    await handleEventMessage(m, deps({ dbFor: () => db, deliver: vi.fn(async () => ({ ok: false, status: 500 })) }));

    expect(queries.some((q) => q.includes("SET status = 'pending'"))).toBe(true);
    expect(m.retry).toHaveBeenCalledOnce();
    expect(m.ack).not.toHaveBeenCalled();
  });

  it("stops delivery when the acting user was removed mid-run (authority re-checked before the consequential action)", async () => {
    const queries: string[] = [];
    const claimed = row({ event_id: "55555555-5555-4555-8555-555555555555" });
    const db = {
      read: async () => [[{ id: "sub-1", event_type: "order.created", target_url: "https://hooks.example.com/a", secret: SECRET, refresh_before: null }]],
      write: async <T>(fn: (query: Query) => Promise<T>) =>
        fn(async (text) => {
          queries.push(text);
          if (text.includes("SET status = 'publishing'")) return [claimed];
          return [];
        }),
    } as unknown as TenantDb;
    let authCalls = 0;
    const deliver = vi.fn(async () => ({ ok: true, status: 200 }));
    const m = message({ eventId: String(claimed.event_id), envelope });
    await handleEventMessage(
      m,
      deps({
        dbFor: () => db,
        deliver,
        // member at claim time, removed before delivery (mid-run)
        authorize: async () => (authCalls++ === 0 ? ctx : null),
      }),
    );
    expect(deliver).not.toHaveBeenCalled();
    expect(queries.some((q) => q.includes("SET status = 'pending'"))).toBe(true);
    expect(m.ack).toHaveBeenCalledOnce();
    expect(m.retry).not.toHaveBeenCalled();
  });

  it("stops publish when the acting user was demoted/removed right before the publish write", async () => {
    const claimed = row({ event_id: "66666666-6666-4666-8666-666666666666" });
    const db = {
      read: async () => [[{ id: "sub-1", event_type: "order.created", target_url: "https://hooks.example.com/a", secret: SECRET, refresh_before: null }]],
      write: async <T>(fn: (query: Query) => Promise<T>) =>
        fn(async (text) => (text.includes("SET status = 'publishing'") ? [claimed] : [])),
    } as unknown as TenantDb;
    let authCalls = 0;
    const deliver = vi.fn(async () => ({ ok: true, status: 200 }));
    const m = message({ eventId: String(claimed.event_id), envelope });
    await handleEventMessage(
      m,
      deps({
        dbFor: () => db,
        deliver,
        // member at claim + before delivery, removed before the publish write
        authorize: async () => (authCalls++ <= 1 ? ctx : null),
      }),
    );
    expect(deliver).toHaveBeenCalledOnce();
    expect(m.ack).toHaveBeenCalledOnce();
  });

  it("records a permanent failure on the dead-letter queue, using the envelope when the user is gone", async () => {
    const queries: { text: string; params: unknown[] }[] = [];
    const db = {
      read: async () => [[]],
      write: async <T>(fn: (query: Query) => Promise<T>) =>
        fn(async (text, params = []) => {
          queries.push({ text, params });
          return [];
        }),
    } as unknown as TenantDb;
    const m = message({ eventId: crypto.randomUUID(), envelope: { ...envelope, orgId: B } });
    await handleEventDeadLetterMessage(m, deps({ authorize: async () => null, dbFor: () => db }));
    expect(queries[0].text).toContain("SET status = 'failed'");
    expect(queries[0].params).toEqual([expect.any(String), B, EVENT_DEAD_LETTER_REASON]);
    expect(m.ack).toHaveBeenCalledOnce();
  });
});

describe("sales.threshold_reached", () => {
  it("emits once per month: the second crossing gets no row back and returns null", async () => {
    let insertCalls = 0;
    const calls: { text: string; params: unknown[] }[] = [];
    const query: Query = async (text, params = []) => {
      calls.push({ text, params });
      if (text === MONTH_SALES_SQL) return [{ month_sales: "150000.00" }];
      insertCalls += 1;
      return insertCalls === 1 ? [{ event_id: "inserted" }] : [];
    };
    const first = await maybeInsertThresholdEvent(query, A, "2026-12-04", 100_000);
    const second = await maybeInsertThresholdEvent(query, A, "2026-12-04", 100_000);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toBeNull();
    const insert = calls.find((c) => c.text.includes("ON CONFLICT DO NOTHING"));
    expect(insert?.text).toContain("events_outbox");
    expect(insert?.params[0]).toBe(A);
    expect(JSON.parse(String(insert?.params[3]))).toMatchObject({ month: "2026-12", threshold: "100000.00", monthly_sales: "150000.00" });
  });

  it("does nothing below the threshold and for an invalid threshold", async () => {
    const calls: string[] = [];
    const query: Query = async (text) => {
      calls.push(text);
      return text === MONTH_SALES_SQL ? [{ month_sales: "50.00" }] : [];
    };
    expect(await maybeInsertThresholdEvent(query, A, "2026-12-04", 100_000)).toBeNull();
    expect(await maybeInsertThresholdEvent(query, A, "2026-12-04", Number.NaN)).toBeNull();
    expect(calls.filter((c) => c.includes("INSERT INTO public.events_outbox"))).toHaveLength(0);
  });
});

describe("list_recent_events fallback", () => {
  it("asks only for the caller's company and applies the type filter", async () => {
    const reads: ReadQuery[][] = [];
    const db = {
      read: async (queries: ReadQuery[]) => {
        reads.push(queries);
        return [[row()]];
      },
    } as unknown as TenantDb;
    const events = await listRecentEvents(db, A, 5, "order.created");
    expect(reads[0][0].params).toEqual([A, "order.created", 5]);
    expect(events[0].event_type).toBe("order.created");
  });
});
