https://learn-mcp-step-20.echomediawave.workers.dev/mcp

Worker `learn-mcp-step-20` (environment dev), current version `29b30641-4d0b-4a92-8b2c-b0026d89e42f` (earlier `0154cd97-5a21-409f-b63a-147869ddbb28`, before the Stripe price IDs were added), deployed 2026-12-10 to Cloudflare account `aaf7e1e3919d5d11c6ff8ee4dfcdc6ed` (Wrangler profile `step20`). Smoke test 4/4 passed. `STRIPE_WEBHOOK_SECRET` is set on the Worker. An unsigned POST to `/stripe/webhook` returns 400.

# Step 20: Billing and distribution

Status words: **VERIFIED** = a command, a live read-only check or a client run confirmed it; **TESTED** = an automated test passed locally; **NOT RUN** = not done; **PENDING** = needs a manual action.

## Current status (2026-12-10)

**Verified:**
- The production Worker `learn-mcp-step-20` is deployed (version `29b30641-4d0b-4a92-8b2c-b0026d89e42f`) and its smoke test passes. It was not changed by the limit test.
- The isolated limit-test Worker `learn-mcp-step-20-limit` is deployed separately, with its own resources. Its smoke test passes 4 of 4.
- Limit-reached behaviour, live, on the isolated limit-test Worker, in both clients:
  - ChatGPT, `chatgpt-limit.png`: ChatGPT's reply shows "Monthly limit reached" with Free plan, limit 3, 3 used and 0 remaining. The capture shows ChatGPT's reply, not raw server output.
  - Claude, `claude-limit.png`: the capture shows the failed `describe_schema` call. The displayed limit figures are Claude's quote of the server error, not an expanded raw refusal card.
- One Pro test-mode purchase, with the Stripe test-mode products, prices and webhook, verified read-only and applied through the signed webhook (see the Stripe section).
- The Alpha Traders Pro subscription remains active. It was checked read-only and left unchanged.
- The previous steps and the old Cloudflare resources in the earlier account are untouched.
- Automated billing tests pass, including the cancellation tests (52/52).

**Not verified or not done:**
- Live subscription cancellation or downgrade: NOT RUN, intentionally, so the active Pro subscription stays unchanged. The automated cancellation tests are not a live cancellation.
- Live cross-tenant enforcement over HTTP: NOT RUN. Tenant isolation is tested locally and against the real database tables, but not with two live companies.
- Commit, tag and push: done by Ayesha in GitHub Desktop (commit `ee49b8b` "Complete Step 20 billing and distribution", tag `step-20-done`, both on `origin`; checked 2026-12-12).
- Public directory listings: not submitted. `DISTRIBUTION.md` is a draft.

## What was built

The code was copied from the Step 19 working copy (commit `f10fd8d`). Step 19 was not changed.

- Three plans stored in Neon (migration `db/migrations/0016_billing.sql`).
- A per-company usage meter (`UsageMeter` Durable Object) checked before every tool call.
- Stripe test-mode Checkout and a signed, idempotent webhook.
- `get_my_plan` with a plan and usage widget, and `upgrade_plan` using URL-mode elicitation.
- A cost confirmation before a large bulk import.
- Queued imports and report runs stop after a plan is cancelled.
- A setting for a ChatGPT listing that keeps limits and removes upgrade promotion.
- `DISTRIBUTION.md`.

## Plans

| Plan | Tool calls per UTC month | Price per month |
| --- | --- | --- |
| Free | 300 | USD 0 |
| Pro | 10,000 | USD 29 |
| Team | 100,000 | USD 99 |

These are assumptions, not measured costs. Check them against real Cloudflare and Neon bills before charging anyone.

## Enforcement and metering

1. `src/identity.ts` verifies the token and company, then calls the plan gate before any tool runs.
2. The gate reads the company's plan from Neon and reserves a call in the Durable Object `org:<orgId>`.
3. The object checks and counts in one step, so concurrent calls cannot pass the limit. Refused calls are not counted. `get_my_plan` and `upgrade_plan` are free.
4. Over the limit, the tool returns a recoverable error with the reset date and the upgrade route.
5. If the plan cannot be read, the call is refused (fail closed).

## Stripe

- **Checkout (VERIFIED with one live test-mode session).** Created by the server, for the verified company, admins only. The session id is stored against the company. Only a Free company can start one, to avoid a second subscription.
- **Webhook endpoint (VERIFIED through the Stripe API on 2026-12-10).** URL `https://learn-mcp-step-20.echomediawave.workers.dev/stripe/webhook`, enabled, test mode, events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.deleted`, `customer.subscription.updated`. Ayesha corrected the endpoint in the Stripe test dashboard after a read-only check found it pointing at `/mcp` with two unrelated customer events.
- **Webhook code (TESTED with locally signed events).** `POST /stripe/webhook` verifies the signature on the raw body. The company comes from the stored session or subscription, never from metadata. Each event id is applied once, older events are ignored, and an unpaid Checkout grants nothing.
- **Test-mode products (CREATED, Stripe test mode, 2026-12-10).** Product `Pro` `prod_VmedlmdZURYcwt`, monthly price USD 29.00 `price_1Ul5KVQ42rIEXeHr2jjrnHRG`. Product `Team` `prod_VmedvQ80CbyOq4`, monthly price USD 99.00 `price_1Ul5KWQ42rIEXeHr8NUQJTaA`. Both are in `wrangler.jsonc` (`env.dev`), and the Worker was redeployed with them. The products were created through the Stripe API with the test secret key from `.dev.vars`, which was not printed.
- **Test purchase (VERIFIED, see the next section).**

## Live test-mode purchase (verified 2026-12-10, Stripe TEST mode only)

The records below were checked read-only. No payment, session or subscription was created during verification.

| Check | Evidence | Result |
| --- | --- | --- |
| Checkout started by the server | `billing_checkout` row: session `cs_test_a0UpOB7u…` (org `peUsp…`, plan `pro`, 2026-12-10 11:33 UTC) | PASS |
| Checkout completed and paid | Stripe session status `complete`, payment `paid`, mode `subscription` | PASS |
| Webhook event delivered | Stripe event `evt_1Ul5ezQ42rIEXeHrdFGuVulI` (`checkout.session.completed`), pending deliveries 0 | PASS |
| Webhook HTTP 200 | Ayesha reports the Stripe Dashboard shows HTTP 200 OK for this delivery. The API does not expose delivery responses, so this is her report, not a read from the API. | PASS (user-reported) |
| Idempotency record | `stripe_events`: event id, org, type `plan_change`, outcome `applied` | PASS |
| Subscription record | `company_billing`: plan `pro`, customer `cus_Vmeycrxltg1xoW`, subscription `sub_1Ul5eyQ42rIEXeHrUBf9Suhd`, plan_event_created `1796902637` (matches the Stripe event time) | PASS |
| Stripe subscription | `sub_1Ul5eyQ42rIEXeHrUBf9Suhd`, status `active`, price `price_1Ul5KVQ42rIEXeHr2jjrnHRG` (Pro) | PASS |
| Company is on Pro because of the verified webhook | Only that row changed in `company_billing` | PASS |
| Pro limit (10,000 calls per month) | Read from `billing_plans` | PASS (value only) |
| Live subscription cancellation or downgrade | Not run. The active Pro subscription was intentionally left unchanged. | NOT RUN (automated cancellation tests: 52/52, see the test results) |
| Cancellation of queued work (automated) | `tests/billing/billing.test.ts` (queued import writes no order after cancellation) and `tests/reports/workflow-runner.test.ts` (cancelled report is refused before reading orders and before publishing) | PASS (52/52 in these two files, re-run 2026-12-10). This is not a live subscription cancellation. |

## Client checks (read-only, Pro company)

| Client | What was run | What the evidence shows | Result |
| --- | --- | --- | --- |
| Claude | `get_my_plan` and read-only calls on the Pro company, after a test-mode upgrade | `claude.png`: plan Pro, usage 2 of 10,000. Claude's answer marks the webhook as unverified, because its tools can't read Stripe. | PASS (reported by Ayesha, screenshot in the step folder) |
| ChatGPT | One read-only call, `list_my_companies`, between two `get_my_plan` calls, on the same Pro company | `chatgpt.png`: usage 3 before and 4 after, exactly one increment | PASS (reported by Ayesha, screenshot in the step folder) |

Both clients were run against the same company (Alpha Traders Admin, Pro). That run never reached the limit. The limit-reached evidence is on the isolated limit-test Worker, described below.

## Elicitation

- **Upgrade:** URL mode opens Stripe Checkout. The state is sealed, expires after 5 minutes and is bound to company, user, tool and arguments. Clients without URL elicitation get a plain link. Only the webhook changes the plan.
- **Costly import:** form mode states how many calls the import uses when it is at least 10% of the monthly limit (one call per 10 rows). Each confirmation works once. Clients without forms use a two-call confirmation token.

## Resources

| Resource | Name | Status |
| --- | --- | --- |
| Worker | `learn-mcp-step-20` | DEPLOYED, current version `29b30641-4d0b-4a92-8b2c-b0026d89e42f` |
| D1 | `learn-mcp-step-20-auth`, id `ca5c7992-acf3-400b-875f-08dcc632a1e0` | CREATED, auth migrations applied |
| KV | `learn-mcp-step-20-settings`, id `8ebfbe1549124ac68a269ca79b86cec9` | CREATED |
| Neon branch | `br-frosty-smoke-be1cjyyj` (the Step 20 branch in `.dev.vars`) | migrations 0001 to 0016 applied; parent confirmed by Ayesha in the Neon console on 2026-12-10 as the Step 19 branch (`br-round-wave-be3f7pak`) |
| Hyperdrive | `learn-mcp-step-20-shared` `9273c399...`, `learn-mcp-step-20-enterprise` `ee951e07...`, caching disabled, role `stockroom_app` | CREATED in the new account |
| Queues | `learn-mcp-step-20-order-imports`, `-events`, each with a `-dlq` | CREATED |
| Workflow | `learn-mcp-step-20-sales-report` | created by the deploy |
| Durable Objects | `UserState`, `UsageMeter` | created by the deploy with the Worker |

Earlier Step 20 resources (a D1 database, KV, queues, a first Worker upload and secrets) were created in an earlier Cloudflare account (`1caedfb...`) before the step20 account was set up. They are not used by this deployment and remain there. They were not deleted, as Ayesha asked.

`compatibility_date` is `2026-12-04`, the newest date the pinned `workerd` runtime supports, although the step was created later.

## Security test results (TESTED, `tests/billing/` and `tests/reports/`)

| Attack | Result |
| --- | --- |
| A member who is not an admin tries to upgrade | refused, no Stripe request |
| A webhook for company A's session, with metadata naming B | only A changes |
| The same event twice | applied once |
| An older event after a cancellation | ignored |
| 20 concurrent calls with 5 left | exactly 5 run |
| Cancellation with an import or report queued | the work is stopped |
| One company's usage against another's | counted separately |
| Wrong secret, changed body, old timestamp, no header | rejected |
| Changed, replayed or other-company confirmation state | refused |
| Company, plan or limit passed as tool arguments | refused, nothing changes |

As a check that the tests can fail, the plan gate and the cancellation check were disabled for one run; 3 tests failed. The code was then restored.

**Tenant isolation:** the plan is read under the verified company, and the meter is named from it. The existing cross-tenant tests and the `tenant-isolation` eval category (10/10) pass. The billing tables' row-level security was checked against the real Step 20 Neon branch: all 22 company tables (including the three new billing tables) keep the reviewed USING and WITH CHECK, and the two database test files pass 22/22. Two expected counts were updated for migration 0016 (`schema_migrations` 16, company tables 22). Live cross-company enforcement over HTTP is not tested.

## Test results

| Command or check | Result |
| --- | --- |
| `npm run typecheck` (2026-12-10, after the config changes) | passed |
| `npm test` (2026-12-10, local) | 681 tests passed (40 files), then 66 widget tests passed (7 files) |
| `npm run evals` (2026-12-10, local) | 58/58 checks, no LLM called |
| `npm run eval:retrieval` (2026-12-10, local) | PASS (found 10/10, abstentions 2/2) |
| `bash scripts/check-architecture.sh` (2026-12-10, local) | all rules pass |
| The two database test files (`sales-db`, `data-matrix`) against the Step 20 branch | 22/22 PASSED after the migration-0016 count update (full `test:db` not run) |
| `npm run smoke` (live Worker) | 4/4 PASSED |
| Cancellation tests in `tests/billing` and `tests/reports/workflow-runner.test.ts` | 52/52 PASSED (re-run 2026-12-10) |
| Live limit-reached (isolated limit-test Worker) | ChatGPT and Claude VERIFIED from screenshots |
| Live cross-tenant checks over HTTP | NOT RUN |

`npm install` reported 4 vulnerabilities (3 high, 1 critical). A read-only `npm audit` and `npm explain` on 2026-12-10 show how each is installed:
- `cross-spawn` was 7.0.6, critical (vulnerable range 7.0.0 to 7.1.0). Path: required by `@modelcontextprotocol/client` 2.4.0, a peer of `agents` and `@modelcontextprotocol/ext-apps`, both production dependencies. Classification at the time: production dependency tree. Fixed 2026-12-10 by a targeted `npm update cross-spawn`, which changed only the lockfile entry to 7.1.2 (within the existing `^7.0.5` range). `npm audit` afterwards lists no critical findings; typecheck and the 681 + 66 tests passed, and the dry-run build succeeded.
- `@cloudflare/vitest-plugin` 1.10.0, high (vulnerable range 1.0.0 to 1.10.2; fix 1.11.2). Classification: development/test dependency only (`devDependencies`).
- `miniflare` 5.20261127.0-beta, high (vulnerable range includes this version, through `ws`; the audit lists it once, at the top-level `node_modules/miniflare`, with the fix through `@cloudflare/vitest-plugin` 1.11.2). Classification: development/build/test dependency only (`devDependencies`). A second installed copy, 5.20261201.0-beta, is under `node_modules/wrangler/node_modules/miniflare`. The audit does not list it. Its version is above the audit's stated range (up to 5.20261129.0-beta), so it is not reported; the audit output does not state this directly, so this is an inference from the range.
- `ws` 8.21.0, high (vulnerable range 8.0.0 to 8.22.2). Classification: development/test dependency only, reached through `happy-dom`, `vitest`, `miniflare` and `@cloudflare/vitest-plugin` (all in `devDependencies`).

Before the fix, the four audit entries above were 3 high and 1 critical. After the fix, `npm audit` reports 3 high and 0 critical; the three high findings are the development-only ones above. `package-lock.json` changed only for the `cross-spawn` entry; `package.json` is unchanged. The suggested `@cloudflare/vitest-plugin` 1.11.2 update for the three development-only findings has NOT been applied. `npm audit fix` was not run, and no other package was updated.

## How to run

```bash
npm install
npm run typecheck
npm test
npm run evals
```

Local values go in `.dev.vars` (git-ignored). `.dev.vars.example` holds placeholders only.

`worker-configuration.d.ts` is generated by `npm run typecheck` (`wrangler types`) and is referenced by `tsconfig.json`, so it is kept. Step 19 tracks its copy in git, and this step should do the same when committed.

## Isolated limit-test Worker (added 2026-12-10, approved)

Purpose: show the limit-reached response in Claude and ChatGPT without touching Alpha Traders Admin, its Pro subscription, Stripe or the production Worker.

| Resource | Name | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-20-limit`, version `1c5f0d4f-0999-45f6-a0b9-1bed1490ace0` | MCP at `https://learn-mcp-step-20-limit.echomediawave.workers.dev/mcp`. Smoke 4/4. Config generated outside the repo (`wrangler.jsonc` unchanged). |
| D1 | `learn-mcp-step-20-limit-auth`, id `b8d85f0a-de07-460f-9475-2f8d8ec22da1` | auth migrations 0001 and 0002 applied |
| KV | `learn-mcp-step-20-limit-settings`, id `15b35ec9c20d4c06a271ab230aa22a61` | |
| Queues | `learn-mcp-step-20-limit-order-imports`, `-events`, each with a `-dlq` | |
| Hyperdrive | `learn-mcp-step-20-limit-shared` `8c8d008c…`, `learn-mcp-step-20-limit-enterprise` `53cc5937…` | caching disabled, role `stockroom_app`, database `stockroom_limit_test` |
| Neon database | `stockroom_limit_test` on the Step 20 branch `br-frosty-smoke-be1cjyyj` | migrations 0001 to 0016 applied. Its `billing_plans` Free row is set to **3** calls a month. This affects only this database. |
| Secrets | `BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET` | fresh, set on this Worker only. No Stripe secret. |

The main database (`neondb`) still has Free at 300 calls a month. The primary Worker (`learn-mcp-step-20`) was not changed.

**Status:** the Worker and its smoke test are verified. Both limit-reached screenshots are verified, as set out below.

| Client | Screenshot | What it shows | Result |
| --- | --- | --- | --- |
| ChatGPT | `chatgpt-limit.png` (in the step folder) | ChatGPT's reply shows a "Monthly limit reached" badge with these figures: Free plan, limit 3, calls used 3, remaining 0, reset 1 January 2027 (00:00 UTC). The schema call was not run and no usage was charged. | VERIFIED. The capture shows ChatGPT's reply, not the raw server output, so the figures are ChatGPT's text. |
| Claude | `claude-limit.png` (replaced by Ayesha, 2026-12-10 14:06 UTC) | The capture shows the failed `describe_schema` call and Claude's reply, not the raw server output. The limit figures (Free plan, 3 per month, all 3 used, reset 1 January 2027 UTC) are Claude's quote of the server error. No schema was returned. | VERIFIED, with that distinction: the refusal is Claude's quote of the server error. |

The limit test ran on the isolated Worker, not the primary. Its company was created on this Worker's own database, so the company is separate from Alpha Traders and from the primary's "Limit-Test company".

The primary Worker's Limit-Test company was used by mistake in earlier runs. Its calls are not part of this result.

## Known limitations

- **Security follow-up (fixed 2026-12-10):** the critical `cross-spawn` finding is fixed, not unresolved. It was fixed by a lockfile-only update of `cross-spawn` from 7.0.6 to 7.1.2 (`package.json` unchanged). The three remaining high findings are development-only dependencies (see the dependency section). Their suggested `@cloudflare/vitest-plugin` 1.11.2 update has NOT been applied.
- `neon-store.ts` is exercised against the real branch only by the two database test files above. The webhook path is tested with an in-memory store, and the webhook lookup policies were not tested separately against a real database.
- Migration 0016 is applied on the Step 20 branch. Any new environment needs it applied before deploy, or every tool call is refused.
- A `customer.subscription.deleted` event that arrives before the Checkout event is ignored.
- There is no customer portal, so a paid plan cannot be changed or cancelled from the app.
- The cost confirmation covers bulk import only, not the annual report. Asking for it costs one call.
- A call that ends in a tool error still counts, and an import's units are not returned if its database write fails.
- The limit message names the `upgrade_plan` route rather than a fixed URL, because Checkout is created per company.
- A ChatGPT directory listing needs its own deployment with `UPGRADE_PROMOTION=off`. It has not been created.
- The Step 19 code names its queues and report Workflow `learn-mcp-step-16-*` in the source while its configuration uses other names. Its deployed Worker may therefore drop bulk-import and event messages. This is read from the code, not verified live. Step 20 fixes it for itself, with a test. Update (2026-12-12): the Step 19 source has now been fixed locally too, with a regression test; the deployed Step 19 Worker was not redeployed, so it still runs the old code.

## Manual actions still outstanding

1. Done: reviewed, committed and tagged in GitHub Desktop (`ee49b8b`, tag `step-20-done`, pushed).
2. Optional: roll the Stripe test secret key, because it was printed in chat earlier. It is a test key only.

## Reflection

Approved by Ayesha on 2026-12-10 as written. No new personal experiences or claims have been added.

- **What I learned:** I learned how to implement secure Stripe billing with webhook signature verification and idempotent event processing, and how server-side, tenant-scoped usage metering can enforce monthly plan limits across companies.
- **What was difficult and how I overcame it:** The hardest part was the webhook: events arrive late, twice or out of order, and the endpoint was first set up with the wrong URL and events. I handled the repeats with stored event ids and their timestamps, tested each case, and verified the endpoint configuration through the Stripe API. The HTTP 200 delivery status was reported by Ayesha from the Stripe Dashboard; the API read did not confirm it.
- **What I will learn next, on my own:** I will learn how Stripe's customer portal works, so a company can change or cancel a paid plan safely, and how to test live limit-reached messages across clients.
