# Step 18 evaluations

Step 18 has two families of evaluation.

- **Deterministic (no model):** section 1. It drives the real server with fixed inputs, so a run always gives the same answer. It is a CI gate on every push.
- **Model-based:** a model reads a natural-language request and chooses a tool.
  - Section 2: manual runs of the 30 prompts in Claude and ChatGPT, the two target clients.
  - Section 3: an automated eval of the same 30 prompts against **staging**, using **Google Gemini** (Anthropic optional). It is the release gate before a production approval.

The step 17 eval script could not be reused as a gate: it used a retired model id, crashed in its second stage and never failed on a low score. So `scripts/eval-staging.mjs` replaces it in step 18. No result in this file is reported unless it actually ran.

## 1. Deterministic eval harness (CI gate)

`npm run evals` runs `evals/deterministic/server.eval.ts` in the Workers runtime and scores it with `scripts/eval-gate.mjs`.

It drives the **real** server: the same `createServer`, the real OAuth token check, D1 membership and role checks, the tenant router, Durable Objects, queues and Workflows. Three signed-in users take part: Alice (admin, company A, shared tier), Amir (member, company A) and Bilal (admin, company B, dedicated tier). The only fake is the database. It records every statement and behaves like row-level security: a statement only sees the caller's company. No model and no network are used, so every run gives the same answer.

| Category | Checks | What it proves |
| --- | --- | --- |
| discovery | 8 | all 32 expected tools listed, descriptions, annotations, the 4 widget resources, every widget link resolves, every one of the 30 manual prompts names a real tool |
| schemas | 4 | object input schemas with declared required fields, every string bounded, object output schemas, read-only results validate against their `outputSchema` |
| execution | 2 | every read-only tool runs with valid input; a draft round-trip through the user's Durable Object |
| expected-outputs | 13 | each of the 10 fixed business questions returns the database rows unchanged for the caller's company; `describe_schema`; `list_my_companies`; `search_sales_policy` abstains |
| authentication | 5 | no token, garbage token, wrong-audience token and an edited company claim all get 401; the resource metadata names this `/mcp` |
| authorization | 5 | a member is refused each admin tool, even after confirming |
| tenant-isolation | 9 | 6 tools touch only the caller's company on the caller's database (shared vs dedicated); company-id arguments refused; no id fields in any schema; widgets carry no company data |
| error-handling | 5 | unknown tool, invalid and missing input refused before the database; a database failure becomes a safe message; malformed JSON gets a 4xx |
| security | 5 | input never reaches SQL text; read tools send only read SQL; destructive tools confirm first; a confirmation token is bound to its user; no secrets or connection strings in any result |

**Gate (`evals/gate.json`).** Every category must reach 100%, and security, authorization, tenant isolation and authentication are marked critical. Each category also has a minimum number of checks, and the run needs at least 56 checks in total, so a deleted or skipped check fails the gate. If the harness can't run, the gate fails. Results go to `evals/results/deterministic-summary.{json,md}` (git-ignored; CI keeps them as an artifact).

**CI.** The `eval-gate` job runs on every push. `deploy-staging` needs it, and `deploy-production` needs it again.

**Proof the gate catches regressions (run 2026-12-07).**
- Planted bug: the guard that refuses a company-id argument was disabled in `src/identity.ts`. Result: gate **FAIL**, tenant-isolation 8/9 (88.9%), exit 1. The file was then restored byte for byte.
- A report with one security check marked skipped: gate **FAIL**, security 80%, exit 1.

**Results:** PASS, 56/56 checks on 2026-12-07; PASS, 57/57 checks on 2026-12-09, before the production release.

What it does not cover: how a model chooses tools from a natural-language request. The manual runs below cover that. Real row-level security on Neon is covered by `npm run test:tenancy:db` against the staging branch.

## 2. Model-based, manual: 30 prompts in Claude and in ChatGPT

The 30 prompts in `evals/prompts.json` (expected tool, expected widget, expected behaviour) were run by hand in Claude (claude.ai or Claude Desktop) and in ChatGPT: first against staging, then against production after the release.

For each prompt, record: the tool the client chose, whether that is the expected tool, whether the widget showed, whether the answer was correct, and any client difference. Pass rule for a release: at least 27 of 30 (90%) correct tool choices in each client, and no tenant-isolation or security failure.

| Run | Environment | Client | Correct tool | Widget shown when expected | Notes |
| --- | --- | --- | --- | --- | --- |
| 2026-12-08 to 09 | staging (736c62e8) | Claude | 30/30 | yes | after reruns in new chats |
| 2026-12-08 to 09 | staging (736c62e8) | ChatGPT | 30/30 | yes | after reconnecting the app; eval-18 refusal accepted as PASS |
| 2026-12-09 | production (f978a644) | Claude | 28/30 | 2 PARTIAL | eval-09 and eval-22: Claude drew its own chart instead of the server widget |
| 2026-12-09 | production (f978a644) | ChatGPT | 28/30 | 2 PARTIAL | eval-02: no ranked top 5; eval-22: its own chart |

**Ad-hoc checks so far (not part of the 30-prompt score).** On staging, 2026-12-08, `get_sales_summary` returned the correct 2025 totals in both clients: Claude as Alpha Traders and ChatGPT as Beta Retail, each PKR 536,650 from 250 orders (1,615 units). ChatGPT's monthly breakdown (12 months, December highest at PKR 79,495, February lowest at PKR 22,530) matched a direct database check. None of the 30 prompts expects `get_sales_summary`, so these checks don't count towards the score. Details are in `TEST-PLAN.md` under Run log.

The per-prompt notes for production are in `NOTES.md`, and the screenshots are in this folder.

## 3. Model-based, automated: eval against staging (release gate)

`npm run eval:staging` (`scripts/eval-staging.mjs`) sends each of the 30 prompts in `evals/prompts.json` to a model that has the deployed **staging** server's read-only tools. A prompt passes when the model called its expected tool (for a widget prompt, the tool that opens that widget) and the call did not return an error (scoring: `scripts/claude-eval-score.mjs`, the same for every provider). The run fails below 90% (27/30; the threshold can be raised but the script refuses a lower one), when any prompt can't be scored (an API error after retries counts), or when a setting is missing. It refuses the production URL.

**Provider** (`scripts/eval-providers.mjs`), set by `EVAL_PROVIDER`:

| Provider | Key | How the tools are reached |
| --- | --- | --- |
| `gemini` (default) | `GEMINI_API_KEY` | Google Gemini API `generateContent` with function calling. The script is a real MCP client (`scripts/mcp-client.mjs`, Streamable HTTP, protocol 2026-07-28): it calls `tools/list` on staging, offers the model only the 16 read-only tools, and runs each call with `tools/call` on staging. |
| `anthropic` (optional) | `ANTHROPIC_API_KEY` | Claude API with the hosted MCP connector, which calls staging itself. |

**Deviation from the official README.** The step 18 README asks for the step 17 eval script "with the Anthropic API key as a CI secret", and the bootcamp's stack names the Claude API's MCP connector. I have no Anthropic API credits, so the gate runs with Gemini instead. What stays the same: the 30 prompts, the scoring, the 27/30 threshold, the staging-only rule, the cross-tenant suite and the manual production approval. What differs: the model being tested is not one of the two target clients (Claude and ChatGPT stay covered by the manual runs in section 2), and the tool loop runs in my script instead of Anthropic's connector. Switching back is one setting: `EVAL_PROVIDER=anthropic` and an `ANTHROPIC_API_KEY`. The step 18 submission checklist and the rubric in SUBMITTING.md do not include this gate.

**Gemini free tier, checked 2026-12-09** (Google's pricing, models, rate-limits and terms pages):
- Default model `gemini-3.8-flash` (listed as Stable); `EVAL_MODEL` changes it. A metadata request with the key confirmed it supports `generateContent`. `gemini-2.5-flash` is deprecated.
- Free of charge for input and output on the free tier. The pricing page shows the free rates "through December 31, 2026"; re-check after that date.
- Rate limits are per Google Cloud project and shown in AI Studio, not on the docs page. The script waits 5 s between prompts (`EVAL_DELAY_MS`) and retries 429 and 5xx answers using Google's `retryDelay`; a prompt that still fails is unscored, so the gate fails rather than passing.
- **Data use:** on the free tier Google may use prompts and responses to improve its products, and human reviewers may read them. Only the synthetic staging test company's data goes to Gemini: never run this against production or real customer data. The free tier is not offered for apps used in the EEA, Switzerland or the UK.

**Safety:** the staging token is for a test user, from `npm run eval:token:staging`, with scope `tools:read` only; only read-only tools are offered, and any other tool the model names is refused before it reaches the server. Keys go in a request header, never a URL, and are masked in GitHub Actions logs.

**Tests:** `test/step18-claude-eval-score.test.ts` (scoring and the gate) and `test/step18-eval-gemini.test.ts` (Gemini response parsing, the tool loop, refusal of tools not offered, retries and API failures, and the MCP client's headers, pagination, SSE and errors), all without network.

**Format check (2026-12-09):** one synthetic request ("Find tea products", a fake `find_products` tool, no staging and no business data) to `gemini-3.8-flash` was accepted. The model called the tool, received the result, and answered; it scored PASS. This only shows the request format works; it is **not** an eval result.

**Configuration:**
- The GitHub `staging-eval` environment (branch `main` only) holds `GEMINI_API_KEY`, `STAGING_EVAL_CLIENT_ID` and `STAGING_EVAL_REFRESH_TOKEN`.
- The workflow job `eval-staging` runs only in a release run (`workflow_dispatch` on `main`). Its report is kept as a CI artifact (`evals/results/staging-eval.{json,md}`, git-ignored).

**Real 30-prompt results.** Only real runs are listed. The unit tests and the format check above are not eval results.

| Date | Environment | Provider and model | Score | Gate | Evidence |
| --- | --- | --- | --- | --- | --- |
| 2026-12-09 | staging (`6f92a848`, commit `d57738a`) | gemini, gemini-3.8-flash | **incomplete:** 7 of 30 run (6 PASS, 1 ERROR), no score | not reached (job timed out at 30 min; `deploy-production` skipped) | GitHub Actions run `48335547247`, job `eval-staging` |
| 2026-12-09 | staging (commit `812e05a`) | gemini, gemini-3.8-flash | **FAIL: 1/30 passed, 1 of 30 scored** | FAIL (`deploy-production` skipped) | GitHub Actions run `48356362866`, job `eval-staging` |
| 2026-12-09 | staging (commit `a6ee40c`) | gemini, gemini-3.8-flash | **FAIL: 6/30 passed, 7 of 30 scored; stopped early** (daily quota `GenerateRequestsPerDayPerProjectPerModel-FreeTier` exhausted at eval-08) | FAIL (`deploy-production` skipped) | GitHub Actions run `48396311889`, job `eval-staging` |
| 2026-12-09 | staging (commit `a6ee40c`) | gemini, **gemini-3.5-flash-lite** | **PASS: 28/30 (93.3%), 30 of 30 scored** | **PASS** (`deploy-production` then waited for the reviewer; not approved) | GitHub Actions run `48402105779`, job `eval-staging` (20:52–20:59Z), artifact `staging-eval-a6ee40c…` |

**What went wrong on the failed runs (Gemini free tier, not the server):**

- **Run `48335547247`:**
  - Gemini `503 UNAVAILABLE` ("high demand") retries used up the old 30-minute job limit.
  - eval-03 finished in 17 seconds, which shows the evaluator and staging themselves are fast.
- **Run `48356362866`:**
  - The token refresh and `tools/list` worked.
  - eval-01 and eval-02 failed with a network "fetch failed" after about 5 minutes without an answer.
  - eval-03 failed with a 503.
  - eval-04 PASSED.
  - eval-05 to eval-30 all failed with `429 RESOURCE_EXHAUSTED` ("You exceeded your current quota"): 109 retries over about 100 minutes and no recovery. That pattern fits the free tier's daily request quota for `gemini-3.8-flash`, but the cut-off error text did not show which quota it was.
  - The old summary line printed "1/30 passed (100.0%)". The percentage was over scored prompts only. The gate decision was still FAIL.

- **Run `48396311889`:**
  - The new quota stop worked: the job ended after 18 minutes with "daily quota exhausted at eval-08; 22 prompts not run".
  - 6 PASS (eval-01 to 05 and 07). eval-06 FAILED: the model called `get_sales_summary` instead of `answer_business_question`.
  - `gemini-3.8-flash`'s free daily quota ran out after about 20 requests, and a full run needs about 60 to 90. So I switched `EVAL_MODEL` to `gemini-3.5-flash-lite`, which has its own per-model daily quota.

**The passing run, `48402105779` (`gemini-3.5-flash-lite`):**

- 28 of 30 PASS. Every prompt was scored, with no retries, timeouts or quota errors. The job took 6.5 minutes.
- Two FAILs, both the same model choice: the model called `get_sales_summary` instead of `answer_business_question`.
  - eval-06 asks which product sold the most units.
  - eval-14 asks for the best month by revenue.
  - Both questions can be answered from a sales summary, so the tool descriptions could say more clearly which tool owns "top product" and "best month" questions. eval-06 failed the same way on `gemini-3.8-flash`, so this is not specific to the lighter model.
- Some prompts called more than one tool. For example, eval-18 called `list_my_companies` and then `list_orders`. A prompt passes when its expected tool was called without an error.

**Changes after those runs** (the 27/30 threshold, the 30 prompts and the scoring are unchanged):

- Every Gemini request has a 2-minute timeout.
- Network failures and timeouts are retried with the same backoff and 5-attempt cap as 429 and 5xx errors.
- A `429` whose quota is a **per-day** quota stops the run at once instead of waiting. The remaining prompts stay unscored, so the run is still a **FAIL**.
- Errors now name the quota (Google's `quotaId`).
- The pass rate is reported over all 30 prompts.
- Each retry is logged.
- The job time limit is 150 minutes.
- Tests cover all of these without network.
