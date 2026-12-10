// Step 16: the transactional outbox.
//
// Every event is written to public.events_outbox in the SAME database
// transaction as the business change that caused it. A rolled-back order
// therefore leaves no event, and a committed order leaves an event even if the
// queue is down. A separate queue consumer (src/events/consumer.ts) publishes
// from the outbox, so a slow client never blocks create_order.
import type { Query, TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import { EVENT_TYPES, type EventType } from "./schemas";

export const ORDER_CREATED: EventType = "order.created";
export const SALES_THRESHOLD_REACHED: EventType = "sales.threshold_reached";

/** SQL text for the month-to-date sales total, used inside the order transaction. */
export const MONTH_SALES_SQL = `
  SELECT coalesce(sum(li.quantity * li.unit_price), 0)::numeric(14,2)::text AS month_sales
  FROM public.orders AS o
  JOIN public.order_items AS li ON li.org_id = o.org_id AND li.order_id = o.order_id
  WHERE o.org_id = $1
    AND to_char(o.order_date, 'YYYY-MM') = $2`;

/** Inserts one event into the outbox inside the caller's transaction and returns its id. */
export async function insertEvent(
  query: Query,
  orgId: string,
  eventType: EventType,
  payload: { event_id: string } & Record<string, unknown>,
): Promise<string> {
  // $1 is always the company, as in every other query in this server, so a
  // fake or a test guard that checks params[0] sees the tenant on this row too.
  await query(
    `INSERT INTO public.events_outbox (event_id, org_id, event_type, payload, status)
     VALUES ($2::uuid, $1, $3, $4::jsonb, 'pending')`,
    [orgId, payload.event_id, eventType, JSON.stringify(payload)],
  );
  return payload.event_id;
}

/** The order.created event for an order that was just written. */
export async function insertOrderCreatedEvent(
  query: Query,
  orgId: string,
  order: {
    order_id: string;
    order_date: string;
    customer_id: number;
    customer_name: string;
    total: string;
  },
): Promise<string> {
  const eventId = crypto.randomUUID();
  return insertEvent(query, orgId, ORDER_CREATED, {
    event_id: eventId,
    event_type: ORDER_CREATED,
    org_id: orgId,
    order_id: order.order_id,
    order_date: order.order_date,
    customer_id: order.customer_id,
    customer_name: order.customer_name,
    total: order.total,
    created_at: new Date().toISOString(),
  });
}

/**
 * Emits sales.threshold_reached exactly once per company per month when the
 * month's sales reach the company's configured threshold.
 *
 * It runs inside the SAME transaction as the order that crossed the threshold,
 * and it checks the outbox first, so a burst of orders that all cross the line
 * produces one event, not dozens (practice question 8). The threshold comes
 * from the company's own settings (default 100,000.00), never a hard-coded
 * constant, so each tenant can choose its own.
 */
export async function maybeInsertThresholdEvent(
  query: Query,
  orgId: string,
  orderDate: string,
  threshold: number,
): Promise<string | null> {
  if (!Number.isFinite(threshold) || threshold < 0) return null;
  const month = orderDate.slice(0, 7);
  const [salesRow] = await query(MONTH_SALES_SQL, [orgId, month]);
  const sales = Number(salesRow?.month_sales ?? 0);
  if (sales < threshold) return null;

  const eventId = crypto.randomUUID();
  // The unique index events_outbox_threshold_once_idx (0015) makes this
  // idempotent under concurrency: two orders crossing the line together still
  // insert one event, and the loser gets no row back.
  const [inserted] = await query(
    `INSERT INTO public.events_outbox (event_id, org_id, event_type, payload, status)
     VALUES ($2::uuid, $1, $3, $4::jsonb, 'pending')
     ON CONFLICT DO NOTHING
     RETURNING event_id`,
    [
      orgId,
      eventId,
      SALES_THRESHOLD_REACHED,
      JSON.stringify({
        event_id: eventId,
        event_type: SALES_THRESHOLD_REACHED,
        org_id: orgId,
        month,
        monthly_sales: sales.toFixed(2),
        threshold: threshold.toFixed(2),
        created_at: new Date().toISOString(),
      }),
    ],
  );
  return inserted ? eventId : null;
}

// ---------- reads (the fallback tool and events/poll) ----------

export type StoredEvent = {
  event_id: string;
  event_type: string;
  payload: unknown;
  status: string;
  created_at: string;
};

/** The fallback tool's query: the caller's company's newest events. */
export async function listRecentEvents(
  db: TenantDb,
  orgId: string,
  limit: number,
  eventType: string | null,
): Promise<StoredEvent[]> {
  const [rows] = await db.read([
    {
      text: `
        SELECT event_id::text AS event_id, event_type, payload, status, created_at
        FROM public.events_outbox
        WHERE org_id = $1
          AND ($2::text IS NULL OR event_type = $2::text)
        ORDER BY created_at DESC, event_id DESC
        LIMIT $3`,
      params: [orgId, eventType, limit],
    },
  ]);
  return rows.map(toStoredEvent);
}

export function toStoredEvent(row: Record<string, unknown>): StoredEvent {
  return {
    event_id: String(row.event_id),
    event_type: String(row.event_type),
    payload: row.payload,
    status: String(row.status),
    created_at: new Date(String(row.created_at)).toISOString(),
  };
}

/** True when `name` is one of the event types this server emits. */
export function isEventType(name: string): name is EventType {
  return (EVENT_TYPES as readonly string[]).includes(name);
}

/** The event payload for one stored row, already an object. */
export function payloadOf(event: StoredEvent): Record<string, unknown> {
  return event.payload !== null && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};
}

/**
 * The tenant envelope that rides on every event (step 7). The consumer
 * re-checks it against D1 before delivering, exactly like a queue message.
 */
export function eventEnvelope(ctx: TenantContext) {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
