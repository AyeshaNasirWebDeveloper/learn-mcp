// Step 16: the MCP Events extension (io.modelcontextprotocol/events, beta).
//
// The server advertises the extension in its capabilities (server.ts). Clients
// then call:
//   events/list        the two event types, their payload schemas and delivery
//   events/poll        poll for new occurrences after an opaque cursor
//   events/subscribe   register an https webhook (the mode a remote server can
//                      always offer) and get a refresh deadline
//   events/unsubscribe stop a webhook subscription
//
// Poll is stateless: the cursor is the (created_at, event_id) position of the
// last occurrence, encoded opaquely, so any copy of the Worker can answer the
// next poll. Webhook delivery runs from the queue consumer. The fallback tool
// list_recent_events (tools.ts) stays for clients with no Events support.
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import type { TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import { auditToolCall } from "../audit";
import type { WriteLimitCheck } from "../order-tools";
import { isEventType, type StoredEvent } from "./service";
import {
  eventsListParamsSchema,
  eventsPollParamsSchema,
  eventsSubscribeParamsSchema,
  eventsUnsubscribeParamsSchema,
  type EventOccurrence,
} from "./schemas";
import { deleteSubscriptionByKey, readWebhookDelivery, upsertWebhookSubscription } from "./subscriptions";
import { decodeEventCursor, encodeEventCursor, ZERO_UUID, type EventCursor } from "./cursor";

// Tests and other modules import the cursor helpers from here.
export { decodeEventCursor, encodeEventCursor } from "./cursor";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const POLL_INTERVAL_MS = 15_000;
const DEFAULT_TTL_MS = 3_600_000;
const MAX_TTL_MS = 86_400_000;

/** JSON Schema descriptions returned by events/list (kept additive). */
export const EVENT_DESCRIPTORS = [
  {
    name: "order.created",
    description: "Fires when an order is created for the company. Carries the order id, date, customer name and total; fetch full details with list_orders.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {} },
    payloadSchema: {
      type: "object",
      properties: {
        event_id: { type: "string" },
        event_type: { type: "string", const: "order.created" },
        org_id: { type: "string" },
        order_id: { type: "string" },
        order_date: { type: "string" },
        customer_id: { type: "number" },
        customer_name: { type: "string" },
        total: { type: "string" },
        created_at: { type: "string", format: "date-time" },
      },
    },
  },
  {
    name: "sales.threshold_reached",
    description: "Fires once per month when the company's month-to-date sales reach its configured sales threshold. Carries the month, total and threshold.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {} },
    payloadSchema: {
      type: "object",
      properties: {
        event_id: { type: "string" },
        event_type: { type: "string", const: "sales.threshold_reached" },
        org_id: { type: "string" },
        month: { type: "string" },
        monthly_sales: { type: "string" },
        threshold: { type: "string" },
        created_at: { type: "string", format: "date-time" },
      },
    },
  },
] as const;

function occurrence(event: StoredEvent): EventOccurrence {
  return {
    eventId: event.event_id,
    name: event.event_type,
    timestamp: event.created_at,
    data: event.payload,
  };
}

function assertEventName(name: string): void {
  if (!isEventType(name)) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid params: unknown event type "${name}".`);
  }
}

/**
 * Poll for events after a cursor. `cursor: null` means "start from now": the
 * client gets no events and a fresh cursor for later polls.
 */
export async function pollEvents(
  db: TenantDb,
  orgId: string,
  name: string,
  cursorText: string | null | undefined,
  maxEvents = 50,
  maxAgeMs?: number,
): Promise<{ events: EventOccurrence[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number }> {
  assertEventName(name);
  let cursor: EventCursor;
  let truncated = false;
  if (cursorText === null || cursorText === undefined) {
    cursor = { t: new Date().toISOString(), i: ZERO_UUID };
    return { events: [], cursor: encodeEventCursor(cursor), truncated: false, hasMore: false, nextPollMs: POLL_INTERVAL_MS };
  }
  const decoded = decodeEventCursor(cursorText);
  if (decoded === null) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid params: the cursor is not one this server issued.");
  }
  cursor = decoded;
  if (maxAgeMs !== undefined && Date.now() - Date.parse(cursor.t) > maxAgeMs) {
    cursor = { t: new Date().toISOString(), i: ZERO_UUID };
    truncated = true;
  }

  const [rows] = await db.read([
    {
      text: `
        SELECT event_id::text AS event_id, event_type, payload, status, created_at
        FROM public.events_outbox
        WHERE org_id = $1 AND event_type = $2
          AND (created_at, event_id) > ($3::timestamptz, $4::uuid)
        ORDER BY created_at ASC, event_id ASC
        LIMIT $5`,
      params: [orgId, name, cursor.t, cursor.i, maxEvents + 1],
    },
  ]);
  const page = rows.slice(0, maxEvents).map((row) => ({
    event_id: String(row.event_id),
    event_type: String(row.event_type),
    payload: row.payload,
    status: String(row.status),
    created_at: new Date(String(row.created_at)).toISOString(),
  }));
  const last = page[page.length - 1];
  const next = last ? { t: last.created_at, i: last.event_id } : cursor;
  return {
    events: page.map(occurrence),
    cursor: encodeEventCursor(next),
    truncated,
    hasMore: rows.length > maxEvents,
    nextPollMs: POLL_INTERVAL_MS,
  };
}

/** Registers the events/* request handlers for this request's caller. */
export function attachEventsExtension(server: McpServer, ctx: TenantContext, db: TenantDb, checkWriteLimit?: WriteLimitCheck): void {
  const low = server.server;

  low.setRequestHandler("events/list", { params: eventsListParamsSchema }, async () => {
    auditToolCall(ctx, "events/list", "ok");
    return { events: EVENT_DESCRIPTORS };
  });

  low.setRequestHandler("events/poll", { params: eventsPollParamsSchema }, async ({ name, cursor, maxEvents, maxAgeMs }) => {
    const result = await pollEvents(db, ctx.orgId, name, cursor, maxEvents, maxAgeMs);
    auditToolCall(ctx, "events/poll", "ok");
    return result;
  });

  low.setRequestHandler("events/subscribe", { params: eventsSubscribeParamsSchema }, async ({ name, delivery, ttlMs }) => {
    assertEventName(name);
    const limited = checkWriteLimit ? await checkWriteLimit(ctx, "events/subscribe") : null;
    if (limited) {
      const msg = limited.content?.find((c) => c.type === "text");
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, msg && "text" in msg ? msg.text : "Rate limit reached.");
    }
    const { url, secret } = readWebhookDelivery(delivery);
    const ttl = ttlMs === undefined ? DEFAULT_TTL_MS : ttlMs === null ? null : Math.min(ttlMs, MAX_TTL_MS);
    const subscription = await upsertWebhookSubscription(db, ctx, name, url, secret, ttl);
    auditToolCall(ctx, "events/subscribe", "ok");
    return {
      id: subscription.id,
      refreshBefore: subscription.refresh_before,
      cursor: null,
      truncated: false,
    };
  });

  low.setRequestHandler("events/unsubscribe", { params: eventsUnsubscribeParamsSchema }, async ({ name, delivery }) => {
    assertEventName(name);
    const limited = checkWriteLimit ? await checkWriteLimit(ctx, "events/unsubscribe") : null;
    if (limited) {
      const msg = limited.content?.find((c) => c.type === "text");
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, msg && "text" in msg ? msg.text : "Rate limit reached.");
    }
    await deleteSubscriptionByKey(db, ctx, name, delivery.url);
    auditToolCall(ctx, "events/unsubscribe", "ok");
    return {};
  });
}
