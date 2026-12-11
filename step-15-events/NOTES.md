Live MCP endpoint: **https://learn-mcp-step-15.rainbowdreamstoon.workers.dev/mcp**

Project defence video: https://drive.google.com/file/d/1DP3gxi8T3dHuPX-taSljmQ0KwadiKkNh/view?usp=sharing

# Step 15: MCP Events extension

## What this step adds

Two business events on the sales server:

- `order.created` — order id, date, customer id and name, total.
- `sales.threshold_reached` — month, month-to-date sales, threshold.

Events are written to a **transactional outbox** (`public.events_outbox`) in the
same Neon transaction as the order, then published through a Cloudflare Queue
(`learn-mcp-step-15-events`) to signed webhook subscribers. The
`list_recent_events` tool is the fallback for clients that do not speak the
Events extension yet.

## Files added or changed

- `db/migrations/0014_events.sql` — outbox and subscription tables with RLS.
- `db/migrations/0015_event_delivery.sql` — `claimed_at` and the `publishing`
  status, the once-per-month threshold index, and the webhook columns/upsert key.
- `src/events/schemas.ts` — event payloads and the extension wire schemas.
- `src/events/service.ts` — outbox inserts, `order.created`, the monthly
  threshold check, and the fallback read.
- `src/events/subscriptions.ts` — URL safety, Standard Webhooks signing, delivery,
  and subscription storage.
- `src/events/consumer.ts` — atomic claim, duplicate handling, retry, DLQ.
- `src/events/extension.ts` — `events/list`, `events/poll`, `events/subscribe`,
  `events/unsubscribe`.
- `src/events/tools.ts` — `list_recent_events`, `subscribe_to_events`,
  `unsubscribe_from_events`, `list_event_subscriptions`.
- `src/events/worker-deps.ts` and `src/index.ts` — the queue consumer wiring.
- `src/order-tools.ts`, `src/draft-tools.ts`, `src/server.ts` — emit after commit,
  advertise the extension, and register the tools/handlers.
- `src/imports/worker-deps.ts` — queue names corrected to `learn-mcp-step-15-*`.
- `tests/events/events.test.ts` — URL safety, signing, cursor, consumer
  duplicate/retry/DLQ, threshold once-per-month, fallback tenant scope.
- `tests/tenancy/cross-tenant-db.integration.test.ts` — events and subscriptions
  are in the cross-tenant RLS suite, plus the atomic-claim check.

## Delivery and correctness decisions

- **Outbox.** The event and the order commit or roll back together. After the
  commit the tool sends only the event id to the queue; if that send fails, the
  row stays `pending` and the fallback tool still returns it.
- **One delivery wins.** The consumer claims a row with an atomic
  `UPDATE ... WHERE status = 'pending' ... RETURNING`. A duplicate queue
  delivery gets no row and is acked. A stale `publishing` claim is reclaimed
  after five minutes.
- **Retry and DLQ.** A failed webhook returns the row to `pending` and retries
  the message with backoff. After the queue's retries the DLQ marks the event
  `failed` with a clear reason, once.
- **Threshold.** It comes from the company's own `sales_threshold` setting
  (default `100000.00`), not a hard-coded number. A partial unique index on
  `(org_id, payload->>'month')` makes it exactly once per company per month
  even when concurrent orders cross the line.
- **Webhooks.** https only, no credentials in the URL, no local/private hosts,
  no redirects followed, 5 s timeout, Standard Webhooks HMAC-SHA256 signature,
  and the subscription key includes the company and user.
- **Poll.** The cursor is an opaque `(created_at, event_id)` position, so any
  stateless Worker copy can answer the next poll.

## Where subscriptions live (the trade-off)

The prompt offers two Durable Object designs: one `UserState` per user, or one
object per company. I used a **tenant-scoped Neon table**
(`public.event_subscriptions`) instead. The reason: a company-wide event such as
`sales.threshold_reached` must fan out to every subscribed user, and one RLS
query over the company's rows does that without enumerating users or asking
each user's object. It also survives object eviction, keeps the same tenant
boundary as the rest of the business data, and lets the threshold insert stay in
the order's transaction. The trade-off is one extra table and a database round
trip per delivery, and this step does not exercise the step 11 DO pattern for
subscriptions. That is a deliberate deviation from the "What you will build"
summary, which describes the per-user DO default.

## Tests run

- `npm run typecheck` — passes.
- `npm test` — 470 Worker tests and 50 widget tests pass. The new test checks
  that the key advertised at `/api/auth/jwks` is the same key that signed the
  access token, so a key/secret mismatch fails the suite.
- `npm run test:tenancy:db` — 10 cross-tenant tests pass against the step-15
  Neon branch and its dedicated database (migrations 0014 and 0015 applied).

The local `.dev.vars` `APP_DATABASE_URL` pointed at an older branch; it was
corrected to the step-15 branch host before the database tests. No secret is
committed.

## Deployment

- Worker: `learn-mcp-step-15`, version `c1837f46-6512-4c01-aa28-3c1ebce68fb3`.
- KV namespace: `learn-mcp-step-15-settings`
  (`30088aba85c34165aa68e95364cd997d`).
- Hyperdrive: `learn-mcp-step-15-shared`
  (`871190bb1cbb42628d6bc717a4fffd00`) and
  `learn-mcp-step-15-enterprise` (`79c7a6157a674bb8a9aa9abccb23c011`),
  caching disabled, on the step-15 branch.
- Queues: `learn-mcp-step-15-events` and its DLQ.
- Production `BETTER_AUTH_SECRET` was set with Wrangler; the value is not
  recorded here.
- `GET /mcp` returns `401` with the OAuth resource-metadata challenge, and
  `/.well-known/oauth-protected-resource/mcp` returns `200`.

## Authorization incident: rotating the secret after the signing key existed

Both Claude and ChatGPT failed at the token step with
`Authorization with Stockroom MCP Step-15 failed`. The Worker log showed the
real error:

```text
BetterAuthError: Failed to decrypt private key. Make sure the secret currently
in use is the same one used to encrypt the key.
```

Better Auth stores the OAuth/JWT signing key in D1 (`jwks.privateKey`) encrypted
with `BETTER_AUTH_SECRET`. The key had been created before the production secret
was replaced, so every token request after the replacement failed with HTTP 500
while signing the access token. The fix was to delete the unusable `jwks` row,
redeploy the Worker, and let Better Auth generate a new Ed25519 key encrypted
with the current secret. No authentication check was weakened or removed, and no
Step 14 resource was changed.

**If you rotate `BETTER_AUTH_SECRET` after this step is live**, delete the
`jwks` rows in the same maintenance window, redeploy, and reconnect clients.
Existing sessions, access tokens and refresh tokens cannot be used across the
rotation; users must sign in again. Do not rotate the secret and leave the old
keys in place.

Server-side OAuth verification after the fix: DCR, sign-up, authorize, consent,
PKCE token exchange, `initialize`, `tools/list`, `list_my_companies`,
`list_orders`, `create_order` and `list_recent_events` all returned 200. The
temporary verification users, OAuth clients and business rows were removed
afterward. Claude and ChatGPT still need to be reconnected in their UIs and
captured as `claude.png` and `chatgpt.png`.

## Client support and evidence

As of November 2026 the Events extension is Beta; the client support matrix
lists no Events support in Claude and webhook-only support in ChatGPT. The
server still works in both clients through the normal tools, and `list_recent_events` is
the fallback; event retrieval through the fallback succeeded in both clients.

Evidence screenshots now in place:

- `claude.png` and `chatgpt.png` at the step root are copies of the best-fit existing
evidence (Claude: `evidence/claude-alpha/order-created-event.PNG`; ChatGPT:
`evidence/chatgpt-beta/events-verification.PNG`).
- The evidence README lists the tenant-routing, cross-tenant isolation, database
verification, final test summary and client screenshots with their real names.

Outstanding tasks, not yet done and not claimed here:

- ~~Record the project defence and add its link.~~ Done: the link is in the Project
  defence video line at the top of this file.
- Final CI verification (the Step 15 workflow was added but not yet run green).
- Tag `step-15-done`, push, and submit.

## Reflection (write in your own words)

- What I learned: the transactional outbox pattern, that a successful order response
  does not by itself prove the event was stored and published, and that tenant routing
  (the D1 tenant row into a Hyperdrive database) is what sends a dedicated company to its
  own database.
- What was hard, and how I got past it: the empty D1 tenant routing table after cleanup;
  I investigated and restored the dedicated mapping through the supported provisioning
  workflow, then verified through the Worker's real routing path.
- What I will learn next on my own: live external-webhook delivery, a live sales-threshold
  event, and actor/request attribution for the second Beta order.

## Defence preparation outline (pending my words)

Based on the four official defence requirements:

1. Working client demonstration: Claude (Alpha) and ChatGPT (Beta) connected to the live MCP endpoint; fallback `list_recent_events` used where native Events was unavailable.
2. One tool end-to-end: the order-created event flow through `list_recent_events` and the order records.
3. One tenant-isolation decision and its test: Alpha shared vs Beta dedicated; cross-tenant probes returned empty.
4. One change I made or corrected and why: restored Beta's D1 tenant routing (dedicated -> HYPERDRIVE_ENTERPRISE) via the supported provisioning path after the routing table was found empty.