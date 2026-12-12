**Live MCP URL (Step 13): https://learn-mcp-step-13.rainbowdreamstoon.workers.dev/mcp**

# Step 13 notes: durable sales reports with Cloudflare Workflows

Status: built, deployed and verified live, both from the command line (section 9) and in Claude and ChatGPT with screenshots (sections 11 and 12). Update (2026-12-12): the GitHub CI workflow has since run on GitHub and passed, including on the `step-13-done` commit `bd05723` (9 runs, 9 successes); the step was committed, tagged `step-13-done` and pushed by Ayesha. The submission form is filled once for the whole bootcamp. Remaining items are listed in section 13.

Project defence video: not required for this step (the milestones are Steps 4, 8, 10, 15, 18 and 21). `DEFENCE.md` is kept for practice.

| Item | Value |
| --- | --- |
| Worker | `learn-mcp-step-13` (workers.dev subdomain `rainbowdreamstoon`) |
| Cloudflare account | `43c92896f321c0aeccfcc54e7dde0d63`, confirmed with `wrangler whoami` before creating resources and before deploying |
| Live version | `2caad131-51d6-4609-9aed-2de31cdff706` (the deploy created `ad4640de-39b9-4548-9849-813f06ba1f28`; setting the `BETTER_AUTH_SECRET` secret created the live version) |
| Workflow | name `learn-mcp-step-13-sales-report`, binding `SALES_REPORT_WORKFLOW`, class `SalesReportWorkflow` (`src/reports/workflow.ts`) |
| D1 (auth only) | `learn-mcp-step-13-auth` (`5ac7c73e-a4d9-4259-abda-6132009a6a10`), migrations 0001 and 0002 applied |
| KV | `learn-mcp-step-13-settings` (`2c4d193766044c65909071221f16f7f5`) |
| Queues (kept from Step 12, renamed) | `learn-mcp-step-13-order-imports`, `learn-mcp-step-13-order-imports-dlq` |
| Hyperdrive (caching disabled, as `stockroom_app`) | `learn-mcp-step-13-shared` (`308209d58eb94533b23d4be6d681730b`, database `neondb`), `learn-mcp-step-13-enterprise` (`2a2d8f4ca1104297915e6508a03c1d23`, database `stockroom_enterprise`) |
| Neon | project `learn-mcp-steps` (new, created by Ayesha), Step 13 branch `br-autumn-firefly-bespm01r` |
| Secret | `BETTER_AUTH_SECRET`, set from a freshly generated value that was never shown |

## 1. What was copied from Step 12

The whole server: Better Auth with OAuth and the organization plugin (Step 4), the tenant module, tenant envelope and tenant router with shared and dedicated Neon databases (Step 7), forced row-level security and the `stockroom_app` connector role (Step 6), the sales, order, retrieval, draft and import tools, the `UserState` Durable Object, the order-import queues, the MCP Apps widgets and Skills over MCP. The 156 tracked files of `step-12-queues/` were copied, except its README, NOTES, DEFENCE and screenshots. Every name that deploys or connects was changed to Step 13 (Worker, package, MCP server name, D1, KV, queues, Hyperdrive, setup scripts). Comments that only record history were left alone. The Step 12 branch `br-crimson-bonus-be5odyek` was added to the protected-branch lists of the scripts and DB tests, so Step 13 tooling refuses to run on it. `step-12-queues/` was not modified, and Steps 06 to 12 were not redeployed.

## 2. What is new in Step 13

| Piece | File |
| --- | --- |
| Workflow class and job (stages, retries, approval wait, authority re-check) | `src/reports/workflow.ts` |
| Report SQL, guarded status changes | `src/reports/store.ts` |
| Pure report math: per-page partials, keyset cursor, merge, whole cents | `src/reports/aggregate.ts` |
| Zod schemas: Workflow params, approval event, tool input and output | `src/reports/schemas.ts` |
| Tools `start_sales_report`, `get_report_status`, `approve_report` | `src/reports/tools.ts` |
| Wiring | `src/server.ts`, `src/index.ts` (exports `SalesReportWorkflow`), `wrangler.jsonc` (`workflows` block) |
| Migration | `db/migrations/0012_sales_reports.sql` |
| Data copy from Step 12 into the new Neon project | `scripts/copy-from-step-12.mjs` |
| Tests | `tests/reports/*` |
| CI | `.github/workflows/step-13-cloudflare-workflows.yml` (outside the step folder, same pattern as Step 12) |

Existing files changed because the server grew: the rate-limit test now also lists the two new write tools (`tests/durable-objects/draft-tools.test.ts`). The DB tests expect 12 migrations and 17 company tables (`test/sales-db.integration.test.ts`, `test/data-matrix.integration.test.ts`, `tests/tenancy/cross-tenant-db.integration.test.ts`). `scripts/set-app-role-password.mjs` now lists `imports`, `import_rows` and `reports` with their exact grants. No assertion was weakened.

## 3. Architecture and lifecycle

```
start_sales_report ──> INSERT reports (status running) ──> SALES_REPORT_WORKFLOW.create({ id: rpt-<uuid>, params })
                                                            returns run_id at once
SalesReportWorkflow (same Worker):
  init-report ─> read-orders-page-1..N ─> compute-summaries ─> save-report ─> mark-awaiting-approval
  ─> waitForEvent("manager-approval", 24 hours) ─> revalidate-authority ─> publish-report
                       │ timeout                        │ not allowed
                       └─> mark-expired                 └─> mark-refused
  any step out of retries ─> mark-failed, instance errored
get_report_status: reports row (RLS) first, then instance.status()
approve_report:    reports row (RLS) first, admin check, status check, then instance.sendEvent()
```

The params carry only ids: `{ v: 1, envelope: { orgId, userId, requestId }, reportId, year }`. The envelope is the Step 7 tenant envelope built from the verified token. No role or decision is passed in.

## 4. The stages, and why each is safe to retry

| Step | Work | Retry safety |
| --- | --- | --- |
| `init-report` | re-checks the requester in D1; upserts the row by instance id; checks the row matches the params | `ON CONFLICT (workflow_instance_id) DO NOTHING`; stage moves only from `queued` |
| `read-orders-page-N` | keyset page of at most 200 orders after `(order_date, order_id)`, reduced to a partial; progress update | orders are only read; progress uses `GREATEST` |
| `compute-summaries` | merges partials into 12 months, the top 10 products and customers, totals | pure function of saved step results |
| `save-report` | writes the summary jsonb columns | `WHERE status = 'running'`; same values each time |
| `mark-awaiting-approval` | `running` to `awaiting_approval` | guarded update |
| `wait-for-manager-approval` | `step.waitForEvent`, type `manager-approval`, timeout `24 hours` | the engine stores the event |
| `revalidate-authority` | D1 only: approver admin of THIS company, requester still a member | read-only |
| `publish-report` | re-checks D1 again, then publishes or refuses | `WHERE status = 'awaiting_approval'`; a second publish changes nothing |
| `mark-refused`, `mark-expired`, `mark-failed` | final statuses with fixed reasons | guarded updates |

Retry policy for database steps: 5 retries, 10 s delay, exponential backoff, 2-minute timeout per attempt. Invalid params, a run whose row does not match, and more than 200 pages are `NonRetryableError`. State lives only in step results (the list of partials is rebuilt from saved page results on replay), and step names are fixed or come from the loop counter.

## 5. Tenant isolation

- No tool argument names a company or user. The Step 7 guard refuses `org_id`, `user_id` and similar (tested for `start_sales_report`).
- `reports` carries `org_id` under forced row-level security with the same `tenant_isolation` policy (USING and WITH CHECK on `app.tenant_id`). `stockroom_app` has SELECT, INSERT and UPDATE only. Every query also filters `org_id = $1`.
- The Workflow picks the company's database from the D1 `tenant` table (shared pool or dedicated database) through the same tenant router, with `app.tenant_id` set in every transaction.
- `get_report_status` and `approve_report` look the run up in the caller's company BEFORE asking the engine. Another company's run id gives the same "not found" sentence as an unknown id, and the engine is never asked about it.

## 6. Approval and authority at run time

`approve_report` requires an admin (role read from D1 for that request) of the run's own company and a run in `awaiting_approval`. It sends `{ approverId, requestId, approvedAt }`. The Workflow treats this as a request, not a permission. `revalidate-authority` reads D1 again, and `publish-report` reads it once more right before the UPDATE. Approver not a member of the company, approver no longer an admin, or requester no longer a member: each leads to `refused` with a fixed reason, and nothing is published. Running, published, refused, failed and expired runs each get a specific message from `approve_report`.

## 7. Database: new Neon project and migration 0012

Ayesha created a new Neon project, `learn-mcp-steps`, for Step 13. It could not be branched from the Step 12 branch, which is in the older project, so the new branch started empty (0 tables, no `stockroom_enterprise`, no `stockroom_app`; checked read-only before anything was changed). It was built up as follows:

1. `npm run db:create-tenant-dbs` created `stockroom_enterprise`. `npm run db:migrate:all` applied 0001 to 0012 to `neondb` and `stockroom_enterprise`; every migration's built-in guard passed.
2. `scripts/copy-from-step-12.mjs` copied the rows of the Step 12 branch. The source was read in one READ ONLY, REPEATABLE READ transaction (never written). Each destination database ran in one transaction: delete the rows the migrations had inserted, copy all rows with their ids, move the identity sequences past them, then compare every table's row count and md5 of all rows with the source, and commit only if all match. Result: 16 tables per database, **all matching**. Why 16 and not 17: after migration 0012 each database has 17 company tables (tables with `org_id`: 12 in `public`, including the new `reports`, and 5 in `staging`). `reports` is new in Step 13 and does not exist in Step 12, so there was nothing to copy into it (it starts empty). `public.schema_migrations` (no `org_id`) was not copied either: the destination has its own record of 0001 to 0012 from the migration runner, with the same checksums. For example `neondb`: orders 2515, order_items 4300, customers 120, products 168, policy_passages 82, imports 5, import_rows 600. `stockroom_enterprise`: orders 1870, order_items 3432.
3. The owner `DATABASE_URL` in `.dev.vars` was switched from the pooled host to the direct host, which the password script requires. `npm run db:app-password -- --branch br-autumn-firefly-bespm01r --rotate` set a new connector password (never shown): **140 of 140 smoke checks passed**, including the `reports` RLS checks.
4. Auth data: the Step 12 auth database's `user`, `organization`, `account`, `member` and `tenant` rows (2, 2, 2, 2, 1) were read and inserted into `learn-mcp-step-13-auth`, and the counts were checked after. Sessions, OAuth clients and tokens, and signing keys were not copied (they are tied to Step 12's URL and secret). Alpha and Beta sign in to Step 13 with their existing passwords, keep the same company ids, and so keep their data: Alpha (shared tier) has 762 orders, Beta (dedicated tier) 366.

Migration `0012_sales_reports.sql` adds `public.reports`: `report_id`, `org_id`, `workflow_instance_id` (UNIQUE, `rpt-<uuid>`), `requested_by`, `year`, `status` (running, awaiting_approval, published, refused, failed, expired), `stage`, `pages_read`, `orders_counted`, `monthly_summary`, `product_summary`, `customer_summary`, `totals` (jsonb), `approved_by`, `approved_at`, `published_at`, `refusal_reason`, `created_at`, `updated_at`. It has CHECKs (published needs a summary, approver and time; refused, failed and expired need a reason), a partial unique index allowing one open report per company and year, two lookup indexes, forced RLS, truncate protection and a guard that checks 17 company tables. Rollback is in the file header.

## 8. Tests actually run

| Command | Result |
| --- | --- |
| `npm run typecheck` (Worker and widgets) | exit 0 |
| `npm test` (Workers runtime, then widgets) | 22 files, **410 passed**; widgets 4 files, **32 passed** |
| `npm run eval:retrieval` | PASS (10/10 in top 3, 2/2 abstentions) |
| `npm run test:db` (real Neon, new branch, as `stockroom_app`) | first run: 9 files, **65 passed, 1 failed** (a wrong expectation in the new reports test, see below); after the fix that file was rerun alone: **6 of 6 passed**. The other 8 files (Step 05 to 12 DB tests, including the cross-tenant suite, now with `reports`) passed in the first run |
| `wrangler deploy --dry-run` | OK, 1301.88 KiB gzip |

Before any new code, the copied Step 12 suite passed unchanged: 357 and 32.

New tests (`tests/reports/`):
- `aggregate.test.ts` (9): exact cents, per-page partials, cursor, merge, ranking ties, empty year.
- `workflow-runner.test.ts` (22), the whole job with a fake engine and in-memory DB: named stages in order; 450 orders over 3 pages; monthly, product and customer totals equal a brute-force count, other years and other companies excluded; exact multiple of the page size; a failing page step retried without duplicates; a DB error rolled back and retried; a crash after `save-report` replayed without re-reading or re-saving; publishing twice changes nothing; retries exhausted marks `failed`; invalid or forged params are non-retryable and change nothing; expiry; an approval sent early is buffered; a member approver, another company's admin, an approver demoted after `revalidate-authority` but before `publish-report`, an approver demoted while waiting, and a removed requester are each refused and not published; the role is read fresh at both checks.
- `report-tools.test.ts` (14), over real MCP behind the real token check: schemas and annotations; start returns a run id and creates the instance with only ids; one open report per year; a failed create closes the row; bad year and `org_id`-style arguments refused; status for the own company, error name only, reasons; another company's run is "not found" and the engine is not asked; admin approves, member gets 403, other company's admin cannot approve, messages for running, published, expired, refused and failed; a failed event delivery is reported.
- `workflow-engine.test.ts` (8), the real local Workflows engine (`introspectWorkflowInstance`) with the Neon steps mocked and the D1 authority check real: publish path, demoted approver refused, other company's admin refused, event timeout leads to expired, a page step failing twice is retried, a step that never succeeds marks failed and the instance errors, bad params are fatal (`WorkflowFatalError`), and a duplicate instance id is refused.
- `reports-db.integration.test.ts` (part of `test:db`): keyset paging with 25-order pages equals one SQL aggregate, the lifecycle and double publish on real Postgres, one open report per year, another company cannot see, publish, refuse or create a report, no DELETE or TRUNCATE, the CHECK blocks publishing without a summary, and both databases have the policy.

One DB test was corrected after its first real run: it expected `initReport` from another company to throw, but it correctly returns `mismatch` (the UNIQUE id makes the insert do nothing and RLS hides the row). The assertion now checks for `mismatch` and that the owner's row is unchanged.

CI: `.github/workflows/step-13-cloudflare-workflows.yml` was added. It had not run when this was written; it has since run on GitHub and passed (9 of 9 runs, including the `step-13-done` commit `bd05723`; checked 2026-12-12).

## 9. Live verification (command line, after the deploy)

- `/mcp` without a token: HTTP 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. The protected-resource metadata names `/mcp` and `/api/auth`; the authorization-server metadata and `/sign-in` return 200.
- `wrangler workflows list`: `learn-mcp-step-13-sales-report`, script `learn-mcp-step-13`, class `SalesReportWorkflow`.
- Step 12 still answers: `learn-mcp-step-12` `/mcp` returns 401 without a token. It was not redeployed.

Three real instances were started with `wrangler workflows trigger` (same params the tool sends) and approved with `wrangler workflows instances send-event`. Results were read with `wrangler workflows instances describe` and in Neon:

| Run | Result |
| --- | --- |
| `rpt-c4c6c9c9-3b56-4cdb-85b4-e57978eac0d3` (Alpha, shared, 2024) | 3 pages, 512 orders, 1811 units, revenue 719730.00, the same as an independent SQL aggregate. Waited at `wait-for-manager-approval`; approval by Alpha's admin: `revalidate-authority` `{ok:true}`, `publish-report` `{status:"published"}`, instance Completed in 32 s, row `published` |
| `rpt-5a99f6c2-347d-48b2-b5ad-9245be394998` (Beta, dedicated, 2025) | 2 pages, 250 orders, revenue 536650.00, matching SQL, written to `stockroom_enterprise` and not to `neondb`. Approval event naming Alpha's admin: `refused`, "not a member of this company", not published |
| `rpt-e924577a-ac5c-4488-b0cc-b2ade3fc7447` (Alpha, shared, 2025) | While it waited, the admin's D1 role was set to `member`, then the approval was sent: `refused`, "no longer an admin", not published. The role was set back to `admin` and checked |

Not done live: a step failure and retry (covered by the engine and runner tests, not repeated on Cloudflare), and the 24-hour expiry (tested with `forceEventTimeout`). The Cloudflare dashboard's Workflows page was not inspected and is not in a screenshot; the instance details came from `wrangler workflows instances describe`.

## 10. Limits and pricing (Cloudflare docs, read 2026-12-03)

Step result and event payload at most 1 MiB each. 1,024 steps per Workflow on Free, 10,000 by default on Paid; a report uses 7 steps plus one per page, capped at 200 pages. CPU 10 ms per step on Free, 30 s on Paid. Waiting instances use no CPU and do not count toward concurrency. `waitForEvent` timeout 1 s to 365 days. Instance ids at most 100 characters (ours are 40). Finished-instance state is kept 3 days on Free and 7 by default on Paid, so the `reports` row is the permanent record. Billing covers requests, CPU, storage and steps (Free: 100,000 requests and 3,000 steps per day).

## 11. Claude and ChatGPT

Ayesha connected the deployed `/mcp` URL in both clients and ran the same four prompts: start a 2024 report, check it, approve it, check it again. Then she asked each client for the OTHER client's run id. The results below were checked against Neon and `wrangler workflows instances describe`.

| Client, company | Run | What happened (screenshot), confirmed in Neon |
| --- | --- | --- |
| Claude, Alpha Traders (shared tier) | `rpt-456607bc-c783-4c58-964f-20aced295b00` | Start returned the run id. The first status check showed stage `waiting_for_approval` (status `awaiting_approval`) with 512 orders over 3 pages, revenue 719,730.00, 1,811 units. Approve, then a status check showed **Published**, stage `done`, workflow `complete`, with the monthly table and the top products and customers. Neon: `published`, `neondb`, approved 11:12:52 and published 11:12:53 UTC; instance Completed |
| ChatGPT (plugin @-mentioned in a new chat), Beta Retail (dedicated tier) | `rpt-d1e65bb1-5d68-4e31-ba28-7f44027c2a49` | Start returned the run id. Status showed awaiting approval with 1 page, 116 orders, revenue 163,225. Approve answered "approval sent" with status still awaiting approval (correct: the Workflow publishes a moment later). The next status check showed published, with the monthly chart and the top five products and customers. Neon: `published` in `stockroom_enterprise` and absent from `neondb`, approved 11:13:22 and published 11:13:23 UTC; instance Completed |
| Cross-company, both directions | Claude asked for Beta's run id; ChatGPT asked for Alpha's | Both clients got "No sales report with this run ID was found" (shown as not found / Record not found). No data from the other company was shown |

Observations:
- While a report waits for approval, the engine reports the instance as `running`. Claude's answer pointed this out ("the underlying workflow still shows as running while it waits"); `wrangler workflows instances describe` shows the same. The report row's `awaiting_approval` status is the one the model should rely on.
- In both live runs the person who approved was also the person who started the report (the company's admin). The rule allows this; see section 13.
- Not tried in the clients: a non-admin member approving and a demoted admin. These were tested live from the command line (section 9) and in the automated tests.

## 12. Screenshots

- `claude.png`: Claude conversation "Year-end sales report 2024". It shows the start (run id), the status at `waiting_for_approval` with the totals, the approval, the published status with the monthly revenue and orders table, the top products and the top customers, and the refused lookup of the ChatGPT/Beta run id.
- `chatgpt.png`: ChatGPT conversation "Generate sales report" with the Stockroom Step-13 plugin. It shows the start (run id), the status awaiting approval with the processing results, the approval request submitted, the published status with the summary, the monthly revenue chart and table, the top five products and customers, the approved and published times, and the "Record not found" lookup of the Claude/Alpha run id.

Both were reviewed. They show run ids, company product and customer names, and figures only. No email addresses, tokens or connection strings are visible. No Cloudflare dashboard screenshot was taken for this step.

## 13. Not tested, and known limitations

- CI has since run and passed; the commit, tag `step-13-done` and push are done.
- Any member can start a report; only an admin can approve. The same admin may start and approve their own report (no four-eyes rule).
- Approval waits 24 hours, then the report expires and must be started again.
- One report covers one calendar year, not the company's fiscal year setting.
- A forged run (params that do not match their row) stops with a NonRetryableError, which the engine reports as `WorkflowFatalError`. Its row is left unchanged on purpose.
- The three live CLI runs and the two client runs left test reports in Alpha's and Beta's data (Alpha: two published, one refused; Beta: one published, one refused).

## 14. Reflection

1. **What I learned.** I learned how Cloudflare Workflows enable durable, multi-step background execution. I also understood how retries, saved execution state, approval events, and authorization revalidation work together to build reliable AI-powered business processes.
2. **What was difficult and how I overcame it.** The most challenging part was setting up a separate Neon project and safely migrating the existing Step 12 database structure and data without affecting the original project. I overcame this by carefully verifying migrations, row counts, foreign keys, and RLS policies. Testing tenant isolation and manager approval security also helped me understand the importance of authorization at every stage.
3. **What I will learn next independently.** I want to explore advanced Cloudflare Workflows, including parallel execution, failure recovery, observability, and more complex human-in-the-loop approval systems. I also want to build more production-ready AI applications using durable background workflows.
