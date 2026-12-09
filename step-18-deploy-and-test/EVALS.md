# Step 18 evaluations

Step 18 uses **two** kinds of evaluation. Neither calls the Anthropic API.

> **This is an alternative evaluation approach, not an Anthropic-powered eval.** The step README suggests running the step 17 eval script through the Claude API's MCP connector. This project has no Anthropic API key, and the step 17 script could not work as a gate (it used a retired model id, sent no `anthropic-version` header, crashed in stage 2 and never failed on a low score). So the automated release gate is a **deterministic** harness, and model behaviour is judged by the **manual** runs in Claude and ChatGPT below. No result here is reported as passed unless it actually ran.

## 1. Automated: deterministic eval harness (required CI gate)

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

**Result on the current code (2026-12-07):** PASS, 56/56 checks (100%), exit 0.

What it does not cover: how a model chooses tools from a natural-language request. The manual runs below cover that. Real row-level security on Neon is covered by `npm run test:tenancy:db` against the staging branch.

## 2. Manual: 30 prompts in Claude and 30 in ChatGPT

The 30 prompts in `evals/prompts.json` (expected tool, expected widget, expected behaviour) are run by hand: once in Claude (claude.ai or Claude Desktop) and once in ChatGPT, against **staging** before a production approval.

For each prompt, record: the tool the client chose, whether that is the expected tool, whether the widget showed, whether the answer was correct, and any client difference. Pass rule for a release: at least 27 of 30 (90%) correct tool choices in each client, and no tenant-isolation or security failure.

| Run | Environment | Client | Correct tool | Widget shown when expected | Notes |
| --- | --- | --- | --- | --- | --- |
| pending | staging | Claude | 0/30 run | 0/30 run | staging is deployed and seeded (2026-12-08); the 30-prompt pass has not started |
| pending | staging | ChatGPT | 0/30 run | 0/30 run | staging is deployed and seeded (2026-12-08); the 30-prompt pass has not started |

**Ad-hoc checks so far (not part of the 30-prompt score).** On staging, 2026-12-08, `get_sales_summary` returned the correct 2025 totals in both clients: Claude as Alpha Traders and ChatGPT as Beta Retail, each PKR 536,650 from 250 orders (1,615 units). ChatGPT's monthly breakdown (12 months, December highest at PKR 79,495, February lowest at PKR 22,530) matched a direct database check. None of the 30 prompts expects `get_sales_summary`, so these checks don't count towards the score. Details are in `TEST-PLAN.md` under Run log.

Results are recorded per prompt in `NOTES.md`, and this table is updated with the actual numbers.

## 3. Optional: Gemini (not set up)

The owner allowed supplementary AI evaluations with Gemini, as long as they are optional. A `GEMINI_API_KEY` exists in this machine's shell environment, but I have not tested it and I have not built a Gemini eval. It is not part of any gate.
