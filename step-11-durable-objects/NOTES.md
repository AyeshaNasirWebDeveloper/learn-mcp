**Live MCP URL (Step 11): https://learn-mcp-step-11.rainbowdreamstoon.workers.dev/mcp**

# Step 11 notes: per-user state with Durable Objects

Status: documentation final. Built and deployed, and the draft workflow and rate limit were tried live in Claude and ChatGPT. Fresh-chat persistence and cross-user draft isolation were also checked live (sections 18 and 19). A defect found in the final review (alarm could delete a draft during a running submit) was fixed and tested locally, then deployed (section 8 and 9). Update (2026-12-12): the GitHub CI workflow has since run on GitHub and passed, including on the `step-11-done` commit `b1d5d4d` (12 runs, 12 successes, latest on 2026-12-09); the step was committed, tagged `step-11-done` and pushed by Ayesha. The submission form is filled once for the whole bootcamp. Remaining limits are in section 20. Automated test evidence and live-client evidence are kept apart on purpose.

Project defence video: not required for this step (milestones are Steps 4, 8, 10, 15, 18 and 21). `DEFENCE.md` is kept for practice.

## 1. What was reused from Step 10

The whole server: Better Auth with OAuth, the D1 auth pattern, the tenant module (company, user, role and tier resolved once per request), the tenant router with shared and dedicated Neon databases through Hyperdrive, forced row-level security, the sales, order and retrieval tools, the MCP Apps widgets, the Skills extension and the company playbook, the build scripts and the CI shape. Step 10's tracked files were copied here except its README, NOTES, DEFENCE and screenshots. Steps 01 to 10 were not modified.

## 2. What is new in Step 11

| New | Where |
| --- | --- |
| `UserState` Durable Object (draft order, write counter, alarm) | `src/user-state.ts`, limits in `src/user-state-limits.ts` |
| The only way to reach it, and the shared rate-limit check | `src/user-state-client.ts` |
| Four tools: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` | `src/draft-tools.ts`, `src/draft-schemas.ts` |
| `saveOrder()`, the `create_order` logic extracted so `submit_draft` reuses it | `src/order-tools.ts` |
| Order id generator moved to its own file | `src/order-id.ts` |
| Durable Object binding `USER_STATE` and migration `v1` | `wrangler.jsonc` |
| Tests | `tests/durable-objects/` (three files) |
| CI | `.github/workflows/step-11-durable-objects.yml` (outside the folder, as in earlier steps) |

Existing tools changed in one way only: every write tool now checks the per-user limit first. `registerOrderTools` and `registerRetrievalTools` receive that check as a parameter, so those two modules stay loadable by the Node-run database tests.

## 3. Durable Objects in plain words

- **What it is.** A Durable Object is a named instance of a class. The name decides which instance you get: asking for the same name always reaches the same single object, wherever the Worker copy is running.
- **Storage.** Each object has its own private storage (here the SQLite-backed kind, used through the synchronous `ctx.storage.kv` API). Nothing else can read it.
- **Why reads and writes are consistent.** One object runs one piece of JavaScript at a time. A method that reads and writes storage without an `await` in between cannot be interrupted, so two parallel calls can never both read "19 calls so far" and both pass. `hitWriteLimit` and `claimSubmit` are written that way on purpose.
- **Alarms.** An object can ask Cloudflare to run its `alarm()` method at a chosen time. If no request arrives, the object is simply unloaded from memory and costs nothing. When the time comes, Cloudflare loads it again and runs `alarm()`. An object has one alarm at a time.
- **Why short-lived per-user state fits.** A draft is small, belongs to one person, and must be exactly right across calls. That is what an object per user gives.
- **Why Neon stays the system of record.** The order is a business record that needs SQL, reporting and row-level security, so `submit_draft` writes it to Neon and only then deletes the draft.
- **Why Workers KV is wrong for an exact limit.** KV is eventually consistent (a change can take up to a minute to be seen everywhere) and has no atomic increment, so two simultaneous calls can both read the old count.
- **Why `/mcp` stays stateless.** `createMcpHandler` keeps nothing between requests, as Cloudflare's handler docs recommend. The old `McpAgent` pattern made one object per MCP session. Here the object is application state behind the verified user. A draft is reachable from any connection and any chat by the same user, and is not an MCP session.

## 4. Naming and isolation

The object name is `org:<orgId>:user:<userId>`, built by the Step 7 `tenantObjectName` helper inside `userStateFor()` (`src/user-state-client.ts`). Both ids come from the verified access token and the live membership check (`identity.ts`, `tenant.ts`). No function that reaches an object takes a name, and a tool argument naming a company or user is refused before any handler runs (the Step 7 check, tested again here for `add_to_draft`). The company is part of the name, so the same user id in two companies is two different objects. `tenantObjectName` refuses ids containing `:`, so an id cannot shift the name.

## 5. The draft tools

- `add_to_draft`: sets the customer and/or date and adds lines. A product added twice has its quantities added up. At most 20 different products and 10,000 units per line. Customer and product ids are checked in the caller's own company first (same "not found" sentence whether the row is missing or belongs to another company), and the draft keeps the names.
- `view_draft`: read-only. Empty draft gives a plain sentence.
- `clear_draft`: deletes the draft and re-targets the alarm (section 8): the alarm is cancelled only if no recent write timestamps remain, otherwise it stays set for 60 seconds after the newest write. The write-count history is kept. It is refused while a `submit_draft` call is running.
- `submit_draft`: see section 6.
- Draft contents (customer and product names) are shown to the model as quoted data. Annotations: `view_draft` read-only; `clear_draft` destructive and idempotent; `add_to_draft` and `submit_draft` not read-only.

## 6. How `submit_draft` reuses `create_order`

`create_order` and `submit_draft` both call `saveOrder()` (`src/order-tools.ts`): one write transaction for the caller's company, prices copied from the catalog, `org_id` in every statement, forced RLS underneath. Steps of `submit_draft`:

1. **Claim** (inside the object, atomic): locks the draft for this one call and reserves the order id. A second `submit_draft` at the same moment is refused, so two parallel submits can never create two orders.
2. **Save** in Neon with the reserved id.
3. **Clear** the draft only after the save succeeded.

**Racing `clear_draft`:** `clear_draft` is refused while the submit lock is live (60 seconds), so a clear cannot remove a draft from under a running submit. After a crashed submit's lock has expired, a clear is allowed (see section 20). If the clear arrives first, the submit finds no draft and creates nothing. Duplicate orders are impossible by construction: one reserved id per draft, and the order id is a primary key (with the company) in Neon. Tests: `clearDraft` and `claimSubmit` at the same moment (10 rounds) give either "clear won, nothing to submit" or "claim won, clear refused"; `submit_draft` and `clear_draft` at the same moment over real MCP requests (4 rounds) never save more than one order and always end with an empty, consistent draft.

If the save fails before commit (for example a product was removed), nothing was saved: the id is dropped and the draft stays editable. If anything else goes wrong (for example the connection drops after commit), the id stays reserved. The next `submit_draft` first looks for an order with that id and, if found, returns it as `already_saved` and clears the draft instead of creating a second order. While a submit is unfinished, the draft cannot be edited, so a retry cannot differ from what was saved.

## 7. Rate limit

- **Rule:** at most 20 write-tool calls per user per company in any rolling 60 seconds. It is kept in the same object, as a list of the timestamps of the allowed calls (never more than 20).
- **Semantics:** a call at time T is allowed if fewer than 20 allowed calls happened after T minus 60 s. A refused call is not counted. The error says how many seconds to wait and the time to retry, and states that nothing was changed.
- **Where:** `checkWriteLimit()` is the first statement of every write tool's handler, before any mutation (so a call that fails later inside the handler, for example with an unknown product id, still counts, while a call rejected by input validation before the handler runs does not): `create_order`, `add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_to_draft`, `clear_draft`, `submit_draft`. Read-only tools (including `open_order_form`) do not use it.
- **Fails closed:** if the object cannot be reached, the write is refused with a recoverable message.
- **A test fails if a new write tool is added without the check:** it compares the server's tool list (every tool not marked read-only) with the list of tools it exercises.

## 8. Alarm and 24-hour cleanup

`scheduleCleanup()` runs after every allowed write-limit hit, `add_to_draft`, `clear_draft` and finished submit. It sets the single alarm to the earlier of: 24 hours after the draft's last change, and 60 seconds after the newest write timestamp (it cancels the alarm if neither exists). So with an empty draft but recent write timestamps, the alarm is 60 seconds after the newest write; when it fires it removes the old timestamps and, if nothing is left, no alarm remains. `alarm()` deletes the draft only if it is really 24 hours old, prunes timestamps older than 60 seconds, then calls `scheduleCleanup()` again, so an alarm that fires early (for example for a draft that was updated after the alarm was set, or while recent timestamps remain) keeps the data and re-arms for the real expiry. Clearing or submitting a draft re-targets the alarm: it is cancelled only if no recent write timestamps remain. Rate-limit history is not removed because a draft expired. An object with no draft and no timestamps has no alarm. `claimSubmit` and `abandonSubmit` do not change the draft's last-change time or the alarm.

**Expiry during a running submit (defect found in the final review, fixed and deployed).** The first version of `alarm()` deleted any draft older than 24 hours, even while a `submit_draft` call held the 60-second lock. The order would still have been saved once (the order id was reserved), but the draft would vanish under the running call and the reply would wrongly say the draft could not be cleared. The fix: `alarm()` keeps a draft whose lock is live, and `scheduleCleanup()` sets the alarm to just after the lock ends (never in the past, so no alarm loop). Two regression tests cover it, and the first fails against the old code. After the lock has ended without finishing (the call died), the next alarm deletes the 24-hour-old draft as before.

## 9. Infrastructure created for Step 11

Step 11 runs in a **second Cloudflare account** (reason in section 10).

| Resource | Name and id |
| --- | --- |
| Cloudflare account | `43c92896f321c0aeccfcc54e7dde0d63` |
| Worker | `learn-mcp-step-11`. Versions from `wrangler deployments list`: `74570545-3dec-4e95-ad43-f2f98411ac88` (first upload, 2026-12-02 23:15 UTC), `8f5f5dd4-39b7-44a5-8540-e18463f90eed` (redeploy with the final `BETTER_AUTH_URL`, 23:16 UTC), `2c8f5b7a-82e1-48e6-bd71-89113245808e` (created by the secret change, 23:18 UTC, same code as `8f5f5dd4`), and **`89b82b97-2016-49ca-b282-402ecbb3e6a0` (deployed 2026-12-03 00:41 UTC with the expiry-during-submit fix; 100% of traffic, the version serving now)**. After this deploy `/mcp` without a token returned 401 and the discovery document returned 200 (checked with `curl`); the secret was still present. All live-client results in this file (sections 14, 15, 16, 18, 19) were produced on version `2c8f5b7a`, before the fix; no live-client check was repeated on `89b82b97`. |
| Durable Object | class `UserState`, binding `USER_STATE`, migration tag `v1` (`new_sqlite_classes`) |
| D1 auth database | `learn-mcp-step-11-auth`, `5f2c90f4-9626-4dbd-b11a-0208353f805f` (EEUR), migrations 0001 and 0002 applied |
| KV settings cache | `learn-mcp-step-11-settings`, `0dbdf9c82f254458ae7d365a182ba8ea` |
| Hyperdrive, shared | `learn-mcp-step-11-shared`, `559dcc2db76a4ec2aa86698459a15125` (caching off) |
| Hyperdrive, dedicated | `learn-mcp-step-11-enterprise`, `ddc228ea896c449ea87a20e76410d595` (caching off) |
| Neon branch | `step-11`, `br-shy-wind-beetwosf`, parent `step-10` (created by Ayesha) |
| Secrets | `BETTER_AUTH_SECRET`, set from a freshly generated value piped into Wrangler |
| Workers AI | `AI` binding; a token for the new account is used only by the local `npm run embed` script |

No new Neon migration was needed: migrations 0001 to 0010 are inherited from Step 10's branch and were confirmed applied on both databases.

## 10. The move to a second Cloudflare account

The first account reached Cloudflare's limit of 10 Hyperdrive configurations, so the Step 11 enterprise configuration could not be created. An earlier attempt had already created a D1 database, a KV namespace and one Hyperdrive config for Step 11 in the first account. Those three are unused leftovers there and were not deleted. Everything was recreated in the new account, the Neon branch was reused, and Steps 01 to 10 stay deployed in the first account. Consequence: the workers.dev address changed from the `mcp-bootcamp` subdomain to `rainbowdreamstoon`, and the Workers AI token in `.env.embed` had to be replaced.

## 11. Tests actually run

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm test`, first run (Workers runtime, `vitest run`) | 15 files, **298 passed** (241 inherited from Step 10 plus 57 new) |
| `npm test`, second run (widget tests, `vitest.widgets.config.ts`, happy-dom) | 4 files, 32 passed |
| `npm run test:db` (real Neon, as `stockroom_app`) | 7 files, **54 passed** (51 inherited plus 3 new) |
| `npm run eval:retrieval` | 10/10 found, 2/2 abstained, PASS |
| `npm run db:app-password -- --branch br-shy-wind-beetwosf --rotate` | smoke tests 90 passed, 0 failed |
| `npx wrangler deploy --dry-run` | OK, 9 bindings listed, gzip about 1286 KiB |

The 298 (Workers runtime) and the 32 (widgets) are two separate test runs inside `npm test`; they are reported separately and are not added together.

`test:db` (54 passed) was last run before the final review tests were added; no database code was changed after it. The unit counts above are from the run after the alarm fix.

**GitHub CI:** when this section was written, the workflow `.github/workflows/step-11-durable-objects.yml` had not run yet. It has since run on GitHub after the push and passed (12 of 12 runs successful, including on the `step-11-done` commit `b1d5d4d`; checked 2026-12-12 with `gh run list`).

## 12. Concurrency evidence (automated)

All in `tests/durable-objects/`, using the real class in the Workers test runtime with simultaneous calls (`Promise.all`):

- 30 simultaneous `hitWriteLimit` calls: exactly 20 allowed, 10 refused, and the 20 allowed calls each saw a different remaining count (0 to 19), so none read a stale value.
- 25 simultaneous `add_to_draft` calls over real MCP requests with real tokens: exactly 20 succeed, 5 get the rate-limit error, and the draft holds exactly 20 units.
- Three bursts of 15 calls: 20 allowed in total.
- 50 simultaneous adds of one unit: exactly 50 units. 20 simultaneous adds of different products: all 20 lines kept.
- 3 simultaneous `submit_draft` calls: exactly one order saved.
- Window edges with controlled timestamps (59 s counts, 60 s does not), sliding window, refused calls not counted.
- Read-only tools do not use quota; two users, and the same user in two companies, have separate counters; a refused call performs no mutation (no write transaction opened).
- Final-review additions: a draft past 24 h with a live submit lock is kept by the alarm and the alarm re-arms for the lock end (fails against the old code: mutation M7); once the lock has ended the next alarm deletes it; `clearDraft` racing `claimSubmit` (10 rounds) and `submit_draft` racing `clear_draft` over MCP (4 rounds).
- Review additions: with an empty draft but recent write timestamps the alarm is 60 seconds after the newest write and ends with no alarm; an alarm firing while timestamps are still recent keeps them and re-arms; an expired submit lock lets the next submit resume the same reserved order id while edits stay refused and the old token can no longer finish.
- Six deliberate code breaks (made before the review additions above) were each caught by the tests: an `await` inside the counter, an object name without the company, a missing check on `add_policy_document`, no submit lock, always releasing the reserved id after a failure, and an alarm that keeps expired drafts.

## 13. Tenant isolation evidence

Automated: same user id in two companies maps to two objects (`idFromName` differs); drafts and limits do not cross; a tool argument naming a user or company is refused; two users in one company have separate drafts and counters; an alarm for one user never touches another's draft. Real Neon (`draft-db.integration.test.ts`, rolled back): `saveOrder` writes only for the caller's company, a retry with the reserved id writes nothing new, and another company's reserved id is invisible under forced RLS. The inherited cross-tenant suites (fake and real database) still pass.

## 14. Claude live results (Alpha Traders Admin, shared tier)

From `claude.png`, all with real tool calls and Alpha's own data: a sales summary and orders list gave product and customer ids; `add_to_draft` twice (2 x Laundry Powder 1kg, 3 x Black Tea 500g, customer Ravi Grocers); `view_draft` showed both lines and an expiry time; `submit_draft` created `WEB-20261202-3440D7B7` (2 lines, 4,020.00); `list_orders` showed it on top; `view_draft` was then empty; a second draft was started, viewed and cleared, and the earlier order was untouched. Rate limit: Claude reported 19 successes and 6 rate-limit errors for 25 `clear_draft` calls, with the exact error text. The server log shows exactly 6 limit hits in that burst.

## 15. ChatGPT live results (Beta Retail Admin, dedicated tier)

From `chatgpt.png`: the same flow with Beta's own product and customer ids (different from Alpha's); `submit_draft` created `WEB-20261202-674531D0` (2 lines, 4,020.00), then an empty draft; a second draft was started, viewed and cleared. Rate limit: ChatGPT reported 2 successes and 23 limit errors out of 25 `clear_draft` calls.

## 16. Server log and Neon cross-check

A `wrangler tail` of the Step 11 Worker during the tests showed 138 POST requests to `/mcp` by the last check (the log records a status for every call except the 7 `subscriptions/listen` streams, and none was non-200), 0 Worker exceptions, including 7 `add_to_draft`, 13 `view_draft` and 2 `submit_draft`, and 31 logged rate-limit refusals. A read-only Neon query (rolled back) found one order from these tests per company, Alpha's in the shared database and Beta's in `stockroom_enterprise`, with the same lines and totals as the screenshots.

**Unexplained discrepancy in the `clear_draft` count.** As of the 23:55 UTC check the log showed 73 `clear_draft` calls in total (74 by the final check, the extra one being the `clear_draft` at 00:03:26 UTC that `claude-persistence.png` shows). The two chats reported 26 each (one normal `clear_draft` plus the 25-call burst), which is 52. The log has no user field by design, so it cannot say who made a call. By timing only: Claude's burst window (23:37 UTC) has 26 calls, matching what Claude reported, while the window around ChatGPT's burst (23:41 to 23:42 UTC) has 46 calls against the 26 ChatGPT reported, and one more `clear_draft` appears at 23:49 UTC. This timing is an observation, not an explanation. No cause is claimed: it was not established whether the client retried calls itself or something else made them. Nothing in the log or in Neon shows a wrong write: no extra order exists, and the draft tools only ever changed the caller's own draft.

## 17. Cloudflare dashboard

Workers and Pages, then `learn-mcp-step-11`: the Bindings tab lists `USER_STATE` (Durable Object, class `UserState`). Compute, then Durable Objects, lists the namespace, with request and storage metrics and a way to list objects. The dashboard does not show object contents, and it does not prove the limit is exact; the tests do.

## 18. Screenshots

- `claude.png`: Claude Desktop, Alpha, whole chat with the tool calls, the draft workflow, the order and the rate-limit error.
- `chatgpt.png`: ChatGPT, Beta, same flow and the rate-limit result.
- `claude-persistence.png`: a fresh Claude chat (Alpha) asks `view_draft` and gets the draft added in an earlier chat: customer Ravi Grocers (#105), 1 x Cheddar Cheese 200g (#131), expiring 2026-12-03 at 23:57 UTC. The same chat then calls `clear_draft` to remove the test draft.
- `chatgpt-isolation.png`: ChatGPT (Beta) asks `view_draft` and gets an empty draft while Alpha's draft exists.

The first attempts at the last two showed nothing (the draft had been cleared, or Alpha had none); they were retaken with the ids in the prompt. The persistence screenshot does not itself show the earlier `add_to_draft`; the server log does (section 19).

## 19. Live persistence and isolation, with the server log

**Results: both live checks were completed.** (1) Fresh-chat persistence: a draft added in one Claude chat was returned by `view_draft` in a new chat (`claude-persistence.png`). (2) Cross-organization isolation: while Alpha's draft existed, Beta (a different company, in ChatGPT) saw an empty draft (`chatgpt-isolation.png`). The server log below corroborates the timing.

Server log (UTC, 2026-12-02): one `add_to_draft` at 23:57:09, then `view_draft` at 23:57:13, 23:57:45 and 23:59:42, and no `clear_draft` between 23:49 and 00:03:26 (2026-12-03 UTC, when Alpha cleared the test draft in the fresh chat). The three views are Claude's first chat, Claude's fresh chat and ChatGPT's isolation check. The log does not say which view is which, so their order is not established, but every one of them happened after Alpha's draft was added and before it was cleared. The fresh Claude chat returned the draft, whose expiry time (23:57 UTC) matches the 23:57:09 add made in a different chat. This is the evidence that the draft is tied to the user and not to a chat or MCP session.

## 20. Not tested, and known limitations

- **Unexplained log gap:** 73 `clear_draft` calls reached the server against 52 reported by the two chats (section 16), and ChatGPT reported 23 limit errors where the log shows 25 limit hits in its burst window. The log does not record which user made a call (by design), so this was not attributed and no cause is claimed. The exact limit is proven by the automated tests, not by these chats.
- **Not tested live:** the reverse direction of draft isolation (Alpha cannot see Beta's draft). Live isolation was checked one way only (Beta cannot see Alpha's); automated tests cover both directions.
- **Not tested in a client:** isolation of saved orders. It was shown by the read-only Neon query (each company's order is only in its own database), not by a second client session.
- **Not observed:** the 24-hour alarm firing by itself after 24 real hours. It was tested with controlled timestamps and by running the alarm directly.
- Durable Object storage lives in Cloudflare, not in the company's Neon database, so a dedicated-tier company's drafts are not in its own database. Drafts hold only product and customer ids, names and quantities.
- A rate-limited write is refused rather than queued; the model must retry after the wait.
- `submit_draft` holds a 60-second lock; after a crash, the draft is locked until that expires or the retry runs.
- Old-account leftovers (D1, KV, Hyperdrive for Step 11) were not deleted.
- GitHub CI has since run and passed (section 11).
- **Fix not re-tested live:** the expiry-during-submit fix (section 8) is deployed in `89b82b97`, but the live-client tests were run on the earlier version and not repeated. Only the automated tests exercise the fix, and only a very rare case (a draft exactly 24 hours old during a 60-second submit) depends on it.
- A call that passes the rate limit but then fails inside its handler (for example an unknown product id) still uses one of the 20 calls.
- **Crashed submit, after its lock expires:** `clear_draft` is refused while a submit's 60-second lock is live. If the `submit_draft` call dies without finishing (for example the Worker is cut off after the order was committed), the lock simply runs out, and from then on `clear_draft` is allowed and the next `add_to_draft` is refused until the submit is retried or the draft cleared. If the draft is cleared (or deleted by the 24-hour alarm) in that state and the order had in fact been saved, the order stays in Neon while the draft and its reserved order id are gone. Re-entering the same items would then create a second, new order. This case was not reproduced live; the lock-expiry and resume behaviour is covered by the automated tests (section 12).

## 21. Reflection

1. **What I learned.** I learned how Cloudflare Durable Objects provide reliable, persistent, per-user state for MCP applications. I understood how to manage draft orders, enforce rate limits, and use alarms for automatic cleanup while keeping Neon as the system of record.
2. **What was hard and how I got past it.** The most challenging part was managing isolated user state across multiple organizations while preserving the existing multi-tenant architecture. Moving Step 11 to a separate Cloudflare account because of Hyperdrive resource limits also required careful configuration and deployment changes without disrupting previous steps.
3. **What I will learn next on my own.** I would improve observability by adding better per-user request tracing and monitoring for rate-limit events. I would also explore more advanced Durable Object patterns for concurrent operations, recovery, and scalable AI-powered business workflows.
