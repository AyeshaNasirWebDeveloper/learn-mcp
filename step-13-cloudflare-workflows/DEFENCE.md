# Step 13 defence notes: durable sales reports with Cloudflare Workflows

These notes explain the design so it can be defended in a code walkthrough. Every file named here is in `step-13-cloudflare-workflows/`. Step 13 is not a milestone (the defence videos are for Steps 4, 8, 10, 15, 18 and 21), so these notes are for practice and for Step 15's defence, which builds on this one. The three points below are written in the first person. Read them, check them against the code, and change any sentence you could not explain yourself. Sections 1 to 12 give the technical detail behind them.

## My three defence points

### Point 1: A long, multi-stage job as a durable Workflow

A year-end sales report reads a whole year of orders, adds them up by month, product and customer, and then waits, possibly for hours, for a manager to approve it. That cannot run inside one tool call. I wrote it as a Cloudflare Workflow, `SalesReportWorkflow` (`src/reports/workflow.ts`). It is bound in the same Worker that serves `/mcp` as `SALES_REPORT_WORKFLOW`, under the workflow name `learn-mcp-step-13-sales-report`. The job is a series of named steps (`step.do`). The engine saves each finished step's result, so after a crash, a redeploy or a failed step, the instance resumes and does not redo finished work. `start_sales_report` records the report in Neon, creates the instance and returns its run id at once. `get_report_status` lets the model follow it, and `approve_report` sends the event that the waiting step needs.

### Point 2: Authority is re-checked at run time, not trusted from the past

The Workflow's params carry only ids: the step 7 tenant envelope (company, requester, request id), the report id and the year. They never carry a decision. `approve_report` checks that the caller is an admin of the run's company before it sends the approval event. The event names the approver, but the Workflow does not trust that. In `revalidate-authority` it reads the `member` table in D1 again, and it reads it once more inside `publish-report`, right before the write. The approver must still be an admin of the same company, and the requester must still be a member. If either right is gone, the report ends as `refused` with a fixed reason and is not published. Tests cover a demotion between the approval and the publish, an admin of another company, a removed requester and a member trying to approve. On the deployed Worker, three real runs were started from the command line. An approval by Alpha's admin published a 512-order report whose totals equalled a separate SQL count. An approval naming Alpha's admin on Beta's report was refused ("not a member of this company"). An approval by Alpha's admin after their D1 role had been set to member was refused ("no longer an admin"); the role was then restored (NOTES.md section 9).

### Point 3: Every step is safe to repeat

A step can run again: a retry after its write committed, or a replay after a crash. So every write is a guarded update. `save-report` writes only while the status is `running`, `mark-awaiting-approval` only moves `running` to `awaiting_approval`, and `publish-report` only moves `awaiting_approval` to `published`. A second publish therefore changes nothing. Page steps record progress with `GREATEST(...)`. The report row is keyed by the instance id (UNIQUE), and a partial unique index allows only one open report per company and year. Database steps retry 5 times with exponential backoff (10 s, then doubling). A step that keeps failing marks the report `failed`, so it never stays "running" forever. A forged or invalid run fails with `NonRetryableError` and is not retried.

## What I should be honest about in the defence

- The automated tests run the Workflow in two ways. One uses a small fake engine (`tests/reports/fake-step.ts`) with the in-memory database, which covers the full lifecycle and the math. The other is the real local Workflows engine with the Neon steps mocked (`tests/reports/workflow-engine.test.ts`); there, the D1 authority check runs for real. The SQL is tested against real Postgres by `npm run test:db`, which was run on the new Neon branch. The first run had one failing assertion in my new test (it expected another company's `initReport` to throw, but it correctly returns `mismatch`). I fixed the assertion, and the file then passed 6 of 6.
- The Step 13 database is a new Neon project, not a child of the Step 12 branch. I filled it by running all migrations and then copying the Step 12 rows with `scripts/copy-from-step-12.mjs`, which checks every table's count and md5 against the source before committing.
- The Claude and ChatGPT runs (NOTES.md section 11) both had the admin approve their own report; the non-admin and demoted-admin refusals were shown from the command line and in tests, not in a client.
- `waitForEvent` has a 24-hour timeout. The expired path is tested with the engine's `forceEventTimeout`, not by waiting a day.
- A NonRetryableError thrown inside a step aborts the instance on the engine immediately (`WorkflowFatalError`). In that case the "mark-failed" bookkeeping step does not run. This only happens for invalid or forged params, where we deliberately do not touch the row.

## 1. Why a Workflow (and not a Queue or a Durable Object)

| | Queue (Step 12) | Durable Object (Step 11) | Workflow (Step 13) |
| --- | --- | --- | --- |
| Shape of the work | many independent messages | small per-key state, strongly consistent | ONE job with ordered stages |
| Waiting for a person | no built-in wait | alarms, built by hand | `step.waitForEvent` with a timeout |
| Progress you can query | build it yourself (imports table) | build it yourself | instance status + our `reports` row |
| Retry | per message, then DLQ | by hand | per step, with backoff; finished steps never rerun |

The report is one job with an order (read, then compute, then save, then wait, then check, then publish) and a long wait in the middle, which is exactly the Workflow shape. Building it from queue messages would mean storing the state machine myself. Building it from Durable Object alarms would mean writing the retry and wait logic myself.

## 2. Durable execution in this code

- `step.do(name, config, fn)` runs `fn` once and saves its return value. On a replay the saved value is returned and `fn` does not run (`src/reports/workflow.ts:134` to `:214`).
- No state outside steps. The `partials` array (`workflow.ts:154`) is rebuilt on every replay from the saved results of `read-orders-page-N`, and nothing is kept in memory between invocations (book lesson 17.4).
- Step names are deterministic: fixed strings, or `read-orders-page-${page}` from the loop counter.
- Database connections are opened inside each step (`withDb`), never outside.
- The result of each page step is a small partial (per month, product and customer), not raw rows, so each step's saved output stays well under the 1 MiB step-result limit (`src/reports/aggregate.ts`).

## 3. The stages

| Step | What it does | Idempotent because |
| --- | --- | --- |
| `init-report` | re-checks the requester in D1; upserts the row by instance id; refuses if the requester left | `ON CONFLICT (workflow_instance_id) DO NOTHING`; stage set only from `queued` |
| `read-orders-page-N` | keyset page of up to 200 orders `(order_date, order_id) > cursor`, reduced to a partial; progress update | read-only on orders; progress uses `GREATEST` |
| `compute-summaries` | merges partials: 12 months, top 10 products and customers, totals (whole cents) | pure function of saved results |
| `save-report` | writes the summaries | `WHERE status = 'running'`; same values every time |
| `mark-awaiting-approval` | `running` to `awaiting_approval` | guarded update |
| `wait-for-manager-approval` | `step.waitForEvent`, type `manager-approval`, timeout 24 hours | the engine saves the event |
| `revalidate-authority` | D1: approver admin of THIS company, requester still a member | read-only |
| `publish-report` | re-checks D1, then publishes or refuses | `WHERE status = 'awaiting_approval'` |
| `mark-refused`, `mark-expired`, `mark-failed` | the other endings, each with a fixed reason | guarded updates |

## 4. Retries and failures

- `DB_STEP` (`workflow.ts:80`): 5 retries, delay 10 s, exponential backoff, 2-minute timeout per attempt. This is for Neon and D1 blips.
- `COMPUTE_STEP`: 2 retries; it is pure, so a retry only matters if the isolate died.
- `NonRetryableError` (from `cloudflare:workflows`): invalid params, a run whose row belongs to someone else, more than 200 pages. Waiting cannot fix any of these.
- The catch at `workflow.ts:225` records `failed` with a fixed reason, then rethrows, so the engine shows `errored` and the row shows `failed`.

## 5. The tools and the engine

- `start_sales_report` (`src/reports/tools.ts:114`): any member. It checks for an open report for that year and inserts the row first (`tools.ts:142`). Then it creates the instance with id `rpt-<uuid>` (`tools.ts:155`). If the create fails, it closes the row as `failed`, so the year is free again. The row exists before the instance, so the Workflow and the status tool always find it.
- `get_report_status` (`tools.ts:177`) reads the row under row-level security first (`tools.ts:197`). It asks the engine for `instance.status()` only for a run proven to be the caller's company's (`tools.ts:203`). From the engine it passes on only an error NAME, never a message.
- `approve_report` (`tools.ts:246`): the row lookup comes first, so another company's run is "not found" even for its admins. Then the admin check (`tools.ts:268`), then a status check with a specific message for running, published, refused, failed or expired runs, then `sendEvent` (`tools.ts:285`).

## 6. Tenant isolation

- No tool argument names a company or user. The step 7 guard refuses `org_id`, `user_id` and similar before any handler runs, and a test checks this for `start_sales_report`.
- `reports` has `org_id` and forced row-level security with the same `tenant_isolation` policy as every company table (`db/migrations/0012_sales_reports.sql:93`). `stockroom_app` has SELECT, INSERT and UPDATE only (no DELETE or TRUNCATE).
- The Workflow routes to the company's own database (shared or dedicated) from the D1 `tenant` table (`reportDeps`, `workflow.ts:245`). Every transaction sets `app.tenant_id`, and every query also has `org_id = $1`.
- Run ids are random, and knowing one is not enough: every tool looks the run up inside the caller's company first.

## 7. Demoted admin, step by step

1. An admin calls `approve_report`. The tool sees role `admin` (read from D1 for this request) and sends the event.
2. Before the Workflow publishes, the admin is demoted.
3. `revalidate-authority` reads D1 again and gets `member`, so the verdict is `APPROVER_NOT_ADMIN_REASON`. Then `mark-refused` runs, and the output is `refused`.
4. If the demotion lands after `revalidate-authority` but before `publish-report`, the second check inside `publish-report` catches it. The runner test "demoted AFTER approving but BEFORE publish" proves this: revalidation said ok, the publish still refused, and `published_at` stayed null.

## 8. Testing

- `tests/reports/aggregate.test.ts`: cents, per-page partials, cursor, merge, determinism.
- `tests/reports/workflow-runner.test.ts`: stages, pagination of 450 orders over 3 pages, the math against a brute-force count, retries without duplicates, crash and replay, double publish, failed steps, invalid or forged params, expiry, buffered approval, member approver, other-company admin, demotion before publish, removed requester.
- `tests/reports/report-tools.test.ts`: the three tools over real MCP with the real token check.
- `tests/reports/workflow-engine.test.ts`: the real local engine through `introspectWorkflowInstance`, using `mockStepResult`, `mockStepError`, `mockEvent`, `forceEventTimeout` and `disableRetryDelays`.
- `tests/reports/reports-db.integration.test.ts`: the SQL on real Neon as `stockroom_app`.

## 9. Limits and pricing that matter (Cloudflare docs, read 2026-12-03)

- Step result at most 1 MiB, and event payload at most 1 MiB. Our partials and the approval payload are tiny.
- Steps per Workflow: 1,024 on Free, 10,000 by default on Paid. A report uses 7 + pages steps, and the 200-page cap keeps it far below that.
- CPU per step: 10 ms on Free, 30 s by default on Paid. Database waits are I/O, not CPU.
- Waiting instances do not count toward the concurrency limits, and a waiting or sleeping instance uses no CPU.
- `waitForEvent` timeout: 1 second to 365 days (default 24 hours). An event sent before the wait is buffered.
- Instance ids: at most 100 characters, letters, digits, `-` and `_`, unique per Workflow while retained. Ours are 40.
- Retention of finished instance state: 3 days on Free, 7 days by default on Paid. Our own `reports` row is the permanent record.
- Billing: requests, CPU time, storage and steps. Free includes 100,000 requests per day (shared with Workers) and 3,000 steps per day. Paid includes 10 million requests and 500,000 steps per month.

## 10. Design decisions

- The report row in Neon is the source of truth for status and summary, and the engine's status is shown beside it. Instance state expires after the retention period; business records must not.
- Pagination is keyset over orders, not lines, so an order is never split across pages or counted twice. OFFSET was rejected because it gets slower page by page and can skip rows if data changes.
- Money is added in whole cents to avoid floating-point drift.
- The approval event carries the approver id, but the Workflow re-verifies it in D1, so the event is a request, not a permission.
- One open report per company and year, enforced by the database (partial unique index), not only by the tool's check.

## 11. What I changed or rejected

- I first had `revalidate-authority` also write a "checking" stage to Neon. I moved it to a D1-only step, so it is a pure authority read, and the real-engine tests can run it against real D1 while the Neon steps are mocked.
- I rejected a stable instance id such as `<org>-<year>`. Instance ids stay unique during retention, so a refused or expired year could not be re-run. The "one open report per year" rule lives in the database instead.

## 12. Questions a reviewer may ask

- *What happens if the Worker is redeployed while a report waits for approval?* The instance is stored by the engine. It resumes at `waitForEvent`, and finished steps return their saved results.
- *Can a member approve by calling the Workflow directly?* Not through MCP: `approve_report` refuses members, and the Workflow re-checks the approver's role in D1 anyway.
- *Why not trust the role captured when the report started?* The person may have been removed or demoted since. Book lesson 20.14 and the bootcamp rule "authority at run time" require a fresh check right before each consequential action.
- *What if two people start the same year at once?* The partial unique index refuses the second insert (23505), and the tool returns the first run's id.
