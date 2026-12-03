# Step 14 defence notes: long-running sales reports as MCP Tasks

These notes explain the design so you can defend it in a code walkthrough. Every file named here is in `step-14-tasks/`.

Step 14 is not a milestone (the defence videos are for Steps 4, 8, 10, 15, 18 and 21). These notes are for practice and for the Step 15 defence, which builds on this step.

How to use them:
- The three points below are written in the first person.
- Read them, check each one against the code, and change any sentence you could not explain yourself.
- Sections 1 to 10 give the technical detail behind them.

## My three defence points

### Point 1: The Step 13 Workflow, behind the standard MCP Tasks interface

Before this step, a client could only follow a report through my own tools (`start_sales_report`, `get_report_status`). Now `generate_sales_report` answers a Tasks-capable client with a standard task handle, at once:
- `resultType: "task"`
- the `taskId`, which is the Workflow instance id `rpt-<uuid>`
- `status: "working"`

The client then follows the task with the standard `tasks/get`, which returns:
- working, with real progress (pages and orders read);
- input_required, with a form;
- completed, with the report as the result;
- failed, with an error;
- cancelled.

It can stop the task with `tasks/cancel`, which marks the row cancelled and then calls `instance.terminate()`.

I did not build a second engine. The same `SalesReportWorkflow` and the same `reports` row sit behind both the task path and the fallback tools, through `src/reports/service.ts`.

The task status is read from the row. The engine is used only when it errored or was terminated before the row could record it. The reason: the engine reports a waiting instance as `running`, and it keeps finished instances for only 3 days on Free.

### Point 2: A task id never crosses companies or users

Every `tasks/get`, `tasks/update` and `tasks/cancel` does two checks:
- It reads the row inside the caller's company. Row-level security does this, with the company taken from the verified token.
- It requires `requested_by` to be the caller.

These three cases all get the same JSON-RPC error, `-32602 "Task not found"`:
- another company's id;
- another user's id;
- an id I made up.

The Workflow engine is never asked about an id the caller does not own. Tasks has no `tasks/list` method, so nobody can list other people's ids.

These cases are tested over real MCP (`tests/reports/tasks.test.ts`). The SQL is tested on real Postgres: another company cannot answer, resume or cancel a report.

Live: Beta's 18-month report was written only to Beta's dedicated database (`stockroom_enterprise`), with 0 rows in `neondb` (NOTES.md section 9).

### Point 3: Asking the user, and re-checking who answered, at the moment it matters

A report over 12 months first asks the requester to confirm. The Workflow counts the orders and marks the row `awaiting_confirmation`. `tasks/get` then shows `input_required` with an elicitation form that states the months and the order count. The Workflow waits with `step.waitForEvent`, in 5-minute rounds.

The answer arrives with `tasks/update`:
- I record it once (a guarded UPDATE).
- I send it to the Workflow, built from the verified caller.

The Workflow does not trust that. In `apply-range-confirmation` it reads D1 again: the responder must be the requester, and still a member of the company.
- Confirm resumes the report.
- Decline cancels it with a clear reason, and no order is read.
- An answer from anyone else cancels it.
- If the requester is removed while the task waits, the check after the next quiet round cancels it instead of letting it continue.

All of this is tested. Live on Cloudflare:
- confirm built and published an 18-month report of 636 orders, which equals SQL;
- decline cancelled it with 0 pages read;
- a confirm naming the wrong person on Beta's report cancelled it.

## What I should be honest about in the defence

- The SDK I must use (`@modelcontextprotocol/server` 2.4.0) has no server-side Tasks runtime. I registered `tasks/get`, `tasks/update` and `tasks/cancel` myself, with Zod schemas. To be sure the shapes are right, the tests check every answer against the OFFICIAL schemas of `@modelcontextprotocol/ext-tasks` (core/v2). That package is a dev dependency, used in tests only.
- One surprise: `inputResponses` is a reserved request field in the 2026-07-28 revision. The SDK lifts it out of the params into `ctx.mcpReq.inputResponses`. My first `tasks/update` handler read it from the params, and my own test caught that.
- The live checks drove real Workflow instances with `wrangler` (trigger, send-event, terminate). The task methods over HTTP with an OAuth token were checked in the automated tests only. Live, they were never exercised: no test accounts were created, and neither Claude nor ChatGPT used Tasks. Both client tests went through the fallback tools and the widget, not native MCP Tasks (NOTES.md section 11).
- The Claude test showed a real gap: after the widget's **Build this report** click, Claude's text still said the report had not started. I fixed it by having the widget call `updateModelContext` with the run id and the status it just read. It is tested with a fake host. A Claude retest on the redeployed version (`claude-retest.png`) showed the Build click working: it built a new report, which I checked in Neon. A direct test (`claude-sync-test.png`) then showed the update does NOT reach Claude's model: after the click built a report, "What is the status of that report?" got "There's no report running yet". So the sync works only with the fake host in my tests. In Claude the model's text can still be stale after a click. I cannot see from the server whether Claude refuses the update or ignores it, and I have not fixed it yet.
- Removal while waiting was tested in the automated tests, not live: a live check would need a real member removed for at least 5 minutes.
- The client support matrix showed the Tasks column blank for Claude and ChatGPT on 2026-12-03. The fallback tools exist for clients that do not use Tasks.

## 1. Why Tasks (and not just my own status tools)

| | Step 13 tools | MCP Tasks |
| --- | --- | --- |
| How a client learns about it | It reads my tool descriptions | Standard capability; any Tasks client understands it |
| Follow progress | The model calls `get_report_status` | The client polls `tasks/get` (`pollIntervalMs: 3000`) |
| Ask the user | The model asks in chat, then calls again (two calls) | `input_required` with an elicitation form the client renders |
| Cancel | `cancel_sales_report` | `tasks/cancel` |
| Works in every client | Yes | Only where Tasks is supported, so I kept the tools as the fallback |

## 2. The lifecycle mapping (`src/reports/service.ts`, `taskStatusOf`)

| Report row | Engine | Task status |
| --- | --- | --- |
| `running` | errored | failed |
| `running` | terminated | cancelled |
| `running` | anything else | working |
| `awaiting_confirmation`, not answered yet | – | input_required |
| `awaiting_confirmation`, answered | – | working ("Answer received; the report is resuming.") |
| `awaiting_approval`, `published` | – | completed (result = the report) |
| `failed` | – | failed (`error.code -32603`, our fixed reason) |
| `cancelled` | – | cancelled |
| `refused`, `expired` | – | completed if a summary exists, otherwise cancelled |

I chose "completed" when the report is BUILT, because that is when the client has its result. Publishing is a separate admin decision (Step 13's `approve_report`), not part of the requester's task.

## 3. The Workflow steps added (`src/reports/workflow.ts`)

| Step | What it does |
| --- | --- |
| `ask-range-confirmation` | Counts the orders and marks the row `awaiting_confirmation`. Allowed only before any page was read |
| `wait-for-range-confirmation-N` | `step.waitForEvent`, type `range-confirmation`, timeout 5 minutes |
| `check-requester-N` | After a quiet round: re-reads D1. If the requester was removed, cancel. On the last round (24, about 2 hours), cancel. If the row was already cancelled, stop |
| `apply-range-confirmation` | Re-reads the responder in D1, then resumes or cancels (pure decision: `decideConfirmation`) |

The page loop stops as soon as a page step sees that the row is no longer `running`, so a cancel during the build stops it.

## 4. Cancellation, step by step

1. `tasks/cancel` (or `cancel_sales_report`) checks ownership. For the tool, the requester or an admin may cancel.
2. It marks the row `cancelled`: reason, who, when. This UPDATE runs only on an open report, so a published report can never be cancelled.
3. It calls `instance.terminate()`, best effort. If the instance had already finished, the row is still correct.

The row is written first on purpose: even if terminate failed, every later read says cancelled. A real-engine test proves that `terminate()` stops a waiting instance. It was also done live with wrangler.

## 5. Unauthorized responder and removal while waiting

- `tasks/update` from another user or another company gets "Task not found". Nothing is recorded or sent.
- Even a forged event that reaches the Workflow is re-checked. A responder who is not the requester cancels the report: it fails closed.
- A removed requester:
  - An answer after the removal: the D1 read in `apply-range-confirmation` finds no membership, so the report is cancelled.
  - No answer: the next `check-requester-N` finds no membership, so the report is cancelled within one round.

## 6. Fallback tools

- `generate_sales_report` without the Tasks capability returns a plain result with `run_id`. Over 12 months it returns `needs_confirmation` with the order count and starts nothing. The second call needs `confirm_large_range: true`.
- `get_report_status`, `cancel_sales_report`, `start_sales_report` and `approve_report` work on the same row and Workflow.
- The TaskStatus widget shows the id, status, progress, confirmation, the report, and failure or cancellation. It re-reads the status at most 40 times, then offers Refresh. It never confirms a long range without the user's click. After a Build or an accepted Cancel click, it tells the model the run id and the real status through `updateModelContext`, because the model does not see clicks. This works with a fake host in the tests, but Claude's model did not receive it in the live test.

## 7. Testing

- `tests/reports/tasks.test.ts` (25): the protocol over real MCP, checked against the official ext-tasks schemas.
- `tests/reports/workflow-confirm.test.ts` (13): the confirmation inside the job, including removal between rounds.
- `tests/reports/workflow-engine.test.ts` (+2): the real local engine, the event type, and `terminate()`.
- `tests/reports/reports-db.integration.test.ts` (+4): real Postgres, the CHECKs, and cross-company refusals.
- `test/widgets/task-status.test.tsx` (18, of which 6 check the model-context sync).
- Totals: `npm test` 453 passed, widgets 50 passed. The DB results are in NOTES.md section 8.

## 8. Limits that matter

- Free plan: 1,024 steps per Workflow. A long report uses about 10 fixed steps, up to 200 pages and up to 24 check steps.
- A waiting instance uses no CPU.
- Finished instances are kept 3 days on Free. That is why the row is the record and `ttlMs` is `null`.

## 9. Design decisions

- `taskId` = Workflow instance id, so there is no mapping table to keep in sync.
- The task handles are creator-only. Admins act through the tool.
- Decline, cancel, or `confirm: false` all mean decline. Only an explicit yes builds a long report.
- Rounds of 5 minutes: removal is noticed quickly, at a small step cost.

## 10. What I changed or rejected

- I rejected `tasks/list` and `tasks/result`: they are not in this revision of the spec.
- I rejected computing a progress percentage: we do not know the number of pages in advance, and inventing one would mislead.
- I changed `tasks/update` to read `ctx.mcpReq.inputResponses` after a test showed that the SDK removes it from the params.
- I moved the widget's schemas to `view-schemas.ts`, so the browser bundle does not pull in Workers types.
- I changed the widget after the Claude test: a click now sends the model context, so the model's answer should not be stale. The live Claude test showed that Claude's model did not receive it, so this remains an open limitation. I chose to send the status read from `get_report_status`, not the widget's own guess.

## 11. Questions a reviewer may ask

- *What happens if the client asks `tasks/get` for a task id from another company?* The same `-32602 Task not found` as for a random id. Row-level security hides the row, and the engine is never asked.
- *What if the user is removed while the task waits for their answer?* The next D1 check, at the latest after one 5-minute round, cancels the report. An answer after the removal also cancels it.
- *Why is the task "completed" before an admin approves it?* The requester's result (the built report) exists at that point. Publishing is a separate approval.
- *What if the client does not support Tasks?* It gets the plain result and the same report through the fallback tools.
- *Did Claude or ChatGPT use your Tasks?* No. Both used the fallback path. The Tasks protocol is proven by the automated tests, not by a client.
- *How do you know your task JSON is right?* Every shape is validated against the official ext-tasks schemas in the tests.
