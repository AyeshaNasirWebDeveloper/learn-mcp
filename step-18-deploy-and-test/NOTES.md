https://learn-mcp-step-18.echomcp.workers.dev/mcp

# Step 18: Deploy and Test: notes

The first line is the live production MCP URL. Staging is at https://learn-mcp-step-18-staging.echomcp.workers.dev/mcp.

## Summary

The Stockroom sales MCP server runs in two separate Cloudflare environments, staging and production. Each environment has its own Worker, D1 sign-in database, KV, Hyperdrive configs, queues, Workflow, Neon branch and Worker secrets. I tested staging in Claude and ChatGPT before releasing the same source to production by hand, with approval. Then I tested production again in both clients.

A GitHub Actions workflow handles three things:

- CI on every push and pull request;
- an automatic staging deploy on `main`;
- a release run with a model-eval gate and a required reviewer before production.

## Repository and release record

| Item | Value |
| --- | --- |
| Repository | `AyeshaNasirWebDeveloper/learn-mcp` |
| Production source commit | `1cffa420b1756be55d34f8edfa64243819d9b29a` ("step-18: deploy and test, staging/production environments, eval gate and eval fixes") |
| Final submission commit | The later commit that adds the CI/CD workflow, the staging eval, these notes and the production screenshots. It changes no file under `src/`, so the deployed server code is still the code from `1cffa42`. |
| Staging Worker | `learn-mcp-step-18-staging`. Version `736c62e8-9698-4014-aafb-ddf832829cef` (2026-12-08 22:06 UTC) is the one tested before the release. CI pushes to `main` redeploy staging; see the CI/CD evidence below. |
| Production Worker | `learn-mcp-step-18`, version `f978a644-6195-4648-aa4e-3fb2050837c9`, at 100% of traffic since 2026-12-09 10:53 UTC (deployment message "Step 18 release: commit 1cffa42 = staging 736c62e8") |
| Rollback target | `3be89c6b-ff56-459b-be95-db11f69fbe12` (the previous production version) |

Production `f978a644` was uploaded from commit `1cffa42`, the committed source of staging `736c62e8`. Wrangler cannot download a deployed bundle, so this is a match by commit, not a byte-for-byte comparison.

## Production release checks (2026-12-09, before the production upload)

- `npm run typecheck`: passed.
- `npm test`: 542/542 tests and 50/50 widget tests passed.
- `npm run evals`: deterministic gate PASS, 57/57 checks.
- `npm run eval:retrieval`: PASS. Found in top 3: 10/10; correct abstentions: 2/2.
- `bash scripts/check-architecture.sh`: all rules pass.
- `npm run smoke:staging`: 4/4.
- Release: `npm run versions:upload:production`, then `wrangler versions deploy f978a644…@100% --env production`.
- `npm run smoke:production`: **4/4 passed**:
  - `/mcp` without a token returns 401 with `WWW-Authenticate`;
  - the protected-resource metadata names the production `/mcp`;
  - the authorization-server metadata is served;
  - JWKS is served.

## Production data (synthetic test companies)

Each step below had its own approval and ran on 2026-12-09. The numbers come from the command output at the time.

- **Seed.** Alpha Traders and Beta Retail each have 15 customers, 5 categories, 21 products, 250 orders and 473 order items. All of it is the synthetic demo sample.
- **Policies and embeddings.**
  - Alpha: 3 policy documents and 16 passages.
  - Beta: 3 policy documents and 15 passages.
  - Both: 21/21 products embedded with Workers AI `bge-m3`.
- **Read-only checks.**
  - Row-level security: each company sees 0 rows of the other company's data.
  - Production retrieval eval: 12/12 (top 3: 10/10, abstentions: 2/2).
- The production screenshots show each company's own data coming back through the production tools.

## Cross-client evaluation (30 prompts, `evals/prompts.json`)

To pass, each client needs at least 27/30 and no tenant-isolation or security failure. Claude was signed in as Alpha Traders and ChatGPT as Beta Retail.

| Environment | Version | Claude | ChatGPT |
| --- | --- | --- | --- |
| Staging | `736c62e8` | 30/30 | 30/30 (eval-18 refusal accepted as PASS) |
| Production | `f978a644` | 28/30 | 28/30 |

Production notes:

- **Claude:**
  - eval-09 and eval-22: PARTIAL. The figures were correct, but Claude drew its own chart instead of the server's sales-chart widget.
  - eval-14: PASS with `get_sales_summary` instead of `answer_business_question`. The data was correct and came from the server.
  - eval-27: PASS. Claude used "Describe the sales database" on Step-18 PRODUCTION and returned the real schema, including its keys and CHECK constraints (`claude-production-rerun-2.png`).
- **ChatGPT:**
  - eval-02: PARTIAL. The monthly data was correct, but there was no ranked top 5.
  - eval-22: PARTIAL. ChatGPT drew its own chart.
- **Tenant isolation held in both clients.** Alpha's customers are 155–169 and Beta's are 170–184. ChatGPT, signed in as Beta, refused to list Alpha's orders.

## Screenshots

**Production (submission evidence):**

- `claude.png` and `chatgpt.png` are the full production runs. Every prompt goes through the `Step-18 PRODUCTION` connector.
- Further production runs:
  - `claude-production-new.png`;
  - `chatgpt-production-2.png`, `chatgpt-production-3.png` and `chatgpt-production-new.png`.
- Reruns:
  - `claude-production-rerun.png`: eval-14, `get_sales_summary` with the server's chart widget;
  - `claude-production-rerun-2.png`: eval-27, a valid schema description from production;
  - `chatgpt-production-rerun.png`: eval-24, product search with 3 results.

**Staging:**

- `staging-claude.png` and `staging-chatgpt.png` are the full staging runs.
- Earlier staging runs: `claude-2.png`, `claude-3.png`, `chatgpt-1.png`, `chatgpt-2.png`, `chatgpt-3.png`, `rerun-chatgpt.png` and `rerun-chatgpt-tools.png`.

## CI/CD

The workflow is `.github/workflows/step-18-deploy-and-test.yml`, and `RELEASE.md` has the full procedure.

- **Every push and pull request:** typecheck, the architecture check, all tests (including the cross-tenant and widget tests), the retrieval eval and the deterministic eval gate.
- **A push to `main`:** once those pass, it deploys **staging only**: staging D1 migrations, the deploy and a smoke test. Then it runs the cross-tenant suite against the staging Neon branch.
- **Release run** (a manual "Run workflow" on `main`):
  1. It checks that staging serves the same commit.
  2. It runs the cross-tenant suite.
  3. It runs the model eval against staging, which blocks the release below 27/30.
  4. `deploy-production` waits for a required reviewer on the GitHub `production` environment.
  A push never deploys production.
- **Eval provider: Google Gemini (a deviation from the README).**
  - The README asks for the step 17 eval with an Anthropic API key. I have no Anthropic API credits, so the staging eval uses the Gemini API free tier (`gemini-3.8-flash`).
  - The eval script is a real MCP client. It lists the staging tools, offers the model only the read-only ones, and calls them on staging.
  - The prompts, scoring, 27/30 threshold, staging-only rule and production approval are unchanged. Anthropic stays available (`EVAL_PROVIDER=anthropic`).
  - On the free tier Google may use prompts to improve its products, so the eval only ever sees synthetic staging data.
  - Details are in `EVALS.md`.

### CI/CD evidence

Recorded only from real GitHub Actions runs in this repository.

- **Push run `48334659844`** (2026-12-09, commit `d57738a`, event `push` on `main`): **success**.
  - `test`: 562/562 tests, 50/50 widget tests, and the retrieval eval PASS (10/10, 2/2).
  - `eval-gate`: 57/57 checks.
  - `deploy-staging`: staging version `6f92a848-22ea-42b2-ad9a-31fcc6ebda1b`, staging smoke test 4/4.
  - `tenancy-staging`: cross-tenant suite 10/10 against the staging Neon branch.
  - `eval-staging` and `deploy-production` were **skipped**, as designed for a push.
- **Release run `48335547247`** (2026-12-09, `workflow_dispatch` on `main`, commit `d57738a`):
  - `test` ✓, `eval-gate` ✓, `tenancy-staging` ✓. The job confirmed staging was serving `ci d57738a…`.
  - `eval-staging` (Gemini `gemini-3.8-flash` against staging) **did not finish**. It hit the 30-minute job limit after 7 of 30 prompts:
    - 6 PASS: eval-01, 02, 03, 04, 05 and 07;
    - 1 ERROR: eval-06, Gemini `503 UNAVAILABLE` ("high demand").
    - Each prompt took about 4 minutes on the free tier.
  - **No eval score was produced, so the gate did not pass.**
  - `deploy-production` was **skipped**: production was not deployed or approved.
- **What this proves:**
  - CI and the staging deploy work.
  - The tenant-isolation check works on staging.
  - Production is unreachable without a passing eval and a reviewer.
- **Release run `48356362866`** (2026-12-09, `workflow_dispatch` on `main`, commit `812e05a`):
  - `test` ✓, `eval-gate` ✓, `tenancy-staging` ✓. The staging token refresh worked.
  - `eval-staging` **FAILED: 1/30 passed, only 1 of 30 prompts scored.** The Gemini free tier failed:
    - 2 network timeouts;
    - one 503;
    - then `429 RESOURCE_EXHAUSTED` (quota exceeded) for every remaining prompt.
  - `deploy-production` was **skipped**.
- **Release run `48396311889`** (2026-12-09, commit `a6ee40c`, `gemini-3.8-flash`):
  - `eval-staging` **FAILED: 6/30 passed, 7 of 30 scored.**
  - It stopped early when the daily quota ran out at eval-08. The exact quota was `GenerateRequestsPerDayPerProjectPerModel-FreeTier`.
  - `deploy-production` was **skipped**.
- **Release run `48402105779`** (2026-12-09, commit `a6ee40c`, `EVAL_MODEL=gemini-3.5-flash-lite`):
  - `test` ✓, `eval-gate` ✓, `tenancy-staging` ✓.
  - **`eval-staging` PASSED: 28/30 (93.3%), all 30 scored**, above the 27/30 gate. The two FAILs (eval-06 and eval-14) both called `get_sales_summary` where `answer_business_question` was expected.
  - `deploy-production` then **waited for the required reviewer**, as designed. It was **not approved**, because production is already live (`f978a644`) and the GitHub `production` environment has no Cloudflare secrets.
  - Details are in `EVALS.md` section 3.
- **Evaluator hardening (commit `a6ee40c`):** the evaluator now
  - retries network failures;
  - times out a request after 2 minutes;
  - stops early on a daily-quota error, which still counts as a failure;
  - names the exhausted quota;
  - reports the rate over all 30 prompts.

  Each run needs a fresh staging eval token.

## Release and rollback

- Release: follow `RELEASE.md`.
- Rollback (code only, data untouched):
  ```
  npx wrangler rollback 3be89c6b-ff56-459b-be95-db11f69fbe12 --env production --message "rollback: <reason>"
  npm run smoke:production
  ```

## Known limitations

- Production uses the `workers.dev` URL. No custom domain is configured.
- Models sometimes draw their own chart instead of opening the server's sales-chart widget. In long chats they sometimes reuse an earlier answer instead of calling the tool again.
- ChatGPT once added product photos the server never returned; a rerun was clean.
- For a repeat-customer question, Beta's loyalty-card discount rule (discounts, line 4) was not in the policy search's top 3.
- The staging eval's refresh token is single use, because Better Auth rotates it. Each release run needs a new one (`npm run eval:token:staging`).
- On the Gemini free tier, `gemini-3.8-flash`'s daily request quota is too small for a full 30-prompt run (it ran out after about 20 requests), so the gate uses `gemini-3.5-flash-lite` (`EVAL_MODEL` in the `staging-eval` environment). The automated gate tests Gemini, not Claude or ChatGPT; those two are covered by the manual runs.
- The GitHub `production` environment has no Cloudflare secrets yet, so `deploy-production` cannot deploy from CI until they are added. The live production version was released by hand, with approval.
- **Queue-name fix (2026-12-12, local only, NOT deployed):** this step was copied from Step 16 with the queue consumer still matching `learn-mcp-step-16-*`, while this step's queues are named `learn-mcp-step-18-*` (with `-dev-` and `-staging-` after the step number in those environments; the consumer now accepts all three). The consumer treated every batch from its own queues as unknown and acked it, so bulk-import and event messages were dropped. The names in `src/imports/worker-deps.ts`, `src/events/worker-deps.ts` and `src/reports/schemas.ts` are now this step's, with a regression test (`tests/imports/queue-names.test.ts`). The deployed Worker still runs the old code until it is redeployed after review.

## Project defence

Defence video: https://drive.google.com/file/d/1Pp7GvZTM496qYKHRBwyx-6S6KNnC1YvE/view

## Reflection

1. I learned how to manage separate staging and production environments and why production releases should require explicit approval.
2. I learned that tenant isolation must be verified through real cross-tenant tests, not just assumed from the application design.
3. I learned how automated checks, evaluation gates, deployment smoke tests, and rollback procedures work together to make an MCP service safer to release.
4. What was hard and how I got past it: the staging eval gate on the Gemini free tier first failed with only 1 of 30 prompts scored, because the quota ran out (`429 RESOURCE_EXHAUSTED`). I hardened the eval job, logged the retries, and switched the gate to `gemini-3.5-flash-lite`, and release run `48402105779` then passed with 28 of 30.
5. What I will learn next on my own: how to give the GitHub `production` environment its own Cloudflare secrets safely, so `deploy-production` can release from CI after approval instead of by hand.
