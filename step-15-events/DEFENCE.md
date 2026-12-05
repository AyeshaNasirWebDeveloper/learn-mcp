# Project defence notes: Step 15 — MCP Events extension

These are speaking notes for the recording, not a claim that the recording is
done. Keep the recording to five minutes and cover: it works, one tool end to
end, one tenant-isolation decision, and one change you made.

## 1. It works (show the event, not just the code)

1. Call `create_order` (or submit a draft) with a signed-in user.
2. Show the row in `public.events_outbox` for that company with
   `event_type = 'order.created'` and status moving from `pending` to
   `published`.
3. Show the same event through `list_recent_events` (the fallback every client
   can use).
4. If the client supports the Events extension, show `events/list` and
   `events/poll`; if it does not, say so and show the fallback instead. Check
   the client support matrix before recording.

## 2. One tool end to end

`create_order`:

- validates the input with Zod and takes the company from the verified token;
- opens one `TenantDb` transaction and writes the order, its lines and the
  `order.created` outbox row together;
- checks the company's own `sales_threshold` in the same transaction and adds
  `sales.threshold_reached` once per month;
- commits, then sends only the event ids to the events queue;
- returns the order even if the queue send fails, because the outbox keeps the
  event.

The queue consumer then claims the row atomically, reads only that company's
webhook subscriptions, signs and POSTs the event, and marks it published. A
duplicate delivery is acked without a second POST.

## 3. One tenant-isolation decision

Events and subscriptions both carry `org_id` and are protected by forced
row-level security. The tenant id is set per transaction from the verified
token; no tool accepts a company id. The consumer re-checks the user's current
membership in D1 before delivering, and reads subscriptions only for the
event's company. The subscription key is
`(org_id, user_id, event_type, target_url)`, so two companies using the same
webhook URL still have separate rows. The cross-tenant database test inserts an
event and a subscription for company A, proves company B's insert is refused
with `42501`, and proves a claimed event cannot be claimed twice.

## 4. One change I made

I added migration `0015_event_delivery.sql` and the consumer's atomic claim.
The first version marked an event published with a plain `UPDATE`; that would
let two copies of the same queue message both deliver it. The claim is now
`UPDATE ... WHERE status = 'pending' ... RETURNING`, with a five-minute stale
claim recovery, so at-least-once delivery becomes one delivery per event. I also
moved the threshold check from a hard-coded `500000` outside the order
transaction to the company's setting inside it, with a partial unique index for
once-per-month.

## Likely questions

- **Why an outbox and not send directly?** The send is outside the database
  transaction; a crash between commit and send would lose the event. The outbox
  makes the event part of the commit.
- **Why a queue?** A slow or down webhook must not slow `create_order`.
- **Why webhooks?** A remote, stateless server can always POST to an https URL;
  the client does not need to stay connected.
- **Why a Neon table for subscriptions instead of a Durable Object?** A
  company-wide threshold event must reach every subscribed user. One RLS query
  over the company's rows does that without enumerating users' objects. The
  trade-off is a table and a round trip per delivery; the step's DO default is
  the alternative.
- **What happens to a removed user's event?** The consumer re-checks membership;
  if the user is gone it stops delivery and acks. The event remains readable by
  the company through the fallback.
- **What if the same event is delivered twice?** The event id is the webhook id
  and the claim makes the second delivery a no-op, so subscribers can also
  deduplicate on it.
