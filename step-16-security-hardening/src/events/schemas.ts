import { z } from "zod";

// Step 16: the two business events Stockroom emits. Each payload is small and
// actionable: it carries ids and the few values a client needs to react, never
// a full record or personal data. A client fetches more through the normal
// tools (list_orders, get_sales_summary).
export const EVENT_TYPES = ["order.created", "sales.threshold_reached"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const orderCreatedEventSchema = z.object({
  event_id: z.string().uuid(),
  event_type: z.literal("order.created"),
  org_id: z.string(),
  order_id: z.string(),
  order_date: z.string(),
  customer_id: z.number(),
  customer_name: z.string(),
  total: z.string(),
  created_at: z.string(),
});

export const salesThresholdEventSchema = z.object({
  event_id: z.string().uuid(),
  event_type: z.literal("sales.threshold_reached"),
  org_id: z.string(),
  month: z.string(),
  monthly_sales: z.string(),
  threshold: z.string(),
  created_at: z.string(),
});

export const eventPayloadSchema = z.discriminatedUnion("event_type", [
  orderCreatedEventSchema,
  salesThresholdEventSchema,
]);

export type OrderCreatedEvent = z.infer<typeof orderCreatedEventSchema>;
export type SalesThresholdEvent = z.infer<typeof salesThresholdEventSchema>;
export type StockroomEvent = z.infer<typeof eventPayloadSchema>;

// ---------- the fallback tool ----------

export const listRecentEventsInputSchema = z.strictObject({
  limit: z.number().int().min(1).max(50).default(10),
  event_type: z.enum(["order.created", "sales.threshold_reached", "all"]).default("all"),
});

export const listRecentEventsOutputSchema = z.object({
  events: z.array(
    z.object({
      event_id: z.string(),
      event_type: z.string(),
      payload: z.unknown(),
      status: z.string(),
      created_at: z.string(),
    }),
  ),
});

// ---------- the Events extension wire shapes ----------

/** One delivered occurrence: `{eventId, name, timestamp, data, cursor?}`. */
export const eventOccurrenceSchema = z.object({
  eventId: z.string(),
  name: z.string(),
  timestamp: z.string(),
  data: z.unknown(),
  // Push and webhook only: the subscription position after this event. Poll
  // carries the cursor at the response level instead.
  cursor: z.string().nullable().optional(),
});
export type EventOccurrence = z.infer<typeof eventOccurrenceSchema>;

export const eventsListParamsSchema = z.strictObject({
  cursor: z.string().max(2048).optional(),
});

export const eventsPollParamsSchema = z.strictObject({
  name: z.enum(EVENT_TYPES),
  arguments: z.strictObject({}).optional(),
  cursor: z.string().max(2048).nullable().optional(),
  maxAgeMs: z.number().int().positive().max(86_400_000).optional(),
  maxEvents: z.number().int().min(1).max(100).optional(),
});

// Standard Webhooks symmetric secret: the literal "whsec_" then base64 of
// 24 to 64 random bytes. The server never invents it for the protocol call.
export const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/;

export const webhookDeliverySchema = z.object({
  mode: z.literal("webhook"),
  url: z.string().min(1).max(2048),
  secret: z.string().regex(WEBHOOK_SECRET),
});

export const eventsSubscribeParamsSchema = z.strictObject({
  name: z.enum(EVENT_TYPES),
  arguments: z.strictObject({}).optional(),
  delivery: webhookDeliverySchema,
  cursor: z.string().max(2048).nullable().optional(),
  maxAgeMs: z.number().int().positive().max(86_400_000).optional(),
  ttlMs: z.number().int().positive().max(86_400_000).nullable().optional(),
});

export const eventsUnsubscribeParamsSchema = z.strictObject({
  name: z.enum(EVENT_TYPES),
  arguments: z.strictObject({}).optional(),
  delivery: z.strictObject({ url: z.string().min(1).max(2048) }),
});

// ---------- queue messages ----------

/** A message on the events queue: only the id and the step 7 tenant envelope. */
export const eventQueueMessageSchema = z.strictObject({
  eventId: z.string().uuid(),
  envelope: z.strictObject({
    orgId: z.string().min(1).max(64),
    userId: z.string().min(1).max(64),
    requestId: z.string().min(1).max(64),
  }),
});
export type EventQueueMessage = z.infer<typeof eventQueueMessageSchema>;
