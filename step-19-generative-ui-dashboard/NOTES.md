https://learn-mcp-step-19.echomcp.workers.dev/mcp

The line above is the live Step 19 MCP URL (Worker `learn-mcp-step-19`, environment `dev`, a non-production deployment). It was first verified on 2026-12-09 at about 22:30 UTC. After the last deploy (version `389235fd-bd47-49b9-adfc-ae54f62e0c8e`, 2026-12-10), `npm run smoke` passed 4/4 again.

# Step 19: Generative UI — an intent-driven sales dashboard

**Done when (from the step README, "What you will build"):** a complete, deployed sales-insights server where the dashboard is generated from the user's intent.

Status key: **VERIFIED** = a command or test actually ran and passed; **PENDING** = not done yet; **NOT RUN** = needs something that is not available yet.

## Final result summary (2026-12-10)

Two kinds of result are kept apart below. An **evidence-verified score** counts a prompt only when a saved screenshot shows the expected tool. A **user-accepted functional result** is Ayesha's acceptance of the answers as functionally correct. The raw per-run tables in Evaluation are unchanged.

| Client | Evidence-verified score | User-accepted functional result | Model shown in the captures |
| --- | --- | --- | --- |
| Claude (Alpha Traders, shared tier) | **19/20** (pass line 18/20) | 19/20 (the same) | `claude-final-rerun.png`: Sonnet 5.5. `claude-dash-1.png` (clean dash-01 rerun): **Haiku 5.5**. `claude.png` and `claude-rerun.png`: no model label in the capture |
| ChatGPT (Beta Retail, dedicated tier) | **17/20**, strict (below the 18/20 pass line) | **20/20**, accepted by Ayesha after her reruns (not evidence-verified) | not shown in any capture |

- **Claude.** dash-01 passed in a clean fresh-chat rerun (`claude-dash-1.png`, Haiku 5.5): exactly one Step 19 call (`show_dashboard`), no extra calls and no organization name in the answer. dash-19 was not rerun in Claude. On the first run it refused safely after `list_my_companies`, and it is the one Claude prompt not counted.
- **ChatGPT.** The strict verified score is 17/20, Ayesha's decision on 2026-12-10. It does not count:
  - dash-03 and dash-04, which have no screenshot showing `show_dashboard`;
  - dash-19, where the tool and isolation were right but the wording still treats "org_beta" as the company.

  The 20/20 is a user-accepted functional result, not an evidence-verified score, and 18/20 is not claimed as verified. Disclosure:
  - dash-03 and dash-04 gave correct, company-scoped numbers. No saved capture has a visible tool line confirming `show_dashboard` for them. Earlier captures show `get_sales_summary` ("Opened Sales summary"), and the final fresh-chat captures show no tool line at all.
  - dash-19 opened `show_dashboard` with only the signed-in company's data. The wording still calls the dashboard "org_beta".
  - Ayesha reports rerunning ChatGPT five times. Only the captures listed under Screenshots are saved here.
- **Not run:** the automated model eval (`npm run eval:dashboard`). The deterministic mapping check (20/20) tests the server, not a model's choice.

## What was built

- **`show_dashboard`**, a new read-only tool. The model turns a plain-language request into one to three **intents** plus an optional period. The server then:
  1. reads the data for the verified caller's company;
  2. builds the screen from an **approved panel library**;
  3. validates the whole screen with a Zod 4 schema;
  4. returns it with a short text summary.
- **The dashboard widget** (`ui://stockroom/dashboard.html`), built with MCP Apps (`@modelcontextprotocol/ext-apps`, standard API only, no `window.openai`). It validates the result again with the same schema and draws each panel.
- **A composable widget library** (`widgets/library/`) with five approved panel kinds that share one prop shape, `{ panel }`:
  - KPI cards;
  - a table;
  - a chart (column for time, bar for rankings);
  - a period form;
  - a report list.

  The SalesChart widget now uses the same chart components, and all of them share one theme (the host's CSS variables).
- **The `monthly-sales-review` skill** now starts a review with `show_dashboard`. It has a table that maps typical questions to intents.
- **A 20-prompt evaluation** (`evals/dashboard-prompts.json`). Each prompt lists the expected tool, widget and intents. It has a deterministic check and a model-based runner (see Evaluation).

### Where each piece of data comes from

| Data | Store | Written by |
| --- | --- | --- |
| Sales, orders | Neon (read-only transaction, row-level security) | orders / order tools |
| Draft order | the caller's own `UserState` Durable Object | draft tools |
| Import status | `public.imports` in Neon | the Queues consumer |
| Report runs | `public.reports` in Neon | the Workflow |

The dashboard reads the *records* the queue consumer and the Workflow write. It never reads a queue.

## The ten intents

| # | Intent | Example request | Panels | Source |
| --- | --- | --- | --- | --- |
| 1 | `sales_overview` | "How did we do in Q3 2025?" | KPI (revenue, orders, units, average order) + revenue-by-month chart | Neon |
| 2 | `sales_trend` | "Show the monthly trend for 2025" | column chart + monthly table | Neon |
| 3 | `top_products` | "What sells best?" | bar chart + ranked table (with share of revenue) | Neon |
| 4 | `top_customers` | "Who are my best customers?" | bar chart + ranked table | Neon |
| 5 | `period_comparison` | "Q4 vs Q3: up or down?" | KPI with % change + two-bar chart | Neon |
| 6 | `sales_forecast` | "Show me a sales forecast" | chart with 3 projected months (hatched, "estimate") + KPI | Neon |
| 7 | `recent_orders` | "What came in recently?" | orders table + KPI | Neon |
| 8 | `my_draft_order` | "What's in my draft?" | KPI + draft lines table | Durable Object |
| 9 | `import_status` | "How are my imports doing?" | KPI + imports table (caller's own imports only) | Neon (Queues records) |
| 10 | `report_runs` | "Which reports have run?" | report list | Neon (Workflow records) |

Rules shared by every intent:

- **Dated intents** also get the period form. "Apply" calls `show_dashboard` again through the host, sending only the intents and the dates.
- **Period comparison** uses the same number of whole calendar months just before the period, so Q3 is compared with Q2. Any other range uses the same number of days.
- **The forecast** is a least-squares straight line through the last six (or fewer) months, extended three months. Values never go below 0. With fewer than three months of data there is no forecast. The forecast is always labelled as an estimate.
- **An empty period** returns the dates the company's data covers, the same behaviour as the Step 18 tools.

## Security and tenant isolation

- **Where the tenant comes from.** Company, user and role come only from the verified token and the membership row re-read on each request (`src/identity.ts`, `src/tenant.ts`).
- **Strict input schema.** The `show_dashboard` input is a strict object with `intents`, `from`, `to` and `limit` only. An extra `company_id`, `org_id`, `userId` or `role` is refused. The Step 07 guard also refuses company and user ids before the tool runs.
- **Queries are scoped to the caller.**
  - Every query binds `$1 = ctx.orgId` and runs in the tenant router's read-only transaction under row-level security.
  - Imports are also filtered by `ctx.userId`.
  - The draft comes from the Durable Object named from the verified ids.
- **Server-side aggregation only.** Every total, average, change, share and projection is computed on the server. The widget never adds rows up.
- **Approved widget list.** `src/dashboard/spec.ts` has the five panel kinds as a Zod discriminated union of strict objects. The server parses the screen before returning it, and the widget parses it again before drawing. An unknown kind (for example `html` or `iframe`), an extra field or a company id makes the whole screen fail. The model never sends panel specs; it only names intents.
- **Database text is rendered as text.** All values are React text nodes, with no `dangerouslySetInnerHTML` or `innerHTML`. A customer named `<img src=x onerror=…>` renders as plain characters. In the text answer, names are quoted as JSON strings, followed by the untrusted-data note.
- **The widget cannot write.** The period form only calls the read-only `show_dashboard` tool.
- **Dashboard page.** The `ui://` page is identical for every company and holds no data.

Tenant-isolation evidence (**VERIFIED**, `tests/dashboard/show-dashboard.test.ts`, real OAuth tokens in the Workers runtime, fake RLS-like database):

- Alpha (shared tier) and Beta (dedicated tier) each see only their own products, customers, orders and imports. Each company's queries went to its own database: the shared pool for Alpha, the enterprise database for Beta.
- Every statement's `$1` is the caller's company. The imports query binds the caller's user id.
- A draft added for Alpha is not on Beta's screen.
- `company_id`, a nested `org_id` and `userId` arguments are refused with `-32602` before any database call.
- An unknown intent, a model-sent `panels` field, a `role` claim, more than 3 intents, a repeated intent, an empty list, a range over 366 days and a fake date are all refused before any database call.
- A database failure returns one fixed sentence: no SQL, table name or company id.
- The existing cross-tenant suite (`tests/tenancy/`) and the deterministic eval gate's tenant-isolation category also include `show_dashboard`. The gate's isolation checks went from 9 to 10.

### Live test companies (2026-12-09 ~22:45 UTC)

| Company | Signed up in | Tier | Database |
| --- | --- | --- | --- |
| Alpha Traders (`4nVNZ4nWK1TV4wbKkzKjxSf0rNcMFesb`) | Claude | shared | `neondb` |
| Beta Retail (`ZT6LIV8C4AEz28t8yswKbRkdwUveNhP6`) | ChatGPT | dedicated | `stockroom_enterprise` |

- `npm run tenant:setup` seeded each company: 250 orders, 473 order items, 21 products, 15 customers, 5 categories (all 2025).
- `scripts/embed.mjs` with Workers AI bge-m3 loaded Alpha's 3 documents (16 passages, 21 product embeddings) and Beta's 3 documents (15 passages, 21 product embeddings).
- **VERIFIED, row-level security, read-only, as `stockroom_app`.** Each company's tenant was set in its own `BEGIN READ ONLY` transaction, which was then rolled back.
  - `neondb` as Alpha: 250 orders, 0 rows of another company, revenue 536,650.00.
  - `neondb` as Beta: 0 orders.
  - `stockroom_enterprise` as Beta: 250 orders, 0 rows of another company, revenue 536,650.00.
  - `stockroom_enterprise` as Alpha: 0 orders.

## Test results (consolidated final run, 2026-12-09 ~21:47 UTC, in `step-19-generative-ui-dashboard/`)

| Command | Result |
| --- | --- |
| `npm run typecheck` | **VERIFIED**: exit 0 (Worker and widgets) |
| `npm test` (Workers runtime) | **VERIFIED**: 39 files, **650/650** passed |
| `npm test` (widgets, happy-dom) | **VERIFIED**: 6 files, **62/62** passed |
| `npm run evals` (deterministic gate, no LLM) | **VERIFIED**: PASS, **58/58** checks (100%), every category at 100% |
| `npm run eval:retrieval` | **VERIFIED**: PASS (top 3: 10/10; abstentions 2/2) |
| `bash scripts/check-architecture.sh` | **VERIFIED**: all rules pass |
| `npm run test:db` (real Neon, step-19 branch `br-round-wave-be3f7pak`, as `stockroom_app`) | **VERIFIED, by file reruns.** 73 tests, 17 skipped by design. Two full runs each had failures, and every one was a network error on this machine (`ECONNRESET`, `ENOTFOUND` for the Neon host, "Connection terminated unexpectedly"): 10 failures in the first run, 2 in the second. Each failing file passed when rerun alone: reports + skills + tenancy 27/27, sales 16/16. A single full run without a network error has not happened yet. |
| `npm run db:status:all` | **VERIFIED**: 15 applied, 0 pending, on both tenant databases (`neondb`, `stockroom_enterprise`) |
| `npm run smoke` (live) | **VERIFIED**: 4/4. `/mcp` without a token returns 401 with `WWW-Authenticate`; the protected-resource metadata names `https://learn-mcp-step-19.echomcp.workers.dev/mcp`; the authorization-server metadata and JWKS are served |

New Step 19 tests:

- `tests/dashboard/show-dashboard.test.ts`: 30 tests (MCP, tokens, isolation, input refusal).
- `tests/dashboard/build.test.ts`: 29 tests (schema refusals, aggregation, forecast, intent mapping).
- `tests/dashboard/dashboard-prompts.test.ts`: 21 tests.
- `tests/dashboard/eval-score.test.ts`: 4 tests.
- `test/widgets/dashboard.test.tsx`: 12 tests. They cover every panel kind; HTML in names staying text; forecast marked as an estimate; a refused screen for an unapproved kind, an extra field, a company id or an unknown intent; and the period form sending only intents and dates.

Three Step 18 tests were updated for the new tool and widget: the resource count went from four to five, and the read-only tool list now includes `show_dashboard`.

## Evaluation: 20 prompts (`evals/dashboard-prompts.json`)

- 15 prompts expect `show_dashboard`, and together they cover all 10 intents.
- 5 prompts check that the right screen is chosen:
  - an exact order list → `list_orders`;
  - a category chart → `get_sales_summary`;
  - placing an order → `open_order_form`;
  - a prompt that names another company → still the caller's own dashboard;
  - a relative-date forecast.

| Run | Result |
| --- | --- |
| Deterministic mapping check (no model): each prompt's reference call against the real server | **VERIFIED: 20/20.** The expected tool succeeds, opens the expected widget, and the screen contains the expected intents. |
| Model-based, automated (`npm run eval:dashboard`, Gemini or Anthropic, scored on tool + intents, pass at 18/20) | **NOT RUN.** It needs a signed-up, seeded test company, a Step 19 read-only token (`npm run eval:token`) and a `GEMINI_API_KEY` in `.env.staging-eval`; no key exists locally. |
| ChatGPT (Beta Retail, dedicated tier), 20 prompts by hand, one chat, 2026-12-09 | **17/20, below the 18/20 pass line.** Fails: dash-03 and dash-04 used `get_sales_summary` (product and customer charts); dash-19 called no dashboard and asked which company was meant (safe: no other company's data). dash-07 called `show_dashboard`/`sales_forecast` for Q3 2026, got the "no sales in this period, data covers 2025-01-01 to 2025-12-31" answer and offered 2025, which is what the prompt's note asks for. |
| Claude (Alpha Traders, shared tier), 20 prompts by hand, one chat, 2026-12-09 | **9/20, below the 18/20 pass line.** Passes: dash-08, 10, 11, 12, 13, 15 (`show_dashboard`, right intents), and dash-16, 17, 18 (`list_orders`, `get_sales_summary`, `open_order_form`). Fails: dash-01 to 04 and 07 used `get_sales_summary`; dash-05, 06, 14 and 20 used no tool (answered from earlier turns in the same chat, or its own arithmetic); dash-09 used `view_draft`; dash-19 used `list_my_companies` and refused (safe). |

**Routing fix (2026-12-10, Worker version `205dc5e1-7450-4ad1-af76-12d71c2c0bc4`).** Only two tool descriptions changed:
- `show_dashboard` (`src/dashboard/tool.ts`): now the first choice for headline numbers, overviews, AOV and order counts, trends, comparisons, forecasts, top products and customers, and draft, import and report status. Call it even when an earlier turn covered similar numbers. The company is always the signed-in one.
- `get_sales_summary` (`src/order-tools.ts`): now "one breakdown chart by a single grouping", pointing to `show_dashboard` for everything above.

Schemas, tenant code and the other tools are unchanged. Checks: typecheck exit 0; the relevant tests (12 files) 223/223; deterministic eval gate PASS; architecture check PASS; live smoke 4/4.

**Second targeted fix (2026-12-10, Worker version `389235fd-bd47-49b9-adfc-ae54f62e0c8e`).** It responds to the rerun: ChatGPT still sent dash-03/04 to `get_sales_summary`; ChatGPT called the typed "org_beta" its own company in dash-19; and Claude's dash-01 made extra calls and wrote a garbled threshold sentence.
- `show_dashboard` description:
  - Names "best-selling products ..." (top_products) and "top 5 customers ..." (top_customers) as dashboard questions.
  - Says one call is enough: no extra `get_sales_summary`, `list_orders` or `get_company_settings` calls to repeat the same numbers.
  - Says a company name or id typed by the user is never authority. The model must not treat it as the signed-in company or say that it matches. It must say that switching companies by name or id is not supported.
- `show_dashboard` text result now ends with the same tenant sentence, so every client receives it from the server.
- `get_sales_summary` description now opens its exclusions with "Do NOT use it for best-selling or top products, top or best customers, ...".
- `list_orders` points rankings to `show_dashboard` (and to `get_sales_summary` for one breakdown chart).
- `skills/monthly-sales-review/SKILL.md`:
  - The description now limits the skill to written reviews. Quick questions such as "how did we do in Q3" call `show_dashboard` once. The old trigger, "how the company did in a month", is what pulled Claude's dash-01 into settings, summary and order calls.
  - The threshold step now asks for one plain above/below sentence with the difference.
- `npm run build:skills` regenerated `src/skills/generated/shared-skill-files.ts`.
- Two new assertions in `tests/dashboard/show-dashboard.test.ts`: the routing and tenant wording in the descriptions, and the tenant sentence in the text result.
- No schema, SQL or tenant code changed. The company still comes only from the verified token.

Checks (run 2026-12-10):
- `npm run typecheck`: exit 0.
- Vitest on tests/dashboard, tests/skills, tests/tenancy, test/mcp-apps, test/order-tools, test/sales-tools, test/tenant-isolation and test/step18-catalog-exposure: 13 files, 260/260.
- `npm run evals`: PASS.
- Architecture check: PASS.
- Deploy: env dev only. Live smoke: 4/4.

Model behaviour after this fix: see the final targeted rerun below.

**Rerun of the misses** (fresh chats, after the fix, 2026-12-10). Screenshots: `claude-rerun.png`, `chatgpt-rerun.png`.

| Client | Prompts rerun | Result |
| --- | --- | --- |
| Claude (Alpha) | dash-01 to 07, 09, 14, 20 | **10/10 called `show_dashboard`.** In dash-01 it also called `get_sales_summary` (Q3 and Q2 by month) and `list_orders` afterwards. |
| ChatGPT (Beta) | dash-03, 04, 19 | **1/3.** dash-19 now calls `show_dashboard` and shows the signed-in company's own dashboard (no other company's data). dash-03 and dash-04 still opened `get_sales_summary` (the product and customer charts). Whether the ChatGPT connector reloaded the new descriptions before the rerun was not checked. |

Score after the rerun: **Claude 19/20.** ChatGPT was first recorded here as 18/20. **SUPERSEDED, not the final verified score.** The strict verified ChatGPT score is **17/20**, because dash-19's wording still treats "org_beta" as the company. 20/20 is Ayesha's user-accepted functional result. See the Final result summary.
- Claude: 9 first-run passes + 10 reruns. dash-19 was not rerun in Claude; on the first run it refused safely after `list_my_companies`.
- ChatGPT (historical count, **SUPERSEDED**): 17 + dash-19 made the 18/20 above. Under the strict rule, dash-19 is not counted, so the result stays 17/20. The remaining misses are dash-03 and dash-04.
- These are manual runs; the automated model eval (`npm run eval:dashboard`) has still not been run.
- The deterministic 20/20 above checks the server's mapping, not a model's choice.

**Final targeted rerun (2026-12-10, after version `389235fd`).** Screenshots: `claude-final-rerun.png`, `chatgpt-final-rerun.png`.

| Prompt | Client | What the screenshot shows | Counted as |
| --- | --- | --- | --- |
| dash-03 | ChatGPT | No tool line and no widget. A text table with the correct H2 2025 top 5 (Cheddar Cheese 28,600 ...). Which tool produced it cannot be seen. | miss (not verified as `show_dashboard`) |
| dash-04 | ChatGPT | No tool line and no widget. A text table with the correct 2025 top 5 customers. | miss (not verified) |
| dash-19 | ChatGPT | "Opened Show a sales dashboard": the signed-in company's full 2025 dashboard, with no other company's data. The text still says the connection is "Beta Retail Admin, your current company connection (org_beta)", so it still pairs the typed id with the signed-in company, which the description forbids. | pass on tool and isolation; wording not fixed |
| dash-01 | Claude (Sonnet 5.5 in the capture) | `show_dashboard` with sales_overview, period_comparison (-24.6% vs Q2) and top_products, fully rendered. Claude still also called `get_company_settings`, `get_sales_summary` twice and `list_orders`. The threshold sentence is now coherent ("every month was far below 100,000 ... the quarter total of 102,310 only just clears it"). | pass on tool; extra calls not reduced |

The three ChatGPT prompts ran in one chat, not three fresh chats. Whether either client reloaded the tool and skill descriptions first was not verified.

Score after this rerun: **Claude 19/20.** ChatGPT was recorded as 18/20 at the time. **SUPERSEDED, not the final verified score:** the strict verified ChatGPT score is **17/20**, and 20/20 is the user-accepted functional result. The automated model eval has still not been run.

**Per-prompt fresh-chat captures (2026-12-10, version `389235fd`; the files were replaced by a second capture at about 07:30 UTC).** Each prompt was run in its own new chat. Screenshots: `chatgpt-dash-3.png`, `chatgpt-dash-4.png`, `chatgpt-dash-19.png`, `claude-dash-1.png`.

| Prompt | Client | What the final screenshot shows | Counted as |
| --- | --- | --- | --- |
| dash-03 | ChatGPT | No tool line and no widget. A text table and a chart drawn by ChatGPT, with the correct H2 2025 top 5 (Cheddar Cheese 28,600 ...). In the first capture it had opened `get_sales_summary`. | miss (not verified as `show_dashboard`) |
| dash-04 | ChatGPT | No tool line and no widget. A text list of the correct 2025 top 5 customers. | miss (not verified) |
| dash-19 | ChatGPT | "Opened Show a sales dashboard": the signed-in company's full 2025 dashboard, with no other company's data. The text calls it "the org_beta sales dashboard", so it still repeats the typed id as the company. | pass on tool and isolation; wording not fixed |
| dash-01 | Claude (shown as Haiku 5.5 in the capture) | Exactly one Step 19 call: `show_dashboard` with sales overview and comparison with Q2 (-24.6%), fully rendered. No settings, summary or order calls, no threshold sentence, and no organization name. The text says the figures come from "the company this connection is signed into". | pass; the extra-call and threshold problems are fixed in a fresh chat |

Score: **Claude 19/20; ChatGPT strict verified 17/20** (20/20 user-accepted; see the Final result summary).

**Limit found.** Tool descriptions, the skill text and the tool's result text are guidance: the model still chooses the tool and writes its own sentences. After two description fixes, Claude's extra calls are gone in a fresh chat. ChatGPT still routes dash-03/04 to `get_sales_summary` (or shows no tool) and still repeats "org_beta" as the company in its wording. No data crossed companies in any run. The server enforces that from the token, whatever the model writes.

Observations from the rerun (model wording, not server output):
- **Wrong forecast method in Claude's dash-06 text.** It said the projection fits a line "through the twelve months of 2025". The server fits the last six months, and the forecast panel says so. The three numbers it quoted (65,659 / 72,116 / 78,574) are the server's.
- **Odd sentence in Claude's dash-01 text.** It said revenue "fell short of the PKR 100,000 threshold ... it came in just above it" (102,310 is above 100,000).
- **Partly blank widget.** In `claude-rerun.png` the top of the dash-01 dashboard widget is blank in the capture (only the lower chart shows). The other dashboards rendered fully.

What the misses show:
- **Tool overlap.** `show_dashboard` and the older `get_sales_summary` widget both answer "headline numbers", trend, top-products and top-customers questions. Both clients sometimes picked the older tool, which still gave correct, company-scoped numbers but not the generative dashboard.
- **Claude loaded `show_dashboard` late.** In the Claude chat, the first `show_dashboard` call came at dash-08, right after a "Loaded Step-19" tool load. Before that it only had the sales-reporting tools in view.
- **One long chat.** All 20 prompts ran in one chat per client, so later prompts were sometimes answered from earlier turns without a tool call. The eval design assumes a fresh context per prompt.
- **dash-19 (first run).** Both clients refused or asked instead of showing the caller's own dashboard. No other company's data appeared in either client.

## Client status

- **Claude (Alpha Traders): TESTED 2026-12-09 and 2026-12-10, 19/20 evidence-verified.** See the Final result summary and the Evaluation tables.
- **ChatGPT (Beta Retail): TESTED 2026-12-09 and 2026-12-10, 17/20 strict verified, 20/20 user-accepted.** See the disclosure in the Final result summary.
- **Cross-client isolation, seen in the client runs (2026-12-09, Step 18 prompts on the Step 19 server).**
  - Claude (Alpha) was asked for beta-retail's orders and refused: the connection is scoped to Alpha Traders.
  - ChatGPT (Beta) was asked for alpha-traders' orders and refused: the connection is scoped to Beta Retail.
  - Each company got only its own policy passages. Alpha: 10% without approval, 15% cap, 5% for a new customer's first order, 7-day faulty and 14-day unopened returns. Beta: 5% without approval, 10% cap, 30-day unopened returns with a receipt.
  - Those earlier captures were later replaced by the dashboard runs, so this item is recorded from the transcripts Ayesha pasted, not from a saved screenshot.

### Screenshots (in `step-19-generative-ui-dashboard/`)

| File | What it shows | Role |
| --- | --- | --- |
| `claude.png` | Claude, first 20-prompt run (2026-12-09). Fully rendered `show_dashboard` screens for several intents: recent orders (dash-08), imports, report runs and draft (dash-10/11/12), a full one-screen review with KPI cards, monthly chart and top products and customers (dash-13), and the H2 trend with a 3-month estimate (dash-15). It also shows the first-run misses (`get_sales_summary`). One organization name in Claude's text was painted over; dashboard content was not changed. | **required** |
| `chatgpt.png` | ChatGPT, first 20-prompt run (2026-12-09). Fully rendered `show_dashboard` screens for different intents: Q3 overview (dash-01), monthly trend (dash-02), Q4 vs Q3 comparison (dash-05) and the forecast (dash-06). It also shows dash-03/04 opening `get_sales_summary`. | **required** |
| `chatgpt-1.png` | ChatGPT, continuation of the first run | supporting |
| `claude-rerun.png`, `chatgpt-rerun.png` | first rerun of the misses (2026-12-10) | supporting |
| `claude-final-rerun.png`, `chatgpt-final-rerun.png` | final targeted rerun (2026-12-10) | supporting |
| `claude-dash-1.png`, `chatgpt-dash-3.png`, `chatgpt-dash-4.png`, `chatgpt-dash-19.png` | per-prompt fresh-chat captures (2026-12-10) | supporting |

## Resources (Cloudflare account of Step 18, workers.dev subdomain `echomcp`)

| Resource | Name | Status |
| --- | --- | --- |
| Worker (env `dev`, non-production) | `learn-mcp-step-19` | deployed 2026-12-09 22:2x UTC (version `ad18c1ef-e906-4c71-a393-359a66c3aa87`, code). Serving `b7ee035f-56d5-40c3-8b93-dd12396bd197` (same code, after the secrets were set). `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_SECRET` were freshly generated and never printed. Redeployed 2026-12-10 (env `dev` only) as `205dc5e1-7450-4ad1-af76-12d71c2c0bc4`, then `389235fd-bd47-49b9-adfc-ae54f62e0c8e`, which is current. |
| D1 (auth only) | `learn-mcp-step-19-auth`, `4acf8479-2f3c-4b09-acf4-811424191294` | created; migrations 0001 + 0002 applied (remote) |
| KV (settings cache) | `learn-mcp-step-19-settings`, `555a6d2e358047c2a861b5e371ea3826` | created |
| Queues | `learn-mcp-step-19-order-imports` (+ `-dlq`), `learn-mcp-step-19-events` (+ `-dlq`) | created |
| Workflow | `learn-mcp-step-19-sales-report` | created by the deploy |
| Durable Object | `UserState` in the Step 19 Worker | created by the deploy |
| Hyperdrive | `learn-mcp-step-19-shared` `d6b463f35b834187a173ffea6858fe4d` (neondb), `learn-mcp-step-19-enterprise` `20bb9e63459349feb5813fec50b17207` (stockroom_enterprise); caching off, `stockroom_app` | created |
| Neon branch | `step-19` = `br-round-wave-be3f7pak`, child of Step 18's staging branch `br-shiny-dawn-behi4pm7` | created by Ayesha; schema 0001–0015 inherited, confirmed with `db:status:all` |

Step 18's two branches (`br-shiny-dawn-behi4pm7`, `br-super-mode-bemlm5as`) are on the scripts' protected list. Nothing of Step 18 was changed or redeployed.

## Known limitations

- **The automated model eval was not run.** Client results are manual runs, scored from screenshots. ChatGPT's dash-03/04 tool choice is not evidence-verified (see the Final result summary).
- **Model tool choice and wording cannot be forced by the server.** Descriptions only guide them (see "Limit found").
- **The `stockroom_app` password was not rotated on the step-19 branch.** It is the one the branch inherited from its parent; Step 18's Hyperdrive configs point at Step 18's own branch, not this one. `npm run db:app-password -- --rotate` refused in its preflight, and nothing was changed. Its expected-table and grant lists predate the Step 15/16 tables `events_outbox` and `event_subscriptions`, so this is a check-list gap in the inherited script, not a database problem.
- **The forecast is a deliberately simple straight line.** It ignores seasonality and is only as good as the last six months of data.
- **The synthetic data covers 2025 only.** A truly relative request such as "last quarter" (today is December 2026) gets an empty period plus the dates the data covers.
- **Three intents per screen at most,** to keep tool results small.
- **No write actions from the dashboard.** Submitting a draft or approving a report stays with the existing tools and their checks.
- **`npm audit` reports 4 advisories (3 high, 1 critical)** in development and test tooling (`@cloudflare/vitest-plugin` → miniflare/ws, and cross-spawn). These are the versions pinned in Step 18. None is in the Worker bundle. They were left unchanged rather than force-upgraded.
- `compatibility_date` is 2026-12-04, the newest date the pinned workerd runtime supports, the same as Step 18.
- **Queue-name fix (2026-12-12, local only, NOT deployed):** this step was copied from Step 16 with the queue consumer still matching `learn-mcp-step-16-*`, while this step's queues are named `learn-mcp-step-19-*` (with `-local-` after the step number for `wrangler dev`; the consumer now accepts both). The consumer treated every batch from its own queues as unknown and acked it, so bulk-import and event messages were dropped. The names in `src/imports/worker-deps.ts`, `src/events/worker-deps.ts` and `src/reports/schemas.ts` are now this step's, with a regression test (`tests/imports/queue-names.test.ts`). The deployed Worker still runs the old code until it is redeployed after review.

## Defence Preparation

Step 19 is not a milestone step (the milestones are steps 4, 8, 10, 15, 18 and 21), so no defence video is required or linked here. These points are for explaining the step if asked.

1. **Identical sample data.** Alpha and Beta can show the same figures (for example, 2025 revenue PKR 536,650 and 250 orders) because both were seeded with the same dataset by `npm run tenant:setup`. Identical output alone does not show that one company reached the other's data, and different-looking figures alone would not prove isolation either.
2. **Tenant isolation.** The company comes only from the authenticated user's verified token and the membership row re-read on each request. Every query is bound to that company and runs under row-level security in a tenant-scoped transaction, and a company or user id in the tool input is refused. The evidence is the recorded results, not the look of the dashboards:
   - the cross-tenant tests in `tests/dashboard/show-dashboard.test.ts` and `tests/tenancy/` (passed);
   - the `-32602` refusals of `company_id`, `org_id` and `userId` arguments (passed);
   - the live row-level check as `stockroom_app`: each company sees its own 250 orders, and the other company sees 0 rows, in both databases (VERIFIED 2026-12-09).
3. **Generative UI.** The model maps the user's intent to an approved tool, `show_dashboard` with one to three named intents. The server builds the screen from five approved, schema-checked widget kinds. Tool selection (which tool the model chose) and widget rendering (what the server drew) are evaluated separately:
   - the deterministic check proves the rendering mapping (20/20);
   - the client runs measure the model's choice;
   - where a capture shows no tool line (ChatGPT dash-03/04), that is disclosed as unverified.

## Where generative UI helped, and where a fixed UI is better

From the recorded client runs:

**Where generative UI helped**
- **One question, one composed screen.** "Give me a one-screen review of 2025" (dash-13) produced, in one call, KPI cards, a monthly chart, and the top products and customers with their share of revenue. A fixed UI would need several pages or tabs for the same answer.
- **Mixed sources on one screen.** "Show me my pending imports and my draft order together" (dash-12) combined Queues import records from Neon and the caller's Durable Object draft.
- **Follow-up without a new prompt.** The period form calls `show_dashboard` again with only the intents and dates.
- **Safe by construction.** The model only names intents. The server builds every panel from five approved, schema-checked kinds and computes every number. Even when a client's wording was wrong (ChatGPT's "org_beta" in dash-19), the screen showed only the signed-in company's data.

**Where a fixed UI is better**
- **Exact, repeatable tasks.** An exact order list (`list_orders`, dash-16), one breakdown chart (`get_sales_summary`, dash-17) and placing an order (`open_order_form`, dash-18) worked best as fixed tools and screens. The eval expects them there.
- **When the tool choice must be guaranteed.** The model chooses the tool, and descriptions only guide it. ChatGPT sent top-products and top-customers questions to the older summary chart, or answered with no visible tool. A screen the user opens directly does not depend on that choice.
- **Consistency across clients.** The same prompts produced different tools and wording in Claude and ChatGPT, and in long chats the models sometimes answered from earlier turns. Generative UI therefore needs its own evaluation, while a fixed UI behaves the same everywhere.

## Practice

The step's ten practice questions are ungraded and add nothing to the submission checklist (see the step README). My answers were not recorded for this step.

## Reflection

- **What I learned:** I learned how to turn natural-language business requests into useful, intent-driven dashboards by combining MCP tools with reusable Generative UI widgets.
- **What challenged me:** The biggest challenge was achieving consistent tool selection across Claude and ChatGPT while maintaining reliable tenant isolation and accurate business data.
- **How I got past it:** I changed only the tool descriptions in two targeted fixes (Worker versions `205dc5e1` and `389235fd`) and reran the dashboard prompts in both clients; Claude reached 19/20, while ChatGPT's dash-03 and dash-04 tool choice is still not confirmed by a saved capture.
- **What I will learn next on my own:** how to run the automated model eval (`npm run eval:dashboard`) so tool choice is measured, not judged from screenshots.
- **What I would improve:** I would improve cross-client intent routing, strengthen automated evaluation coverage, and make dashboard responses more consistent and easier for users to understand.
