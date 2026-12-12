**Live MCP URL (Step 12): https://learn-mcp-step-12.rainbowdreamstoon.workers.dev/mcp**

# Step 12 notes: background order imports with Cloudflare Queues

Status: documentation final. Built, deployed and tried live in Claude and ChatGPT (sections 12 to 15). Update (2026-12-12): the GitHub CI workflow has since run on GitHub and passed, including on the `step-12-done` commit `deb5d68` (11 runs, 11 successes); the step was committed, tagged `step-12-done` and pushed by Ayesha. The submission form is filled once for the whole bootcamp. Automated test evidence and live evidence are kept apart on purpose. Remaining items and limits are in section 17.

Project defence video: not required for this step (milestones are Steps 4, 8, 10, 15, 18 and 21). `DEFENCE.md` is kept for practice.

## 1. What was reused from Step 11

The whole server: Better Auth with OAuth, the D1 auth pattern, the tenant module and router (shared and dedicated Neon databases through Hyperdrive), forced row-level security, the sales, order, retrieval and draft tools, the `UserState` Durable Object and its 20-writes-per-minute limit, the MCP Apps widgets, Skills over MCP and the company playbook. Step 11's tracked files were copied here except its README, NOTES, DEFENCE and screenshots, and the Worker was renamed `learn-mcp-step-12`. Step 11 and earlier steps were not modified. The Step 11 branch `br-shy-wind-beetwosf` was added to the "protected branches" lists of the scripts and DB tests so they refuse to run on it.

## 2. What is new in Step 12

| Piece | File |
| --- | --- |
| CSV parsing and per-row checks (pure) | `src/imports/csv.ts` |
| Queue message schema, batching of 50, deterministic order ids | `src/imports/messages.ts` |
| All import SQL, idempotent batch processing | `src/imports/store.ts` |
| Consumers for the main queue and the dead-letter queue, retry rules | `src/imports/consumer.ts` |
| Real dependencies of the consumers (D1 authority check, tenant router) | `src/imports/worker-deps.ts` |
| `bulk_import_orders` and `get_import_status` | `src/imports/tools.ts`, `src/imports/schemas.ts` |
| `queue()` entry point of the Worker | `src/index.ts` |
| `dbForCompany` (router entry for work with no user request) | `src/tenant-router.ts` |
| Database migration | `db/migrations/0011_order_imports.sql` |
| Tests | `tests/imports/*` |
| CI | `.github/workflows/step-12-queues.yml` |
| Sample files | `sample-import-alpha.csv`, `sample-import-beta.csv` |

## 3. Architecture in plain words

`bulk_import_orders` is the producer. It checks the caller and the CSV, writes one row in `imports`, cuts the data rows into messages of 50 and sends them to the queue `learn-mcp-step-12-order-imports`, then returns an `import_id` straight away. It never waits for inserts. The same Worker that serves `/mcp` also has a `queue()` handler that receives the messages in batches in the background and writes the orders to Neon. A message that keeps failing is moved by Cloudflare to the dead-letter queue `learn-mcp-step-12-order-imports-dlq`, which the same Worker also consumes, so the rows are recorded as failed and the import still finishes. `get_import_status` reads progress from Neon.

## 4. The CSV format and file checks

Header exactly `order_date,customer_id,product_id,quantity`, then one order with one line per row. The price is copied from the company's catalog in the same transaction (the same rule as `create_order`).

File-level problems refuse the whole call before anything is queued: empty CSV, wrong or missing header, unclosed quote, a line over 200 characters, more than 200,000 characters, more than 2,000 rows. Row-level problems (missing value, bad date, a quantity that is not a whole number from 1 to 10,000, an unknown customer or product, wrong number of values) are carried in the message and recorded by the consumer as failed rows with a reason, while the good rows are imported. Row 1 is the first row after the header.

## 5. Message structure

```json
{ "v": 1,
  "envelope": { "orgId": "...", "userId": "...", "requestId": "..." },
  "importId": "<uuid>", "batch": 0,
  "rows": [ { "n": 1, "f": ["2024-03-14", "105", "131", "4"] } ] }
```

The envelope is the step 7 tenant envelope, built from the verified token. The body is checked with a strict Zod schema when it arrives; a message that is not one this server built is dropped with an error log, because retrying it can never succeed. At most 10 messages go in one `sendBatch` call.

## 6. Queue configuration (`wrangler.jsonc`)

| Setting | Main queue | Dead-letter queue |
| --- | --- | --- |
| Queue | `learn-mcp-step-12-order-imports` | `learn-mcp-step-12-order-imports-dlq` |
| Producer binding | `ORDER_IMPORTS` | none |
| `max_batch_size` | 10 | 10 |
| `max_batch_timeout` | 5 s | 5 s |
| `max_retries` | 3 | 3 |
| `retry_delay` (default) | 30 s | 60 s |
| `max_concurrency` | 5 | not set |
| `dead_letter_queue` | the DLQ above | none |

The consumer also chooses its own delay when it retries a message: 30 s, 60 s, 120 s, then 240 s up to a cap of 300 s. The `queue()` handler ignores (acks and logs) a batch from any queue it does not own, so a later step that copies this code cannot silently consume Step 12's messages.

## 7. Retries, permanent failures and the dead-letter queue

- **Retried:** database or network failures (no Postgres code, or classes 08, 53, 57P01-03, 40001, 40P01, 57014). The message is retried with a growing delay. After the first delivery and 3 retries Cloudflare moves it to the dead-letter queue.
- **Not retried, rows recorded:** invalid rows (failed, with a reason), revoked authority (refused), an unexpected permanent error (rows failed).
- **Not retried, dropped with a log:** a malformed message, or a message naming an import that is not that company's or not that user's.
- **Dead-letter consumer:** records every not-yet-recorded row of the message as failed with the reason "this row's batch failed 4 times because the database was unavailable", so the import reaches a final status. It writes no orders, so it needs no user authority; it runs as the server's own service identity for that company's bookkeeping. A duplicate dead-letter delivery changes nothing. The dead-letter consumer has no dead-letter queue of its own: after its own 3 retries a message is gone, and its error log is the last record.
- **Enqueue failure in the tool:** the import row is written before anything is queued. Batches that could not be sent are recorded as failed rows straight away, so the import can still finish, and the tool answers with how many batches were queued and how many rows were not.

## 8. Idempotency

Queues deliver at least once, so every write can be repeated safely:

1. Each batch transaction starts by locking the import row (`SELECT ... FOR UPDATE`), so deliveries of the same import run one after another.
2. Inside the lock, row numbers already recorded in `import_rows` are skipped. The order, its line and the `import_rows` entry are written in one transaction.
3. Order ids are deterministic (`IMP-<import id>-<row number>`) and inserts use `ON CONFLICT DO NOTHING`; `import_rows` has the primary key `(org_id, import_id, row_number)`.
4. The counters on `imports` are recomputed from `import_rows` after every batch, never incremented, and the status follows from the counts.

## 9. Tenant isolation and authority at run time

- No tool argument names a company or a user. The envelope comes from the verified token; the existing guard still refuses an `org_id` argument.
- The consumer re-checks authority for every message with `resolveTenant` (it reads the `member` table in D1 now). The user must still be a member of the envelope's company with the admin role, which is also the role needed to start an import.
- If the user was removed or demoted, the batch's rows are recorded as refused, the import is stopped with a reason, and nothing is written to `orders`. A stopped import never resumes on its own, even if the person is added back.
- The consumer uses the step 7 tenant router, so a shared company goes to the shared database and a dedicated company to its own database. Every transaction sets `app.tenant_id`, and every query also has `org_id = $1`. The import must exist in the envelope's company (row-level security hides other companies' rows) and belong to the envelope's user.
- `get_import_status` shows only the caller's own imports in the caller's company. An unknown id, another company's id and another user's id all give the same message.

## 10. Database changes

Migration `0011_order_imports.sql`, applied by `npm run db:migrate:all` to both databases of the step-12 branch (shared `neondb` and dedicated `stockroom_enterprise`).

- `public.imports`: `import_id`, `org_id`, `created_by`, `status` (queued, processing, completed, completed_with_errors, refused, failed), `total_rows`, `batch_count`, `succeeded_rows`, `failed_rows`, `refused_rows`, `stop_reason`, `created_at`, `updated_at`, `finished_at`; checks on counts and an index by creator.
- `public.import_rows`: one row per processed CSV row with `outcome` (inserted, failed, refused), `order_id` and `reason`.
- Forced row-level security with the same `tenant_isolation` policy as every company table, truncate protection, and a guard in the migration that now checks sixteen company tables. The connector role `stockroom_app` can SELECT, INSERT and UPDATE `imports` and SELECT and INSERT `import_rows`, and nothing else.
- Existing tables and data were not changed.

## 11. Infrastructure created for Step 12 (new Cloudflare account)

| Resource | Name or id |
| --- | --- |
| Worker | `learn-mcp-step-12`, workers.dev subdomain `rainbowdreamstoon` |
| Main queue | `learn-mcp-step-12-order-imports` (`72a40e15ef3448429b3c961f5d99b80f`) |
| Dead-letter queue | `learn-mcp-step-12-order-imports-dlq` (`99d877d94157427f9261b250ebe0ce45`) |
| D1 | `learn-mcp-step-12-auth` (`22dfb0a0-61b9-495d-bdad-3361ed62430d`), migrations 0001 and 0002 applied |
| KV | `learn-mcp-step-12-settings` (`f71271410f1f4f60a8eb7e98dc1cf7fe`) |
| Hyperdrive | `learn-mcp-step-12-shared` (`8ceb81a848874167ae2c0b21d3466ea3`), `learn-mcp-step-12-enterprise` (`90b5af27f85c4c65806d16b163b704f2`), caching disabled |
| Neon branch | `step-12` (`br-crimson-bonus-be5odyek`, parent step-11) |
| Secret | `BETTER_AUTH_SECRET` (set from a freshly generated value, never shown) |
| Final deployed version | `f794f76c-b56e-4db3-8e40-04d05ae71a8d` (fault injection `off`) |

Account `43c92896f321c0aeccfcc54e7dde0d63` was confirmed with `wrangler whoami` before every deploy. Step 11 stayed live and unchanged (its `/mcp` still returned 401 without a token after the Step 12 deploy). The connector password for `stockroom_app` was rotated for the step-12 branch (100 of 100 smoke checks passed).

**Temporary test deploys.** The variable `IMPORT_FAULT_INJECTION` is `off` in `wrangler.jsonc`. For the live tests, two short deploys used `--var` to set `transient-db-first` (version `bbf999c2`) and `transient-db` (version `19e2d610`). The final deploy `f794f76c` restored `off`; the deployed value was shown as `"off"` in the deploy output.

## 12. Tests actually run

| Command | Result |
| --- | --- |
| `npm run typecheck` (Worker and widgets) | exit 0 |
| `npm test` (Workers runtime plus widgets) | 18 files, **357 passed**; widgets 4 files, **32 passed** (final run after all code changes) |
| `npm run eval:retrieval` | PASS (10/10 found in top 3, 2/2 correct abstentions) |
| `npm run test:db` (real Neon, as `stockroom_app`) | run in two parts: 46 passed in the first run; the one failing file (`sales-db`, it expected 10 migrations and now there are 11) was fixed and passed 14/14 on rerun. `tests/imports/import-db.integration.test.ts` passed 6/6 |
| `wrangler deploy --dry-run` | OK, about 1294 KiB gzip |

New tests (`tests/imports/`): CSV and message checks (header, empty, malformed, oversized, bad rows, batch size 50, envelope); consumer tests (valid and bad rows, several batches, duplicate delivery, concurrent delivery, transient retry then success, permanent error, dead-letter once and twice, malformed message, removed member, demoted member, forged envelope, unknown queue, retry classification); tool tests over real MCP (batches of 50 with the token's envelope, bad files, member refused, enqueue failure, status progress, failure list capped at 20, another company cannot see the import). The unit tests use an in-memory import database; the real Postgres behaviour (catalog prices, redelivery writing nothing, two connections delivering the same batch at the same moment creating each order once, refusal, dead-letter mode, row-level security on both databases) is covered by the real-Neon test.

Existing tests were not weakened. Two existing checks needed a change because the server grew: the "every write tool is rate limited" test now also lists `bulk_import_orders`, and the DB tests now expect 11 migrations and 16 company tables.

CI: `.github/workflows/step-12-queues.yml` was added. It had not run when this was written; it has since run on GitHub and passed (11 of 11 runs, including the `step-12-done` commit `deb5d68`; checked 2026-12-12).

## 13. Live results

Ayesha signed in as Alpha Traders Admin (shared database, Claude) and Beta Retail Admin (dedicated database, ChatGPT). Each sample CSV has 120 rows (batches of 50, 50 and 20) with 4 deliberately bad rows: row 7 missing customer, row 33 quantity "abc", row 61 unknown customer 999999, row 90 impossible date.

| Test | Result (checked in Neon unless stated) |
| --- | --- |
| Claude, Alpha, import `a244a88b-3d04-4668-badf-1e37f1dd023f` | `completed_with_errors`, 116 imported, 4 failed with the expected reasons; 116 distinct orders and 116 lines in Neon; finished about 10 s after creation |
| ChatGPT, Beta, import `8019ce93-a85a-4cca-81ad-fb7dae6c9d23` | same counts and reasons, in the dedicated database; 116 distinct orders |
| Isolation, both directions (from the screenshots) | Claude asked for Beta's import and ChatGPT asked for Alpha's: both got "No import ... found among your imports in this company" |
| Retry (version `bbf999c2`, import `773f0830-...`) | batch 1 recorded at 08:49:09 UTC, batches 2 and 3 at 08:49:40 and 08:49:42 after one simulated failure each; final 116 imported, 4 failed, no duplicates |
| Admin removed mid-import (import `2aedf4d5-a91f-45ec-bf7b-6d819014eb51`) | a helper script demoted the starter to member in the auth database after batch 1; result `refused`: 48 imported, 2 failed, 70 refused, stop reason "no longer an admin"; exactly 48 orders in Neon; the role was then restored to admin |
| Dead-letter (version `19e2d610`, import `b068187d-29c8-4cfe-845c-c143d8c0e6f3`, ChatGPT, Beta) | import accepted with status `queued`; about 3 min 40 s later, `failed`, 120 failed rows with the dead-letter reason, 0 orders |

Several other runs of the same sample file happened while the helper scripts were being corrected (Alpha imports `0f9f0975-...` and `7cb5a276-...`, both 116 imported and 4 failed, as intended). They are extra demo orders in the Alpha database; they are test data, not an error.

What was **not** done: no queue metrics, message backlog or individual log entries were inspected in the Cloudflare dashboard (the dashboard screenshot in section 15 shows the Worker overview only; messages entering the queue are shown indirectly, by the consumer processing them, and the queues and their consumer bindings were confirmed with `wrangler queues list` and the deploy output); the widgets, skills, drafts and other Step 11 tools were not re-tried by hand in Claude or ChatGPT (they are covered by the automated tests, which passed); no tool-schema or rendering problem was seen in ChatGPT.

## 14. Screenshots

`claude.png` (Alpha: import, finished status, the four failed rows with reasons, and the refused Beta lookup) and `chatgpt.png` (Beta: import ID, completed_with_errors, 116 imported, 4 failed with reasons, and the refused Alpha lookup). Both were reviewed; they show import IDs only and no credentials.

`queues.PNG` (Cloudflare dashboard, Workers & Pages, `learn-mcp-step-12`, Overview tab, Production) is the only dashboard screenshot in the folder; there are no separate Worker Overview or Deployments files, because this one image shows both on one page. It proves what section 15 lists: the Worker, the queue count and one full queue name, four of its seven bindings, and its deployment history as the dashboard shows it. It does not show queue metrics, a backlog or log entries. The file has an upper-case extension (`.PNG`), unlike `claude.png` and `chatgpt.png`.

## 15. Cloudflare dashboard

### What the dashboard screenshot shows (`queues.PNG`)

Cloudflare dashboard, Workers & Pages, **learn-mcp-step-12**, Production, Overview tab (default account, workers.dev address `learn-mcp-step-12.rainbowdreamstoon.workers.dev`, "by rainbowdreamstoon"):

- **Queues: 2.** The two names listed on the Worker's diagram are `learn-mcp-step-12-order-imports` and a second name cut off by the screenshot as `learn-mcp-step-12-order-imports-…`. The full dead-letter name `learn-mcp-step-12-order-imports-dlq` is not readable in the image (it ends in "-…" after `imports`); it is confirmed by `wrangler queues list` (below). The image also does not say which queue is the dead-letter queue, or whether the Worker is a producer or a consumer of each; those facts come from `wrangler.jsonc` and the deploy output.
- **Bindings: 7.** Four are visible: `AI` (Workers AI), `AUTH_DB` (D1, `learn-mcp-step-12-a…`), `HYPERDRIVE` (`learn-mcp-step-12-s…`) and `HYPERDRIVE_E…` (`learn-mcp-step-12-e…`). The other three are below the fold and not visible; the queue producer binding `ORDER_IMPORTS`, the KV binding and the Durable Object binding are therefore not individually visible in the dashboard image (the count of 7 matches the seven bindings in `wrangler.jsonc`, but the image proves only the number and the four names above; `wrangler.jsonc` and the deploy output show the rest).
- **Observability:** Workers Logs **Enabled**, Workers Traces **Disabled**.
- **Metrics (last 24 hours):** 179 invocations, 14 ms CPU time, Errors 0 (shown with "No data" in the graph). These are Worker-level totals, not queue metrics.
- **Deployments:** the top of the list shows `f794f76c` **Ready** (16 minutes before the screenshot), then `19e2d610` Ready (22 minutes), `bbf999c2` Ready (43 minutes), `c87b7d67` Ready (8 hours), and a fifth row (Ready, 8 hours, Wrangler) that is cut off at the bottom of the image: its id is only partly readable and appears to begin `3e22f7e`, so it is not recorded here. The screenshot does not show the deployment dates, the version notes beyond "Manually deployed", or anything older than that row. All say "Manually deployed", source Wrangler, by rainbowdreamstoon. That `f794f76c` is the final deployment with the fault switch `off`, and that `19e2d610` and `bbf999c2` are the two temporary live-test deployments, is not shown in the image: it comes from the deploy output and the order of the deploys (section 11 and the Wrangler list below).

### Verified with Wrangler (CLI), not in the screenshot

- `wrangler queues list` showed both queues with the ids in section 11, and the deploy output listed "Producer for learn-mcp-step-12-order-imports", "Consumer for learn-mcp-step-12-order-imports" and "Consumer for learn-mcp-step-12-order-imports-dlq".
- `wrangler versions view` showed `IMPORT_FAULT_INJECTION` as `transient-db-first` for `bbf999c2`; the deploy output showed `transient-db` for `19e2d610` and `"off"` for `c87b7d67` and `f794f76c`.

### Not inspected in the dashboard

Individual queue pages (Messages, Metrics, Settings, backlog), the Worker's log entries and the Triggers tab were not opened and no evidence of them is in the folder. To look: Storage & databases (or Compute), Queues, pick a queue for its Metrics and Settings tabs; Workers & Pages, `learn-mcp-step-12`, Observability, Logs for the `order import` lines (request id, import id, batch and counts only, no company or user ids).

## 16. How this would change with MCP File Uploads

Here the CSV travels as text inside the tool call, so it passes through the model's context and has to stay small (limits: 2,000 rows, 200,000 characters). With the experimental File Uploads extension, the server would give the client an upload target, for example a pre-signed Cloudflare R2 URL under an `org:<orgId>:imports/<importId>.csv` key, and the client would send the file directly over HTTPS. `bulk_import_orders` would then take a file reference instead of text, check the key starts with the caller's `org:<orgId>:` prefix, and queue messages that carry the file's key and a row range instead of the rows. The consumer would read its range from R2 and the same idempotent write path (import id plus row number) would stay unchanged. The size limit could rise to far more than 2,000 rows. This is not built; it depends on client support.

## 17. Not tested, and known limitations

- GitHub CI has since run and passed; the commit, tag `step-12-done` and push are done.
- One order per CSV row (one line each). Multi-line historical orders need an order reference column and grouping across batches, which would break the "each message is independent" idea.
- Prices come from the current catalog, not from a column in the file.
- At most 2,000 rows per import and about 20 listed failed rows per status call.
- Only admins can import, and only the person who started an import can read its status.
- Imported orders are not removed by any tool; the extra demo imports in Alpha's and Beta's databases stay as test data unless Ayesha asks to delete them.
- Once an import is refused for lost authority, a later admin must start a new import for the missing rows.
- Claude's summary of the refused run said "row 62" for the unknown customer; the real row is 61. This was a slip in the model's wording, not in the server.
- The dead-letter consumer has no dead-letter queue of its own.

## 18. Reflection

1. **What I learned.** I learned that a background queue turns a long job into small, independent pieces of work, and that because delivery is at-least-once every write has to be safe to repeat. I learned to lock the import, skip rows that are already recorded, and recompute counters instead of adding to them, and that a queue message must carry the tenant envelope but never be trusted as proof of authority.
2. **What was hard and how I got past it.** The hardest part was proving authority is re-checked while an import is running: the first test attempts missed the 30-second window, so I had to keep repeating and fixing the test helper until the removal really landed between batches. I also had to learn to separate retryable failures (database down) from permanent ones (a bad row) and to test the dead-letter path with a temporary fault switch that I then turned off.
3. **What I will learn next on my own.** I will learn to read the queue's metrics and backlog in the Cloudflare dashboard, and to build the pre-signed R2 upload version of this import. I also want to learn how Workflows differ from queues, which is Step 13.
