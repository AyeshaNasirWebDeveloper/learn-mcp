// Step 16: the events queue consumer.
//
// The producer (create_order / submit_draft) writes the event to the outbox in
// the order's transaction and then sends only its id here. This consumer:
//   1. reads and validates the message (malformed -> ack, retrying cannot help);
//   2. re-checks the step 7 tenant envelope against D1, so a user removed since
//      the order was placed stops the delivery (authority at run time);
//   3. claims the outbox row atomically. A row already published or being
//      published by another delivery is a duplicate and is acked, so one event
//      is delivered once even if the queue delivers the message twice;
//   4. delivers to that company's webhook subscribers only, signed;
//   5. marks the row published, or returns it to pending and retries on failure.
//
// Dependencies are passed in so the tests run this with fakes and no network.
import type { TenantDb } from "../db";
import type { TenantContext, TenantEnvelope } from "../tenant";
import type { CompanyRoute } from "../imports/consumer";
import { eventQueueMessageSchema, type EventOccurrence } from "./schemas";
import { encodeEventCursor } from "./cursor";
import { subscriptionsForEvent, type DeliveryResult, type Subscription } from "./subscriptions";

export type EventConsumerDeps = {
  /** The user's CURRENT membership in the envelope's company (null = not a member). */
  authorize(envelope: TenantEnvelope): Promise<TenantContext | null>;
  /** The company's database route (shared pool or dedicated). */
  companyRoute(orgId: string): Promise<CompanyRoute>;
  /** One company's database, app.tenant_id set in every transaction. */
  dbFor(route: CompanyRoute): TenantDb;
  /** POSTs one occurrence to one subscription. */
  deliver(subscription: Subscription, occurrence: EventOccurrence): Promise<DeliveryResult>;
};

export const EVENT_DEAD_LETTER_REASON =
  "Not delivered: the event failed to reach every webhook subscriber after several retries. Clients can still read it with list_recent_events.";

/** A webhook that did not answer 2xx; the queue retries the whole event. */
export class WebhookDeliveryError extends Error {
  constructor(readonly failures: number) {
    super(`${failures} webhook delivery(ies) failed`);
    this.name = "WebhookDeliveryError";
  }
}

type ClaimedEvent = { event_id: string; event_type: string; payload: unknown; created_at: string };

/**
 * Atomically takes a pending row for publishing. A stale "publishing" row (a
 * consumer that died between claiming and finishing) can be reclaimed after
 * five minutes, so an event is never stuck forever. Returns null when there is
 * nothing to do: an unknown id, another company's id (RLS), or a duplicate.
 */
async function claimEvent(query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>, eventId: string, orgId: string): Promise<ClaimedEvent | null> {
  const [row] = await query(
    `UPDATE public.events_outbox
        SET status = 'publishing', claimed_at = now(), attempts = attempts + 1
      WHERE event_id = $1::uuid AND org_id = $2
        AND (status = 'pending' OR (status = 'publishing' AND claimed_at < now() - interval '5 minutes'))
      RETURNING event_id::text AS event_id, event_type, payload, created_at`,
    [eventId, orgId],
  );
  if (!row) return null;
  return {
    event_id: String(row.event_id),
    event_type: String(row.event_type),
    payload: row.payload,
    created_at: new Date(String(row.created_at)).toISOString(),
  };
}

function markPublished(query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>, eventId: string, orgId: string) {
  return query(
    `UPDATE public.events_outbox
        SET status = 'published', published_at = now(), last_error = NULL
      WHERE event_id = $1::uuid AND org_id = $2`,
    [eventId, orgId],
  );
}

function markPending(query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>, eventId: string, orgId: string, reason: string) {
  return query(
    `UPDATE public.events_outbox
        SET status = 'pending', last_error = $3
      WHERE event_id = $1::uuid AND org_id = $2`,
    [eventId, orgId, reason.slice(0, 500)],
  );
}

function markFailed(query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>, eventId: string, orgId: string, reason: string) {
  return query(
    `UPDATE public.events_outbox
        SET status = 'failed', last_error = $3
      WHERE event_id = $1::uuid AND org_id = $2`,
    [eventId, orgId, reason.slice(0, 500)],
  );
}

export function eventRetryDelaySeconds(attempts: number): number {
  return Math.min(300, 30 * 2 ** Math.max(0, attempts - 1));
}

function readMessage(body: unknown) {
  const parsed = eventQueueMessageSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** One message of the events queue. Always ends in exactly one ack() or retry(). */
export async function handleEventMessage(message: Message<unknown>, deps: EventConsumerDeps): Promise<void> {
  const m = readMessage(message.body);
  if (!m) {
    console.error("event: malformed message dropped", { id: message.id, attempts: message.attempts });
    message.ack();
    return;
  }

  let claimed: ClaimedEvent | null = null;
  try {
    const ctx = await deps.authorize(m.envelope);
    if (ctx === null) {
      // The person who caused the event is no longer a member. Nothing is
      // delivered for them; the event stays pending for the company's fallback
      // list (a removed user's action does not push to remaining members).
      console.warn("event: authority revoked, delivery stopped", { requestId: m.envelope.requestId, eventId: m.eventId });
      message.ack();
      return;
    }

    const db = deps.dbFor(await deps.companyRoute(ctx.orgId));
    claimed = await db.write((query) => claimEvent(query, m.eventId, ctx.orgId));
    if (claimed === null) {
      // Already published, or another delivery claimed it: this is the
      // duplicate that at-least-once delivery can produce. Ignore the copy.
      console.log("event: duplicate delivery ignored", { requestId: m.envelope.requestId, eventId: m.eventId, attempts: message.attempts });
      message.ack();
      return;
    }

    const occurrence: EventOccurrence = {
      eventId: claimed.event_id,
      name: claimed.event_type,
      timestamp: claimed.created_at,
      data: claimed.payload,
      // The safe-to-persist watermark for this delivery, the same format
      // events/poll accepts, so a webhook receiver can resume from it.
      cursor: encodeEventCursor({ t: claimed.created_at, i: claimed.event_id }),
    };
    // Authority at run time: before the consequential action (delivering to an
    // external webhook) re-check the acting user's current membership and role
    // from D1. A removed or demoted user must not drive a delivery mid-run.
    const acting = await deps.authorize(m.envelope);
    if (acting === null) {
      console.warn("event: authority revoked before delivery, stopped (service identity cleanup)", { requestId: m.envelope.requestId, eventId: m.eventId });
      await db.write((query) => markPending(query, claimed!.event_id, ctx.orgId, "delivery stopped: the acting user is no longer a member of this company"));
      message.ack();
      return;
    }

    const subscriptions = await subscriptionsForEvent(db, acting.orgId, claimed.event_type);
    let failures = 0;
    for (const subscription of subscriptions) {
      try {
        const result = await deps.deliver(subscription, occurrence);
        if (!result.ok) failures++;
      } catch {
        failures++;
      }
    }
    if (failures > 0) throw new WebhookDeliveryError(failures);

    // Final authority check right before the publish write.
    const stillActing = await deps.authorize(m.envelope);
    if (stillActing === null) {
      await db.write((query) => markPending(query, claimed!.event_id, ctx.orgId, "publish stopped: the acting user is no longer a member of this company"));
      message.ack();
      return;
    }
    await db.write((query) => markPublished(query, claimed!.event_id, ctx.orgId));
    console.log("event: published", { requestId: m.envelope.requestId, eventId: claimed.event_id, subscribers: subscriptions.length });
    message.ack();
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    // Put the row back so the retry can claim it again; duplicate-safe because
    // a subscriber deduplicates on eventId.
    if (claimed !== null) {
      try {
        const ctx = await deps.authorize(m.envelope);
        if (ctx !== null) {
          const db = deps.dbFor(await deps.companyRoute(ctx.orgId));
          await db.write((query) => markPending(query, claimed!.event_id, ctx.orgId, errorName));
        }
      } catch {
        // The database is down too; the stale-claim reclaim in claimEvent
        // recovers the row on a later delivery.
      }
    }
    const delaySeconds = eventRetryDelaySeconds(message.attempts);
    console.warn("event: delivery failed, will retry", { requestId: m.envelope.requestId, eventId: m.eventId, errorName, delaySeconds });
    message.retry({ delaySeconds });
  }
}

/** One message of the events dead-letter queue: mark the event failed, once. */
export async function handleEventDeadLetterMessage(message: Message<unknown>, deps: EventConsumerDeps): Promise<void> {
  const m = readMessage(message.body);
  if (!m) {
    console.error("event DLQ: malformed message dropped", { id: message.id, attempts: message.attempts });
    message.ack();
    return;
  }
  try {
    const ctx = await deps.authorize(m.envelope);
    const orgId = ctx?.orgId ?? m.envelope.orgId;
    const db = deps.dbFor(await deps.companyRoute(orgId));
    await db.write((query) => markFailed(query, m.eventId, orgId, EVENT_DEAD_LETTER_REASON));
    console.warn("event DLQ: event marked failed (service identity)", { requestId: m.envelope.requestId, eventId: m.eventId });
    message.ack();
  } catch (error) {
    console.error("event DLQ: could not record failure, will retry", {
      requestId: m.envelope.requestId,
      eventId: m.eventId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    message.retry({ delaySeconds: eventRetryDelaySeconds(message.attempts) });
  }
}

export async function handleEventBatch(batch: MessageBatch<unknown>, deps: EventConsumerDeps): Promise<void> {
  for (const message of batch.messages) await handleEventMessage(message, deps);
}

export async function handleEventDeadLetterBatch(batch: MessageBatch<unknown>, deps: EventConsumerDeps): Promise<void> {
  for (const message of batch.messages) await handleEventDeadLetterMessage(message, deps);
}
