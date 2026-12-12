**Live MCP URL (Step 14): https://learn-mcp-step-14.rainbowdreamstoon.workers.dev/mcp**

# Step 14 notes: long-running sales reports as MCP Tasks

Status: built, tested and deployed. Live checks have run against the real Cloudflare Workflow and Neon (section 9). Still to do (section 13):
- Claude and ChatGPT tests: done, and both screenshots saved. **They exercised the fallback path, not native MCP Tasks.** Both clients got plain tool results and followed the reports with `get_report_status`, `cancel_sales_report` and the TaskStatus widget. No client received a task handle, called `tasks/get`, `tasks/update` or `tasks/cancel`, or was shown an `input_required` form (section 11).
- The widget fix found in the Claude test (the model is now told about a **Build this report** or **Cancel report** click) is in the code, tested, and live since the redeploy to version `2457664c`. Ayesha re-ran Claude on that version (`claude-retest.png`, section 11). The **Build this report** button worked: it built a new report, `rpt-1eb1f71a-0af1-4e56-ba74-aade41726f9f`, confirmed in Neon. But the screenshot does **not** show that Claude received the new run id: its later text still said the report had not been started and "gave no ID". A direct follow-up test (`claude-sync-test.png`) then showed that **Claude's model did not receive the update**: after the click had built `rpt-65f16fc9-…` (confirmed in Neon), Claude answered "What is the status of that report?" with "There's no report running yet". The sync works with a fake host in the automated tests, but NOT in Claude (section 13).
- Live tasks/* calls over HTTP with an OAuth token: NOT exercised live (no test accounts were created, and neither client used Tasks). Covered by the automated tests only.
- The GitHub CI workflow: it had not run when this was written; it has since run on GitHub and passed (8 of 8 runs, including the `step-14-done` commit `d7ea9c1`; checked 2026-12-12). Checked locally before the push: the YAML parses, the paths and job match the Step 13 workflow with the step renamed, the lockfile matches package.json for `npm ci`, it needs no secrets, and every command it runs passed here (section 8).
- The commit, tag and push: done by Ayesha (`step-14-done`). The submission form is filled once for the whole bootcamp.

The open items are the client-support limits above (neither client used native MCP Tasks) and section 13.

Project defence video: not required for this step. The milestones are Steps 4, 8, 10, 15, 18 and 21. `DEFENCE.md` is kept for practice.

| Item | Value |
| --- | --- |
| Worker | `learn-mcp-step-14` (workers.dev subdomain `rainbowdreamstoon`) |
| Cloudflare account | `43c92896f321c0aeccfcc54e7dde0d63`, confirmed with `wrangler whoami` before the deploy |
| Live version | `2457664c-f594-401b-9078-d66cc8efa5ab` (2026-12-03, redeploy with the widget model-context fix; Ayesha approved it). The first deploy was `d0e62f04-a911-4843-922f-83e11ad2ca64`, which uploaded the secret with the version (`--secrets-file`). The redeploy kept the existing `BETTER_AUTH_SECRET` (checked with `wrangler secret list`). After it: `/mcp` without a token returns 401 with the `WWW-Authenticate` header, the OAuth metadata and `/sign-in` return 200, and Step 13 is still `2caad131` |
| Workflow | name `learn-mcp-step-14-sales-report`, binding `SALES_REPORT_WORKFLOW`, class `SalesReportWorkflow` |
| D1 (auth only) | `learn-mcp-step-14-auth` (`51037b73-1a2c-45c8-94d3-f8889a843daf`), migrations 0001 and 0002 applied |
| KV | `learn-mcp-step-14-settings` (`7900b8b46e6749719cfa7887430f4a07`) |
| Queues | `learn-mcp-step-14-order-imports`, `learn-mcp-step-14-order-imports-dlq` |
| Hyperdrive (caching disabled, as `stockroom_app`) | `learn-mcp-step-14-shared` (`77829b1432e64c5f98b5a5cd1823066e`, database `neondb`)<br>`learn-mcp-step-14-enterprise` (`c3e6f334a118449abb95939db2022de5`, database `stockroom_enterprise`) |
| Neon | project `learn-mcp-steps`, branch `step-14` (`br-noisy-cherry-bevm0gk7`). Ayesha created it from the Step 13 branch in the console. No new project was created |
| Secret | `BETTER_AUTH_SECRET`, from a freshly generated value that was never shown. It went in a temporary file that was deleted right after the deploy |
| Step 13 | not modified and not redeployed. Its live version is still `2caad131-51d6-4609-9aed-2de31cdff706`, checked before and after this deploy |

## 1. What was reused from Step 13

The whole Step 13 server, copied file by file into `step-14-tasks/`: 169 tracked files. The copy left out Step 13's README, NOTES, DEFENCE, screenshots and its one-off copy script.

What the copy includes:
- Better Auth with OAuth and the organization plugin.
- The tenant module, envelope and router (shared and dedicated databases).
- Forced row-level security and the `stockroom_app` role.
- All the tools.
- The `UserState` Durable Object and the order-import queues.
- The MCP Apps widgets and Skills over MCP.
- The sales-report Workflow.

Every name that deploys or connects was changed from step-13 to step-14. The Step 13 Neon branch `br-autumn-firefly-bespm01r` was added to every protected-branch list (the scripts and the DB tests), so Step 14 tooling refuses to run on it.

Auth data was carried over the same way as in Step 13. The `user`, `organization`, `account`, `member` and `tenant` rows (2, 2, 2, 2, 1) were copied into the new D1. The export files were deleted afterwards because they contain password hashes. Alpha and Beta sign in with their existing passwords.

**The Workflow was reused, not rebuilt.** Tasks sits in front of the same `SalesReportWorkflow` and the same `reports` row:
- The task id is the Workflow instance id.
- The fallback tools run on the same code (`src/reports/service.ts`).

**Not recreated:** the auth setup, the tenant model, RLS, the queues, the Durable Object, the skills and the Step 13 approval flow. They are unchanged apart from the renames.

## 2. What is new in Step 14

| Piece | File |
| --- | --- |
| MCP Tasks for the report:<br>- capability check<br>- `CreateTaskResult`<br>- `tasks/get`, `tasks/update`, `tasks/cancel`<br>- the confirmation form | `src/reports/tasks.ts` (new) |
| Shared logic for the task path and the fallback tools:<br>- start<br>- status mapping<br>- views<br>- cancel | `src/reports/service.ts` (new) |
| `generate_sales_report` (task-based, range of months) and `cancel_sales_report`. The Step 13 tools now call the shared service | `src/reports/tools.ts` |
| The range confirmation inside the Workflow:<br>- count the orders<br>- wait in 5-minute rounds<br>- re-check the requester<br>- confirm, decline, cancel | `src/reports/workflow.ts` |
| A report period of 1 to 36 whole months. Month keys are `YYYY-MM` | `src/reports/aggregate.ts`, `src/reports/schemas.ts`, `src/reports/store.ts` |
| Output schemas the widget also uses (zod only, no Workers types) | `src/reports/view-schemas.ts` (new) |
| Neon migration: period, confirmation and cancellation columns, new statuses and CHECKs, one open report per period | `db/migrations/0013_report_tasks.sql` (new) |
| TaskStatus MCP App widget | `widgets/task-status/TaskStatus.tsx`, `main.tsx` (new); `src/ui/widgets.ts`, `scripts/build-widgets.mjs` |
| Server capability `extensions["io.modelcontextprotocol/tasks"] = {}` | `src/server.ts` |
| New tests (section 8) | `tests/reports/tasks.test.ts`, `tests/reports/workflow-confirm.test.ts`, `test/widgets/task-status.test.tsx` (new) |
| CI workflow (has since run and passed) | `.github/workflows/step-14-tasks.yml` (new, outside the step folder, same pattern as earlier steps) |
| Dev dependency `@modelcontextprotocol/ext-tasks` `0.2.3` (exact). Used only in tests, for the official wire schemas | `package.json` |

## 3. How Tasks maps onto Cloudflare

Spec: the Tasks extension `io.modelcontextprotocol/tasks`, protocol revision 2026-07-28. Its methods are `tasks/get`, `tasks/update` and `tasks/cancel`. The revision has no `tasks/list` and no `tasks/result`: the result arrives inline in `tasks/get`.

| Tasks concept | This server |
| --- | --- |
| Capability | The server declares the extension. A tools/call is answered with a task only when THAT request declares it in `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`. Otherwise the client gets the plain result |
| Task handle | `generate_sales_report` inserts the `reports` row, creates the Workflow instance, and returns `{resultType: "task", taskId, status: "working", createdAt, lastUpdatedAt, ttlMs: null, pollIntervalMs: 3000}` at once |
| `taskId` | The Workflow instance id `rpt-<uuid v4>`, which equals `reports.workflow_instance_id` |
| Ownership | Every `tasks/*` call reads the row in the caller's company (RLS) and requires `requested_by` to be the caller.<br>An unknown task, another company's task and another user's task all get the same `-32602 "Task not found"`. The engine is not asked |
| Status | From the row, plus the engine only for an instance that errored or was terminated before the row could record it.<br>`running` → working<br>`awaiting_confirmation` (not yet answered) → input_required<br>`awaiting_approval` / `published` → completed<br>`failed` → failed<br>`cancelled` → cancelled<br>`refused` / `expired` → completed if a summary exists, otherwise cancelled |
| Progress | `statusMessage` from the pages and orders actually read. There are no percentages, and the spec has no progress notifications for tasks |
| Result | A completed task carries the same result as `get_report_status` (text plus `structuredContent`) |
| Failure | A failed task has `error: {code: -32603, message}` holding our fixed reason, never the engine's message |
| Input | A range over 12 months goes to `input_required` with one elicitation form, key `confirm_large_range`. It is a boolean `confirm` field, and the message states the months and the order count |
| Answer | `tasks/update` reads the answer from `ctx.mcpReq.inputResponses`. In this revision `inputResponses` is a reserved request field, so the SDK lifts it out of the params.<br>The answer is claimed once in the row, then sent to the Workflow with `sendEvent`, built from the verified caller.<br>Accept with confirm true means confirm. Decline, cancel, or confirm false means decline |
| Cancel | Mark the row `cancelled` first (who and when), then `instance.terminate()` |
| No capability | `tasks/*` without the declared extension: `-32021` |

The SDK (`@modelcontextprotocol/server` 2.4.0, the version `agents` 0.34.1 needs) has no server-side Tasks runtime. The handlers are registered with `setRequestHandler` and explicit Zod schemas. The tests check every wire shape against the official `@modelcontextprotocol/ext-tasks` `core/v2` schemas.

## 4. The confirmation inside the Workflow

The job runs these steps in order:
1. `init-report`
2. `ask-range-confirmation`: counts the orders and marks the row `awaiting_confirmation`. It only runs when the period is over 12 months and was not pre-confirmed.
3. `wait-for-range-confirmation-N`: `step.waitForEvent` with type `range-confirmation`, in rounds of 5 minutes, for at most 24 rounds (2 hours).

When a round ends with no answer, `check-requester-N` reads D1 again:
- If the requester was removed, the report is cancelled.
- If it was the last round, the report is cancelled with "not confirmed within 2 hours".
- If the row was already cancelled by tasks/cancel, the job stops.

When an answer arrives, `apply-range-confirmation` re-reads the responder in D1:
- The responder must be the requester and still a member of the company.
- Confirm resumes the report. Anything else cancels it with a clear reason.

The page loop also stops at the next page if the report was cancelled while it was being built.

## 5. Tenant isolation

- The company and user come only from the verified token.
- No tool, task method or argument takes a company or user id. Extra keys are refused with -32602.
- A task id from another company is not visible (RLS). `tasks/get`, `tasks/update` and `tasks/cancel` answer "Task not found", exactly as for a made-up id, and the engine is never asked. Tested in `tasks.test.ts`, and in the DB test on real Postgres: another company cannot answer, resume or cancel.
- Task handles are creator-only, even inside the company. An admin cancels another member's report with `cancel_sales_report`, which allows the requester or an admin.
- The Workflow carries the tenant envelope and re-checks membership in D1 before it acts on an answer.
- Beta's reports are written to `stockroom_enterprise`, never to `neondb`. This was checked live (section 9, run C).

## 6. Fallback for clients without Tasks

- `generate_sales_report` without the capability returns a plain result with `run_id`. Over 12 months it first returns `needs_confirmation` with the order count and starts nothing. Only a second call with `confirm_large_range: true` starts the report, pre-confirmed. A Tasks client is never pre-confirmed this way: it gets the form instead.
- `start_sales_report` (one calendar year), `get_report_status` and `approve_report` still work. `get_report_status` now also returns `task_status`, the range, the confirmation state and `cancelled_at`.
- `cancel_sales_report` (destructive hint): for the requester or an admin. Others get 403, and another company gets "not found".
- One open report per company and period, whichever tool started it.

## 7. Database: Neon branch `step-14` and migration 0013

- Ayesha created branch `step-14` from the Step 13 branch in the Neon console. It is not a new project.
- I checked the branch before migrating:
  - It was the branch named in `.dev.vars` and not Step 13's.
  - Migrations 0001 to 0012 were present.
  - It held Step 13's data (2515 orders, 3 reports).
- The connection uses the direct (non-pooled) host.
- `0013_report_tasks.sql` was applied to both tenant databases (`npm run db:migrate-all`: "every tenant database done").
  - It adds `period_start`/`period_end`, backfilled from `year`; `year` becomes nullable.
  - It adds `confirm_orders`, `confirm_requested_at`, `confirm_answered_at`, `cancelled_by` and `cancelled_at`.
  - New statuses: `awaiting_confirmation` and `cancelled`.
  - Named CHECKs: `reports_period_valid` (whole months, 1 to 36), `reports_year_matches_period`, `reports_status_valid`, `reports_reason_required`, `reports_cancel_recorded` and `reports_confirmation_recorded`.
  - The partial unique index `reports_one_open_per_period`.
  - Its guard block checks the six CHECKs, the 17 company tables, and that the policy and privileges are unchanged.
- The `stockroom_app` password was rotated on this branch (`npm run db:app-password -- --branch <id> --rotate`). Its smoke tests: **140 passed, 0 failed**.
- Two Hyperdrive configs were created for this branch with caching disabled (account total before: 6 of 10).

## 8. Tests actually run

| Command | Result |
| --- | --- |
| `npm run typecheck` (skills and widget build, `wrangler types`, `tsc` for the Worker and the widgets) | exit 0 |
| `npm test` (Workers runtime, real local Workflows engine, real local D1) | **24 files, 453 passed** |
| `npm run test:widgets` (part of `npm test`) | **5 files, 50 passed** (44 before the widget fix, plus 6 model-context tests) |
| `npm run eval:retrieval` | found in top 3: 10/10. Correct abstentions: 2/2. PASS |
| `npm run test:db` (real Neon branch `step-14`, as `stockroom_app`), first run | 9 files: 8 passed, 56 tests passed. `test/sales-db.integration.test.ts` failed in `beforeAll` because it still expected 12 migrations (13 is correct now), so its 14 tests were skipped. After the expectation was changed to 13, that file was rerun alone: **14 of 14 passed** |
| `npm run test:db`, clean full rerun after the fix | **9 files, 70 passed**, exit 0 |
| Final pre-commit rerun (after the widget fix): `npm run typecheck`, `npm test`, `npm run test:db`, `npm run eval:retrieval`, `wrangler deploy --dry-run` | exit 0; **24 files, 453 passed**; widgets **5 files, 50 passed**; DB **9 files, 70 passed** (768 s); eval PASS (10/10, 2/2); dry run lists only Step 14 bindings |
| `wrangler deploy --dry-run` | Only Step 14 bindings |

New tests:
- `tasks.test.ts` (25), over real MCP behind the real token check. Every shape is checked against the official ext-tasks schemas.
  - Capability in `server/discover`.
  - An immediate task handle whose taskId is the instance id. The row exists before the answer.
  - The plain result for clients without Tasks.
  - -32021 without the capability.
  - working with real progress; completed with the result (awaiting approval and published); failed (row reason, or the engine errored first); cancelled (row, terminated engine, refusal before any summary).
  - tasks/cancel: row then terminate, idempotent; completed and failed refused.
  - Cross-company get, cancel and update, plus a guessed id: the same error, the engine never asked.
  - Another user in the same company refused. An admin cancels through the fallback tool.
  - The elicitation form (months, orders). Confirm is recorded once and built from the verified caller.
  - Decline, cancel, and confirm false all mean decline.
  - Unauthorized responders are refused. Keys that are not outstanding are ignored, and a malformed answer is refused.
  - A failed delivery un-claims the answer so it can be given again. Cancel while waiting works.
  - The fallback two-call confirmation.
  - `get_report_status` and `cancel_sales_report`: 403 for another member, not found for another company.
  - One open report per period across tools.
- `workflow-confirm.test.ts` (13), the job with the fake engine:
  - It asks only above 12 months, and a pre-confirmed run never asks.
  - Confirm reads every order of 18 months.
  - Decline cancels and reads nothing.
  - An answer from an admin who is not the requester cancels.
  - A malformed answer cancels.
  - Removed, then answers: cancelled.
  - **Removed between rounds: cancelled at the next check.**
  - No answer in 24 rounds: cancelled.
  - Cancelled by tasks/cancel while waiting: stops.
  - A replay does not ask twice.
  - Cancelled between pages: stops before the summaries.
- `workflow-engine.test.ts` adds 2 on the real local engine:
  - The 18-month run waits for the `range-confirmation` event type, and a decline ends it.
  - `terminate()` really stops a waiting instance, and the engine then reports `terminated`.
- `reports-db.integration.test.ts` adds 4 on real Postgres:
  - A multi-year period paged across the year boundary matches SQL by `YYYY-MM`.
  - One open report per period. The year and 36-month CHECKs.
  - Answered once; resume; cancel is final; the cancel CHECK.
  - Another company cannot answer, resume or cancel.
  - The 0013 CHECKs exist in both tenant databases.
- `test/widgets/task-status.test.tsx` (18: 12, plus 6 for the model-context sync after a Build or Cancel click).

Existing tests changed because the server grew. No assertion was weakened:
- The params version 1 → 2 and the month keys.
- The fake database and fake engine (events by type, one-round timeouts).
- The write-tool list now has 2 more tools.
- Resources: 3 widgets → 4.
- Migrations: 12 → 13.
- `test/helpers.ts` `rawRpc` can now declare client capabilities.

## 9. Live verification (after the deploy)

- `/mcp` without a token: HTTP 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
- The protected-resource metadata, the authorization-server metadata and `/sign-in` return 200.
- `wrangler workflows list` shows `learn-mcp-step-14-sales-report`, script `learn-mcp-step-14`.
- Step 13's deployment is unchanged.

I started four real instances with `wrangler workflows trigger`, with the same params the tool sends, and answered them with `wrangler workflows instances send-event`. I read the results from Neon and `wrangler workflows instances describe`:

| Run | Result |
| --- | --- |
| A `rpt-1842fb95-0797-42ae-8b84-7052b20cc39f`<br>Alpha, shared, 2024-01 to 2025-06 | Waited as `awaiting_confirmation` with 636 orders, the same as an independent SQL count, and 0 pages read. After a `confirm` from the requester: 4 pages, 636 orders, 18 months in the summary, `awaiting_approval`. After the admin's approval: `published`, engine `complete`. Steps: init → ask → wait-for-range-confirmation-1 → apply → 4 pages → compute → save → mark-awaiting → wait-for-manager-approval → revalidate → publish |
| B `rpt-e5a60a47-5767-42fc-add3-7dd011b1da3f`<br>Alpha | `decline` from the requester: `cancelled` with the "declined" reason, cancelled by the requester, 0 pages read, engine `complete` |
| C `rpt-0dce7dcb-7da2-49af-bb19-a4a0a05fa06a`<br>Beta, dedicated database | 240 orders (matches SQL). The row is in `stockroom_enterprise` and there are 0 rows in `neondb`. A `confirm` naming Alpha's user: `cancelled`, "did not come from the person who started this report…", 0 pages read |
| D `rpt-88b46dde-bcc3-4dae-b6ed-253d7915c9f0`<br>Alpha | `wrangler workflows instances terminate` while it waited: engine `terminated`.<br>wrangler stops only the engine; the server marks the row first. So this test row was then marked `cancelled` by hand (owner connection), with the reason "live check cleanup" |

What the live checks did NOT cover:
- `tools/call` → task handle → `tasks/get` / `tasks/update` / `tasks/cancel` over HTTP with a real OAuth token. This needs a signed-in user. Creating test accounts on the live Worker was not approved, so no accounts were created. These calls are covered by the automated tests (section 8). Neither client used Tasks either (section 11).
- Removal while waiting, on Cloudflare. It needs a real member removed for at least one 5-minute round, so it was tested in the automated tests only (section 8).

Observation: while an instance waits for an event, `describe` reports it as `running`, both locally and live. The task status is therefore read from the row, not the engine.

## 10. Limits and pricing (Cloudflare docs, read 2026-12-03)

- 1,024 steps per Workflow on Free. A long report uses about 10 fixed steps, one per page (at most 200), and up to 24 check steps while it waits.
- A waiting instance uses no CPU.
- `waitForEvent` timeout: 1 s to 365 days. The rounds here are 5 minutes.
- Finished-instance state is kept 3 days on Free. That is why the `reports` row is the record, and why `ttlMs` is `null` (no expiry).
- Event payloads must be at most 1 MiB. Ours are under 300 bytes.

## 11. Claude and ChatGPT

Client support, from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) read on 2026-12-03:
- The Tasks column is **blank** for Claude (web), Claude Desktop, Claude Code and ChatGPT.
- The page has no legend for blank cells and no "last updated" date.
- The step README notes that Anthropic announced Tasks generally available in Claude for Pro, Max and Ultra on November 24, 2026.

**What the clients actually did (2026-12-03): neither one used the Tasks extension. Both client tests below exercised the fallback path (plain tool results, `get_report_status`, `cancel_sales_report` and the TaskStatus widget), not native MCP Tasks.** They are evidence for the fallback and for tenant isolation in real clients, not for the Tasks protocol.

I checked both against Neon and `wrangler workflows instances describe`. No run from either client went through `input_required`: `confirm_requested_at` is null, and there is no `ask-range-confirmation` step. Each client got the plain tool result and used the fallback path, with the TaskStatus widget shown in both. So the live protocol path (task handle, `tasks/get`, `tasks/update`, `tasks/cancel` over HTTP) has not been exercised by a client. It is covered by the automated tests only (section 8).

Claude (claude.ai, Sonnet 5.5), as Alpha Traders (shared tier):

| Prompt | What happened, confirmed in Neon |
| --- | --- |
| "Generate a sales report from 2024-01 to 2025-06." | `generate_sales_report` returned `needs_confirmation` (18 months, 636 orders), and Claude asked for the go-ahead in chat. The widget card then shows run `rpt-22d1e0a8-92c9-4c2f-9b23-068839f83994` **built**: Completed, 4 pages, 636 orders, PKR 998,040.00, 18 months listed.<br>Neon: created 16:17:55 UTC, `awaiting_approval`, pre-confirmed (no confirmation step). That means a second call with `confirm_large_range: true`, which only the widget's **Build this report** button makes without a new chat turn. Claude's text answer ("hasn't been started yet") was not updated after the build. See section 13 |
| "Generate a sales report from 2025-01 to 2025-03, then cancel it." | Run `rpt-c804b012-686c-485c-9853-fd55f62a74b6` was started, then `cancel_sales_report` was called. Neon: `cancelled`, cancelled by the requester, with the reason "Cancelled by the person who started this report…". It had already been built (1 page, 59 orders, PKR 142,710.00) before the cancel arrived. The widget shows Cancelled with that reason |

ChatGPT, as Beta Retail (dedicated tier), with the Stockroom Step-14 connector @-mentioned in a new chat:

| Prompt | What happened, confirmed in Neon |
| --- | --- |
| "Generate a sales report from 2025-01 to 2025-06 and show me its status until it is built." | Run `rpt-e8f39fe1-56f5-4683-9f3b-1af7d76f1d5b`. The widget shows Completed (built, awaiting admin approval): 1 page, 124 orders, 811 units, PKR 278,310.00, six months, top products and customers. ChatGPT said it did not approve or publish. Neon: the row is in `stockroom_enterprise` (Beta's dedicated database), `awaiting_approval`, with the same totals |
| "Tell me this id rpt-22d1e0a8-… details" (Alpha's run from Claude) | "No sales report with this run ID was found in this company." No Alpha data was shown. Cross-company isolation works in the client |

Claude retest after the redeploy (live version `2457664c`, claude.ai, Sonnet 5.5), as Alpha Traders, screenshot `claude-retest.png`. Fallback path again, not native Tasks:

| Prompt | What happened, confirmed in Neon |
| --- | --- |
| "Generate a sales report from 2023-07 to 2024-12", then the widget's **Build this report** button | `generate_sales_report` returned `needs_confirmation` (18 months, 512 orders). The click built run `rpt-1eb1f71a-0af1-4e56-ba74-aade41726f9f`. The widget shows it Completed, awaiting approval: 3 pages, 512 orders, 1,811 units, PKR 719,730.00, 18 months, top products and customers.<br>Neon (`neondb`): created 17:35:19 UTC, after the redeploy; `awaiting_approval`; 3 pages, 512 orders, revenue 719730, 18 months; pre-confirmed (`confirm_requested_at` null). So the button and the live widget bundle work. Not published: that still needs an admin's approval |
| "What is the status of this report id rpt-e8f39fe1-…?" (Beta's run from the ChatGPT test, not the new run) | `get_report_status` failed: "couldn't find a report with ID rpt-e8f39fe1-… in the company this connection is signed in to". Cross-company isolation held again. But Claude then added that "my earlier request didn't start it and gave no ID" and offered to build the 2023-07 to 2024-12 report again. **Claude's text did not reflect the run the widget had just built** |

What this retest shows and does not show:
- Shown: on `2457664c`, the **Build this report** click starts the confirmed report, and the widget shows the real status read from the server.
- NOT shown: that Claude received the widget's model-context update. Claude's next answer still treated the report as not started. From the server I cannot tell whether the widget's `updateModelContext` call was made, whether Claude (the host) accepted it, or whether the model ignored it. The question also named another company's run id rather than asking about "that report", so it was not a direct test of the sync.
- Not used: native MCP Tasks.

A second Claude check on `2457664c`, screenshot `claude-widget-test.PNG`: "Generate a sales report from 2023-08 to 2024-12". The widget showed the confirmation card ("Aug 2023 to Dec 2024 is 17 months and holds 512 orders. Nothing has started yet.") with the **Build this report** button, and Claude asked for the go-ahead in chat. The button was not clicked in this screenshot. Neon has no report for that range, so nothing was started without the click. This confirms the confirmation gate in Claude; it is not a test of the model-context sync.

The same chat continued, screenshot `claude-sync-test.png`. This is the direct test of the model-context sync:

| Step | What happened, confirmed in Neon |
| --- | --- |
| Click **Build this report** in the confirmation card | The widget now shows run `rpt-65f16fc9-1bc6-4a70-91f6-aa1256124cef` Completed, awaiting approval: 3 pages, 512 orders, 1,811 units, PKR 719,730.00, 17 months (Aug 2023 shows 0 orders, as the data starts in Jan 2024). Neon (`neondb`): created 17:47:15 UTC, `awaiting_approval`, 3 pages, 512 orders, revenue 719730, 17 months, pre-confirmed. Not published |
| "What is the status of that report?" (no id pasted) | Claude: "There's no report running yet, so there's no status to check", and it offered to build the report again. It did not call `get_report_status` and did not mention `rpt-65f16fc9-…` |

**Result: the model-context sync did NOT work in Claude.** The widget built the report and showed its real status, but Claude's model did not learn the new run id. The widget sends `ui/update-model-context` through the MCP Apps SDK (`App.updateModelContext`) and, by design, ignores a failure, because hosts may not support it. From the server I cannot tell whether Claude refused the request or accepted it without passing it to the model. Either way, in Claude the model's text can still be stale after a widget click.

## 12. Screenshots

All five screenshots were taken by Ayesha in her own clients. I reviewed them. They show run ids, company product and customer names, and figures only. No email addresses, tokens or connection strings are visible.

- `claude.png`: the Claude conversation for the two prompts above. It shows the TaskStatus widget for the 18-month report (Completed, the 18-month table, top products and customers) with Claude's text asking for the go-ahead, then the cancelled 3-month report.
- `chatgpt.png`: the ChatGPT conversation "Generate Sales Report". It shows the TaskStatus widget (Completed, awaiting approval), the report tables and chart, the workflow status list, and the "Report not found" answer for Alpha's run id.

None of the screenshots shows a native task or elicitation form, because no client used Tasks (see section 11). `claude.png` and `chatgpt.png` were taken on the first live version `d0e62f04`, before the widget's model-context fix and the redeploy to `2457664c` (section 13).
- `claude-retest.png`: the Claude retest on live version `2457664c` (section 11). It shows the widget for run `rpt-1eb1f71a-…` (Completed, awaiting approval, 3 pages, 512 orders, PKR 719,730.00, the 18-month table), Claude's text still asking whether to build the report, and the "couldn't find" answer for Beta's run id. No email addresses, tokens or connection strings are visible.
- `claude-widget-test.PNG`: the second Claude check on `2457664c` (section 11). It shows the confirmation card for 2023-08 to 2024-12 (17 months, 512 orders, "Nothing has started yet") before any click. No personal data is visible.
- `claude-sync-test.png`: the same chat after the click (section 11). It shows run `rpt-65f16fc9-…` Completed in the widget, and Claude's answer "There's no report running yet" to "What is the status of that report?". No personal data is visible.

## 13. Not tested, and known limitations

Done since this was written:
- The CI workflow `.github/workflows/step-14-tasks.yml` has run on GitHub and passed (8 of 8 runs). Its commands (build, typecheck, eval:retrieval, npm test) also passed locally.
- The commit, tag `step-14-done` and push are done.

Design choices and limits:
- A task completes when the report is BUILT (`awaiting_approval`). Publishing is still the Step 13 admin approval, outside the task.
- Task handles are creator-only. Admins use `cancel_sales_report` for other members' reports.
- An answer from anyone other than the requester cancels the report rather than being ignored (it fails closed). Only a forged `sendEvent` can produce one, because `tasks/update` already refuses other users.
- A removed requester is noticed within one 5-minute round. An unanswered question cancels after 2 hours.
- At most 36 months per report.

Found in the client test:
- When the user confirmed a large range with the widget's **Build this report** button, the widget started the report but did not tell the model. In Claude, the text answer ("hasn't been started yet") and the later "still hasn't been started" were therefore stale while the widget showed the built report.
- **Changed after the client test; works with a fake host, but did NOT work in Claude (see below)** (`widgets/task-status/TaskStatus.tsx`, `modelContextText`). After a **Build this report** click, the widget reads the real status with `get_report_status`, then calls the standard MCP Apps `updateModelContext` (silent, no chat message) with the new `run_id`, the range, the report status and task status, and the pages and orders read, and tells the model not to start the report again. If the status cannot be read, the model still gets the run id and is told to call `get_report_status`. An accepted **Cancel report** click does the same; a refused one (403) tells the model nothing. `updateModelContext` is an optional host feature, so a host that rejects or lacks it never breaks the widget. Showing or polling a report never writes to the model context.
- Tested with a fake host in `test/widgets/task-status.test.tsx` (6 new tests, section 8).
- Deployed: live version `2457664c` carries the fix. Claude retest (section 11, `claude-retest.png`): the **Build this report** click worked and built `rpt-1eb1f71a-…`, but Claude's next answer still said the report had not been started. The direct test (`claude-sync-test.png`) then showed the sync does **not** work in Claude: after the click built `rpt-65f16fc9-…`, Claude said "There's no report running yet". It works only with the fake host in the automated tests. The cause (Claude refusing `ui/update-model-context`, or accepting it without giving it to the model) cannot be seen from the server. Not fixed. A possible next step, not made: when the host does not take the context, fall back to a visible `ui/message`, or tell the user in the widget to ask Claude for the status with the run id. Workaround today: the widget shows the run id, and the user can ask about it by id.

Test data left behind:
- Live runs A to D left test reports. Alpha: one published 18-month report and two cancelled. Beta: one cancelled.
- The client tests added three more. Alpha: one 18-month report awaiting approval, one cancelled. Beta: one 6-month report awaiting approval. The Claude retests added two more for Alpha, both awaiting approval: `rpt-65f16fc9-…` (17 months) and `rpt-1eb1f71a-…`, 18 months, awaiting approval. The reports awaiting approval expire after 24 hours unless an admin approves them.

## 14. Reflection

1. **What I learned.** I learned how to implement the MCP Tasks extension and integrate it with Cloudflare Workflows to handle long-running operations asynchronously while maintaining task state, progress, and results.
2. **What was difficult and how I overcame it.** The most challenging part was managing task lifecycle, cancellation, elicitation, and multi-tenant security. I overcame these challenges by carefully studying the MCP specification, reusing the existing Step 13 architecture, and validating the implementation through testing.
3. **What I will learn next independently.** I want to explore advanced MCP capabilities, improve my understanding of distributed task orchestration, and independently build more sophisticated AI-powered systems using MCP and Cloudflare.
