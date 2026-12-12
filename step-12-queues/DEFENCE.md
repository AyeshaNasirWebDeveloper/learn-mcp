# Step 12 defence notes: background order imports with Cloudflare Queues

These notes explain the design so it can be defended in a code walkthrough. Every file named here is in `step-12-queues/`. The three points below are written in the first person for practice; read them, check them against the code, and change any sentence you could not explain yourself. Sections 1 to 11 are the technical detail behind them.

## My three defence points

### Point 1: Background processing with Cloudflare Queues

I implemented the order import so it runs in the background instead of inside one tool call. `bulk_import_orders` checks the CSV header, the size and each line, records one row in the `imports` table, cuts the data rows into messages of exactly 50 and sends them to the `learn-mcp-step-12-order-imports` queue. It returns an import ID straight away and never waits for the inserts. The same Worker that serves `/mcp` has a `queue()` handler that receives the messages in batches and writes the orders to Neon. I chose a queue because an import is many independent pieces of work. A single request would hit time limits, keep the chat waiting, and leave half an import with no record if it failed. In the live test, a 120-row file was accepted at once and finished in about ten seconds as 116 imported and 4 failed rows, in both Claude and ChatGPT. I would use a Workflow instead if the job were one ordered sequence with waits, and that is what Step 13 is for.

### Point 2: Security and multi-tenant isolation

I designed the import so a background message can never widen anyone's access. Every message carries the step 7 tenant envelope (company, user, request id), which I build from the verified token and never from tool input. The envelope only says who started the work. It is not proof of authority. For every message the consumer reads the `member` table in D1 again and requires the user to still be a member of that company with the admin role. It then uses the tenant router, so the shared or the dedicated database is chosen from the company, with `app.tenant_id` set in each transaction and row-level security on the new `imports` and `import_rows` tables. The import must exist in that company and belong to that user. In the live test I demoted the person who started an import after its first batch. The remaining 70 rows were refused with the reason "no longer an admin", Neon held exactly 48 orders, and nothing was written after the demotion. A status lookup for another company's import ID gave the same "not found" message in both directions, from Claude and from ChatGPT.

### Point 3: Reliability, retries and idempotency

Queues deliver at least once, so I made every write safe to repeat. Each batch transaction first locks the import row, then skips row numbers that are already recorded, and writes the order, its line and the row result together. Order ids are deterministic (`IMP-<import id>-<row number>`), and the primary key `(org_id, import_id, row_number)` allows one outcome per row. The counters on the import are recomputed from the recorded rows, never incremented, so a repeated batch cannot inflate them. I separated transient failures (database or network down), which retry after 30, 60 and 120 seconds, from permanent ones (a bad row), which are recorded as failed with a reason and are not retried. After 3 retries Cloudflare moves the message to the dead-letter queue, where my second consumer records its rows as failed so the import still finishes. In the live test, with a simulated database outage, all 120 rows were marked failed about 3 minutes 40 seconds after the import started, with no orders written. `get_import_status` shows the counts and the first 20 failed rows with their reasons, which is how I would investigate a failed import.

## What I should be honest about in the defence

- The retry, dead-letter and removed-member tests used a temporary fault switch (`IMPORT_FAULT_INJECTION`) and a helper script that changed one role in the auth database. I turned the switch off again in the final deploy.
- GitHub CI had not run when I wrote this; it has since run on GitHub and passed (11 of 11 runs). My dashboard screenshot shows the Worker, its queues, bindings and deployments, but I did not inspect queue metrics, a backlog or log entries. Messages entering the queue were shown only by the consumer processing them.
- The dead-letter consumer has no dead-letter queue of its own, and an import is one order per CSV row.

## 1. Why a queue

Stockroom's new customers arrive with years of orders in a CSV file. Inserting thousands of rows inside one tool call would hit the Worker's request limits, keep the chat waiting and, if it failed half way, leave a half-imported file with no record of which rows made it.

A queue splits the job into many small, independent pieces of work. The tool records the import, puts its rows on the queue in batches and answers within a second with an `import_id`. The same Worker then processes the batches in the background, at a pace Neon can handle, retries what fails and sets aside what keeps failing.

## 2. Producer and consumer

| Role | Code | What it does |
| --- | --- | --- |
| Producer | `src/imports/tools.ts` `bulk_import_orders` | Rate limit, admin check, CSV file checks, `INSERT` into `imports`, then `sendBatch` of messages of 50 rows each, then returns the `import_id`. |
| Consumer | `src/index.ts` `queue()` -> `src/imports/consumer.ts` `handleImportBatch` | For each message: validate, re-check authority, route to the company's database, process the rows in one transaction, then `ack()` or `retry()`. |
| Dead-letter consumer | `handleDeadLetterBatch` | Records each unprocessed row of a dead-lettered message as failed so the import still finishes. |
| Status | `get_import_status` | Reads `imports` and `import_rows` for the caller's own import. |

Both queues are bound in `wrangler.jsonc` to the same Worker that serves `/mcp`. The `queue()` handler checks `batch.queue` and ignores (acks and logs) any queue it does not own, so a later step that copies this code cannot silently consume Step 12's messages.

The import row is written before anything is queued, so a consumer can never receive a message for an import it cannot find.

## 3. Message shape and batching

```json
{
  "v": 1,
  "envelope": { "orgId": "<from token>", "userId": "<from token>", "requestId": "<per request>" },
  "importId": "<uuid>",
  "batch": 0,
  "rows": [{ "n": 1, "f": ["2024-03-14", "105", "131", "4"] }]
}
```

- Exactly 50 rows per message (the last message may be shorter): `src/imports/messages.ts`.
- The body is checked with a strict Zod schema (`ImportMessageSchema`) on arrival. Unknown keys, a malformed envelope or a non-UUID import id make it "not one we built", so it is dropped with an error log, because retrying it can never succeed.
- Size limits keep every message far under the Queues limits: at most 2,000 rows, 200,000 characters, 200 characters per line, and 10 messages per `sendBatch` call.

Consumer settings (`wrangler.jsonc`): `max_batch_size` 10, `max_batch_timeout` 5 s, `max_retries` 3, `retry_delay` 30 s, `max_concurrency` 5, `dead_letter_queue` `learn-mcp-step-12-order-imports-dlq`.

## 4. At-least-once delivery and idempotency

Cloudflare Queues can deliver the same message more than once (a retry after a timeout, or a consumer that crashed after writing but before acking). So every write must be safe to repeat. Three layers make it so:

1. **Lock first.** Each batch transaction starts with `SELECT ... FROM imports ... FOR UPDATE`. Two deliveries of the same import run one after the other, never interleaved.
2. **Skip what is done.** Inside the lock, the consumer reads which row numbers already have an `import_rows` entry and processes only the others. The order, its line and the `import_rows` entry are written in the same transaction, so they commit together or not at all.
3. **Deterministic ids.** An imported order's id is `IMP-<import id>-<row number>`, so even a row that slipped past step 2 would hit the `orders` primary key (`ON CONFLICT DO NOTHING`), and the `import_rows` primary key `(org_id, import_id, row_number)` allows one outcome per row.

Counters are never incremented. After every batch they are recomputed from `import_rows` (`REFRESH_IMPORT_SQL`), so a repeated batch cannot inflate them. The status follows from the counts.

Proof: `tests/imports/consumer.test.ts` (duplicate and concurrent deliveries), and `tests/imports/import-db.integration.test.ts` (two real connections delivering the same 50-row batch at the same moment on Neon).

## 5. Retry or permanent failure

| Situation | Treatment | Why |
| --- | --- | --- |
| Neon or D1 unreachable, connection dropped, Postgres classes 08, 53, 57P01-03, 40001, 40P01, 57014 | `message.retry({ delaySeconds })` with 30, 60, 120, 240 s up to 300 s | It may work later. |
| Invalid row (missing value, bad date, unknown customer or product) | Row recorded as failed with a reason, message acked | It will fail the same way every time; the good rows still import. |
| Malformed message | Acked and logged | It was not built by this server. |
| Import not in the envelope's company, or not the envelope's user | Acked and logged as refused | Only a forged or corrupted message can do this. |
| Authority revoked | Rows recorded as refused, import stopped, acked | Retrying would not give the authority back. |
| Unexpected permanent error (constraint, routing) | Rows recorded as failed, acked | The import must still finish. |

`isTransient()` in `src/imports/consumer.ts` makes the decision. An error with a Postgres code is transient only for the classes listed above; an error with no code is a network or platform failure and is retried.

## 6. Dead-letter queue

After the first delivery and 3 retries, Cloudflare moves the message to `learn-mcp-step-12-order-imports-dlq`. The same Worker consumes it and records every not-yet-recorded row of that message as failed with the reason "this row's batch failed 4 times because the database was unavailable". This is idempotent too (the same skip-what-is-done rule), so a duplicate DLQ delivery changes nothing, and a DLQ copy of a batch that was in fact processed changes nothing.

The dead-letter consumer writes no orders, so it needs no user authority. It runs as the server's own service identity for that company's bookkeeping, and the log line says so. It has no dead-letter queue of its own; if it fails 3 times the message is gone, so its error log is the last record.

## 7. Tenant envelope and runtime authorization

The envelope is built by `tenantEnvelope(ctx)` (step 7's `src/tenant.ts`) from the verified token of the person who called the tool. No tool argument can name a company or user; `findTenantArgumentInRpc` refuses `org_id` and similar keys before any handler runs.

The consumer never trusts the authority that existed when the import started. For every message it calls `resolveTenant(env.AUTH_DB, envelope)`, which reads the `member` table in D1 now:

- not a member any more: rows refused, import stopped with "no longer a member";
- demoted to member: rows refused, import stopped with "no longer an admin";
- once stopped, later batches stay refused even if the person is added back, so a stopped import never resumes on its own.

Only admins may import (`IMPORT_ROLE`). A bulk import of years of history is an administrative act, unlike `create_order`, which members can use.

## 8. Shared and dedicated routing

The consumer uses the step 7 tenant router: `dbForTenant` (user path) or `dbForCompany` (bookkeeping path), both through `connectionStringFor()`. A shared-tier company goes to `HYPERDRIVE` (shared tables, forced row-level security), a dedicated company to its own `HYPERDRIVE_ENTERPRISE` database. Every transaction sets `app.tenant_id` with `set_config(..., true)`, and every query also has `org_id = $1`. Migration 0011 adds `imports` and `import_rows` to both databases with the same `tenant_isolation` policy, and its guard checks all sixteen company tables.

## 9. Queue or Workflow

| Use a Queue when | Use a Workflow (Step 13) when |
| --- | --- |
| The job splits into many independent pieces, any order, each retried on its own. | The job is one sequence of ordered steps with waits, and its state must be checked as a whole. |
| Example: 2,000 CSV rows in 40 batches. | Example: import, then wait for an approval, then send a summary email. |

The order import is many independent batches, so a queue fits. Step 12 does not use Workflows.

## 10. Design decisions

- **One order per CSV row.** Simple and idempotent by row number. Multi-line historical orders would need an order reference column and grouping across batches, which breaks the "each message is independent" property. Noted as a limitation.
- **Catalog price, not a price column.** The same rule as `create_order` (price copied inside the transaction). A historical price column is a possible extension.
- **Counters recomputed, not incremented.** Correct under redelivery by construction.
- **Admin-only import, own-imports-only status.** Least privilege; the README asks for the signed-in user's imports only.
- **Messages handled one at a time inside a batch.** Each message is acked or retried on its own, so one bad message never forces redelivery of the good ones.
- **Fault injection switch.** `IMPORT_FAULT_INJECTION` is `"off"` in `wrangler.jsonc`. It exists only to watch the retry and dead-letter path live, through one temporary deploy with `--var IMPORT_FAULT_INJECTION:transient-db`.

## 11. Questions a reviewer may ask

- **What happens if the Worker crashes after inserting a batch but before `ack()`?** The message is redelivered; the lock and the `import_rows` check find every row already recorded, nothing is written and the message is acked.
- **Can a queue message write into another company?** No. The import must exist in the envelope's company (row-level security hides others), must belong to the envelope's user, and the user must be an admin of that company right now.
- **Why not `ctx.waitUntil`?** It has no retries, no dead-letter queue and a short time limit after the response.
- **How does the model know when to stop polling?** `get_import_status` returns `finished: true` for completed, completed_with_errors, refused and failed.
