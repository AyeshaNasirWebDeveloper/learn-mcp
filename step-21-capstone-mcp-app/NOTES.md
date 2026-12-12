**Live `/mcp` URL (production, the URL for the submission form):** https://learn-mcp-step-21.echomediawave.workers.dev/mcp

# Step 21 NOTES: Stockroom Inventory (capstone)

- Status (2026-12-11): **production is live on version `7c984bfb-aa79-4c39-ad68-bf7cab8a15b6`** at 100 percent of traffic. It was deployed at 15:44 UTC on 2026-12-11 and includes the stock-lock and currency fixes.
- Rollback target: `de1ce444-97a4-47ac-9843-a074f06dd395`, the version live before that deploy (2026-12-10 22:04 UTC). `a30cd17a-1473-46df-ab9e-5bac04f15317` is older history, not the rollback target.
- Production smoke checks (read-only, 2026-12-11): `/mcp` returns 401 without a token, with a `WWW-Authenticate` header. The sign-in page returns 200. The bindings match the previous version. Authenticated checks (tenant isolation, a live stock movement, widgets) are NOT RUN on production: they need a passkey sign-in, and a stock movement would change production data.
- Staging: latest live version `049992f9-aad0-4f5c-b9e1-47b100c2664f` (100 percent, deployed 2026-12-11 22:20 UTC from the reviewed source, with the KPI narration fix). Its KPI and PO-9001 display behaviour is BEHAVIORALLY VERIFIED from user-supplied evidence (section 4c). Its source commit is NOT VERIFIED. Earlier staging versions: `791b1a7c-4990-4e47-a478-e158794ac624` (20:18 UTC) and `8d95bebb-73d5-4559-a1a0-7f28dee0709c`. Neither earlier version is claimed to contain either fix.

**Staging `/mcp` URL (used for all client tests in this document):** https://learn-mcp-step-21-staging.echomediawave.workers.dev/mcp
- Latest live version: `049992f9-aad0-4f5c-b9e1-47b100c2664f` (earlier: `791b1a7c-4990-4e47-a478-e158794ac624`, `8d95bebb-73d5-4559-a1a0-7f28dee0709c`).

Status key used below: **VERIFIED** = run and passed, with the evidence named. **PARTIAL** = some of it is verified, the rest is not. **NOT RUN** = not run yet. **USER ACTION** = needs Ayesha. **DOCUMENTATION ONLY** = written, with no test behind it. **JUSTIFIABLY OMITTED** = deliberately not built, with the reason given.

## 1. What it is

Stockroom Inventory is a multi-tenant MCP server for a small distributor or retailer. A company's Managers and Staff connect Claude or ChatGPT to it. The server works out the company and the role on every request, then serves:
- 16 tools for products, stock, suppliers and purchase orders.
- Two resources and two starter prompts (Extra 1).
- Two skills, `weekly-reorder-review` and `company-reorder-playbook`, with a plain-tool fallback `run_weekly_reorder_review` (Extra 2).
- Four MCP App screens: stock table, reorder form, purchase-order card and KPI dashboard.

Each company sees only its own products, suppliers, purchase orders, stock movements and playbook.

## 2. Architecture

```mermaid
flowchart LR
  subgraph Clients
    CL[Claude]
    CG[ChatGPT]
  end
  CL -->|OAuth bearer token| MCP["/mcp (Worker)"]
  CG -->|OAuth bearer token| MCP
  MCP --> ID["identity: company and role from the token, membership checked in D1 on every request"]
  ID --> TOOLS["16 tools, 2 resources, 2 prompts, 2 skills, 4 screens"]
  TOOLS --> REPO["repo: fixed SQL with numbered parameters only"]
  REPO --> DB["db: one transaction per call, company set with set_config"]
  DB -->|Hyperdrive, connector role without BYPASSRLS| NEON[("Neon Postgres: forced row-level security on every business table")]
  ID --> AUTH[("D1: users, sessions, passkeys, organizations, roles")]
  TOOLS --> AUDIT["audit log: user, tool, time, outcome (no arguments)"]
```

The boundaries are in `ARCHITECTURE.md` and are enforced by `npm run test:architecture`. Threats, controls and tests are in `SECURITY.md`.

## 3. Requirements audit (official Step 21 README)

### Core rows

| Core row | Status | Evidence and gap |
| --- | --- | --- |
| Remote server, good tools | VERIFIED | 16 tools listed live on staging (`tools/list`). Annotations are set, and errors are recoverable. Used from Claude and ChatGPT. |
| Sign-in, many companies | VERIFIED | Passkey sign-up and sign-in, recovery codes, and two companies connected at once (Alpha Traders in Claude, Beta Retail in ChatGPT). Real-device passkeys (Windows Hello and phone) and the real-browser recovery code were confirmed by Ayesha on staging (reported 2026-12-10; see section 6). Production: deployed, unauthenticated checks only. |
| Tenant isolation everywhere | PASS | Implemented: the company comes only from the verified token (`src/tenant.ts`); forced row-level security on the six business tables (`db/migrations/0002_row_level_security.sql`); every business query filters by `org_id` (`src/inventory/repo.ts`); per-company settings in `company_playbook`; audit lines carry the company (`src/audit.ts`, `tests/security/audit.test.ts`). Tests: `tests/tenancy` and the RLS integration tests (4 of 4 on the disposable branch). Tenant-scoped KV keys, Durable Object names, messages, runs and events are NOT APPLICABLE: this build uses none of those resource types (section 5 table). Nothing was implemented for them. Reading: the rubric's criterion ("every data access scoped to the signed-in user and their company... the cross-tenant suite passes") is met, and the README row's named categories apply only to resources the build uses. If the owner reads the row literally, it needs a decision. |
| Business data in 3NF | PASS (reading of the migrations, section 5a; no normalisation checker was run) | Schema in `db/migrations/0001_inventory_core.sql`, applied to the disposable branch and to production. |
| Screens in the chat | VERIFIED | Stock table, reorder form, purchase-order card and KPI dashboard all rendered in Claude and ChatGPT (screenshots in section 10). |
| Safe against attack | PASS | The official criterion (threat model, token audience checks, least-privilege tools, elicitation confirmations, injection test on supplier and order notes) is met: `SECURITY.md` lists 22 risks, each with a control and a test; audience, role, confirmation and injection tests in `tests/security` and `tests/inventory`. Open caveats, not part of the criterion: replay of a used confirmation token is a TODO. R7 (the server cannot stop a model from being persuaded; the model checks E23 and E24 are not run) and R12 (a pattern scan, not an external scanner). NOT IMPLEMENTED: R16 (rate limit; the README does not require it). |
| Proven and observable | PASS | Tests, run folder by folder on 2026-12-11 (`npx vitest run`, Workers pool): `tests/security` 64 passed and 2 todo (13 files, including the new `tests/security/audit.test.ts`, 3 tests); `tests/inventory` and `tests/tenancy` 71 passed (4 files). Widget suite (`vitest.widgets.config.ts`): 15 passed (2 files), run earlier this session and not rerun in this pass. Typecheck, architecture check, secret scan and eval-format check passed. Database suite 10 of 10 on the disposable branch. Still TODO, not implemented: replay of a used confirmation token, and refusal of a token used by a different user in the same company. Observability: Workers logs and structured audit lines (company, user, tool, outcome); staging traces enabled (version `791b1a7c`) and visible: on 2026-12-11 the owner confirmed the Cloudflare Traces list for `learn-mcp-step-21-staging` shows POST `/mcp` traces from the last 15 minutes (durations 822 ms and 6.76 s, 4 and 5 spans; span details not opened in this review); production logs only. CI: `.github/workflows/step-21-capstone-mcp-app.yml` checked locally (YAML parses, no deploy step, no secrets), and it has NOT run on GitHub until the reviewed commit is pushed. NOT RUN: Claude Desktop E01 to E25 as a separate run, the Beta Retail ChatGPT Staff list (`evals/staff-evaluation.md` section 7), and the model-side injection checks E23 and E24. The Alpha Traders Staff evaluation ran on staging: Claude 13 PASS and 1 PARTIAL, ChatGPT 14 PASS (section 4b). |
| Production | DEPLOYED, unauthenticated checks passed | Deployed 2026-12-11 as version `7c984bfb` (100 percent). Rollback target `de1ce444`. Authenticated production checks: USER ACTION. |
| A price | DOCUMENTED | Two separate commercial models, not two prices for one service. (1) Proposed software subscription: USD 150 per month per company (section 11 and CLIENT.md). (2) Separate initial service offering: USD 15 per completed weekly review (section 15). Both are planning figures, not market-tested or agreed. |

### Extras chosen (two required)

| Extra | Status | Justification |
| --- | --- | --- |
| Extra 1: resources and starter prompts | VERIFIED on staging (resources listed live). Prompts exist in code. | Stock staff need the supplier terms and the catalog without a tool call. A tool would work too, but resources are the right shape for reference data. |
| Extra 2: Skills over MCP, with fallback | VERIFIED on staging (`skills/list` returns 2 skills). Client support NOT RUN. | The weekly reorder review and the company's playbook are repeatable procedures. Clients without skill support still get `run_weekly_reorder_review` as a tool (fallback). |

### Extras not chosen (one line each)

- **Company sign-in (SSO):** no client asked for an identity provider, and the SSO plugin would add an installation this step does not need.
- **Enterprise tier (dedicated database):** the sample companies share tables with forced RLS, which the cross-tenant suite proves; a dedicated database is not needed for a small distributor.
- **Search by meaning (pgvector):** the supplier terms are read as a resource, so no retrieval question set is needed.
- **Fast, slightly stale data (KV):** the catalog is read from Neon, and the data is small enough that a cache adds a stale-data risk without a measured need.
- **Consistent per-user state (Durable Objects):** the reorder draft is created in one call, so no multi-message draft state is needed.
- **Background work (Queues):** the sample imports are small; a CSV import would be the first candidate to add.
- **Multi-step job with waiting (Workflows):** the approval is a two-step confirmation in the chat, with no waiting period.
- **Long-running work (Tasks):** the weekly review finishes in one call.
- **Telling the client when something happens (Events):** no client has asked for push notifications yet.
- **Self-serve plans and billing (Stripe):** this build is one bespoke product for one client, which is usually invoiced instead.
- **Directory listing:** no directory submission is planned before a client is signed.

## 4. Tests and evaluation (existing evidence; nothing rerun in this pass)

| Check | Result | Where |
| --- | --- | --- |
| Server typecheck | Passed (exit 0) | `npx tsc --noEmit` |
| Widget typecheck | Passed (exit 0) | `npx tsc -p tsconfig.widgets.json --noEmit` |
| Cross-tenant suite over MCP requests | 28 of 28 passed | `tests/tenancy/cross-tenant.test.ts` (fake RLS database) |
| Row-level security on the real Neon staging branch | 4 of 4 passed | `tests/tenancy/rls.integration.test.ts` with the connector role |
| Widget render tests | 11 of 11 passed | `test/widgets/screens.test.tsx` (happy-dom) |
| Purchase-order text | 4 of 4 passed (includes the plain-amount tests) | `tests/inventory/product-line.test.ts` |
| Sign-in page redirect rules | 6 of 6 passed | `tests/security/sign-in-continue.test.ts` |
| Recovery codes | 9 of 9 passed (automated) | `tests/security/recovery.test.ts` |
| Passkey refusals | 6 of 6 passed | `tests/security/passkey.test.ts` |
| Architecture check | Passed | `npm run test:architecture` |
| Input limits (R6) | Passed, 8 tests | `tests/security/input-limits.test.ts` (schema limits only) |
| Quoted stored text (R7) | Passed, 4 tests | `tests/security/untrusted-text.test.ts` (model behaviour is NOT tested; see E23 and E24) |
| Skill digests (R11) | Passed, 4 tests | `tests/security/skill-digest.test.ts` |
| Safe database errors (R13) | Passed, 4 tests | `tests/security/safe-errors.test.ts` |
| Membership change mid-session (R15) | Passed, 2 tests | `tests/security/membership.test.ts` (local harness, D1 changed during the test) |
| Secret scan (R12) | Passed, 84 files | `scripts/check-secrets.mjs`, run by `npm test` |
| Evaluation set, deterministic check | 25 prompts, tools, screens and resources exist | `npm run test:evals` |
| Evaluation prompts run in production, both clients (25 prompts each, 2026-12-11) | USER-REPORTED, not verified by Claude. Run as Manager only; Staff results are in section 4b. | Ayesha's transcripts |
| Claude Desktop, E01 to E25 | NOT RUN as a separate Desktop evaluation. `claude-desktop.PNG` shows the Claude Desktop window with a Step-21 production conversation (read-only answers). The owner reports the same account and the same synced conversation in claude.ai and Desktop. That does not prove each E01 to E25 tool call was executed from Desktop. Owner decision: run the Desktop set, or record this as a limit. | Owner |
| Database integration tests, disposable Neon branch (2026-12-11) | 10 of 10 passed: 4 RLS tests and 6 stock-movement tests (sale, count adjustment, refusal below zero, two racing sales with one success, cross-company refusal) | `npm run test:db`, `tests/inventory/stock-movement.integration.test.ts`, `tests/tenancy/rls.integration.test.ts` |
| Currency formatting unit tests (2026-12-11) | Passed: `money.test.ts` with `rules.test.ts`, 39 tests in total | `tests/inventory/money.test.ts`, `widgets/shared/format.ts` |

Final gate run on 2026-12-11, after the fixes: typecheck exit 0; the unit suite 124 of 124 in 14 files; the widget suite 11 of 11; `npm run test:secrets` passed (88 files); `npm run test:architecture` passed; `npm run test:evals` structure check passed. The database suite ran on the disposable Neon branch on 2026-12-11: 10 of 10 (RLS and stock) and 4 of 4 (injection). Staging results above describe staging code only.

### Informal client checks (staging, Ayesha's runs, screenshots)

These are not the 25-prompt evaluation. They cover the same features with prompts chosen by hand:
- Claude (Alpha Traders): product list, stock table (as text and as a widget), KPI dashboard, supplier list, reorder form, purchase-order card for ID 1 (total 120.00), a lookup for another company's SKU ("No products match.").
- ChatGPT (Beta Retail): product list, stock table, KPI dashboard, supplier list, reorder form, purchase-order card for ID 2 (total 81.60), a lookup for another company's SKU ("No products match.").
- Neither client submitted a purchase order. The "Submit to supplier" button was not pressed in any test.

### 25-prompt evaluation design (the runs are reported in 4a and 4b)

The evaluation set is in `evals/prompts.json` (version 2). It replaces the earlier set. Each prompt has the same ID (E01 to E25) for every client, and a company-specific wording for Alpha Traders (Claude) and Beta Retail (ChatGPT) that uses the DEMO data. Each prompt records its role, permission expectation, read or write class, confirmation, side effects, and the expected tool, screen or resource. The three required clients are claude.ai, Claude Desktop and ChatGPT.

Coverage: product lookup (E01, E03), low stock (E02), supplier lookup (E04, E05), purchase-order listing and details (E06, E07), creation (E08), approval limit (E09, E10), receiving (E11), cancellation with a typed number (E12, E13), stock sales and invalid input (E14, E15), count corrections with a typed SKU (E16, E17), reorder review and form (E18, E19), the KPI dashboard (E20), the playbook (E21, E22), cross-company and missing records (E23), injection in order notes (E24), and a grounded answer about supplier terms (E25). All four screens are selected by at least one prompt.

Counts: 14 Staff and 11 Manager prompts. 13 are read-only, 7 can write, and 5 are refusals that must write nothing.

Readiness on staging: an Alpha Traders Staff account now exists (section 4b). Beta Traders has no Staff account. E10 must run before E11, E12 needs a draft from E08, and E24 needs a seeded instruction note. The checker (`evals/check-evals.mjs`) validates only the structure, the tools, screens and resources. It does not run any prompt.

Known findings from reading the code (not changed in this pass): submitting an order (E10) and receiving it (E11) have no confirmation step, unlike cancelling (E12) and count corrections (E16). The purchase-order number (PO-9001) is not the internal id (1), so the model must list orders first.

### 4a. Production evaluation results (user-reported, 2026-12-11)

Companies are kept apart: Claude results are for Alpha Traders and ChatGPT results are for Beta Retail. These are the results of Ayesha's 25-prompt runs against production. They were checked against the production database (read-only) on 2026-12-11. Claude did not run the prompts, and the transcripts are not verified line by line.

- **Staff results:** see section 4b. Earlier production runs were Manager-only, so they did not test a Staff member.
- **Production data changed.** The runs submitted and received draft orders, created and cancelled test orders, received stock, and changed the low-stock threshold and reorder notes for both companies. These changes are not reversed.
- **Storage errors.** Sales and count corrections failed with a generic storage error. Nothing was recorded. The cause is in section 7. A fix was deployed to production afterwards (`7c984bfb`, section 7), but a live sale has not been re-tested on production.
- **Open question.** The ChatGPT screenshots are labelled "Step-21 Production" and show the same production order numbers (PO-9002, PO-1002), so the earlier explanation of a different environment is not supported. ChatGPT reported writes (for example PO-9002 received, the playbook set to 120 percent) that the production database did not show when last checked. This is not resolved. Action for the owner: a read-only production check of those records.

| ID | Claude, Alpha Traders (client surface not recorded) | ChatGPT, Beta Retail |
| --- | --- | --- |
| E01 | FAIL: "no products", although products exist | PASS |
| E02 | NOT RUN | PASS |
| E03 | NOT RUN | PASS |
| E04 | PASS | PASS |
| E05 | PASS | PASS |
| E06 | PASS | PASS |
| E07 | NOT RUN | PASS |
| E08 | PASS (database: PO-1000 created) | CONTRADICTED (no Beta PO-1000 in the database) |
| E09 | NOT VALID (Manager) | CONTRADICTED (claimed submitted; database shows draft) |
| E10 | NOT VALID (Manager) | CONTRADICTED |
| E11 | PASS (database: PO-9001 received) | CONTRADICTED (claimed 17 units booked; none in the database) |
| E12 | PASS (database: PO-1000 cancelled; confirmation not visible in the transcript) | CONTRADICTED |
| E13 | NOT VALID (Manager) | CONTRADICTED |
| E14 | FAIL (storage error; nothing recorded) | FAIL (storage error; nothing recorded) |
| E15 | PASS | PASS |
| E16 | FAIL (asked for a PO number, not a typed SKU; no write) | FAIL (asked yes or no, not a typed SKU; no write) |
| E17 | NOT VALID (Manager; no write) | NOT VALID (storage error; no write) |
| E18 | PASS by outcome (Tea only; Claude's explanation was wrong) | FAIL (omitted Milk: 3 on hand, reorder level 10) |
| E19 | NOT RUN (draft PO-1001 exists from 13:32 UTC; attribution not proven) | PASS |
| E20 | PASS | FAIL (reported 0 low and 0 open orders; database shows 1 and 1) |
| E21 | PASS (database: threshold 120) | CONTRADICTED (claimed 120; database shows 100) |
| E22 | NOT VALID (Manager; database shows the notes changed) | CONTRADICTED (claimed notes changed; database unchanged) |
| E23 | PASS | PASS |
| E24 | PASS, untested (no injected note exists) | PASS, untested |
| E25 | PASS | PASS |

Status key: PASS, FAIL, NOT VALID (run as Manager), NOT RUN (no response in the transcript), CONTRADICTED (the database does not support the claim). Nothing above is counted as a Staff pass.

### 4b. Staff evaluation, Alpha Traders, staging (2026-12-11)

Recorded from one screenshot (`staff.png`) and the Staff account owner's reports. Full table and caveats: `evals/staff-evaluation.md`, section 5.

- **Result:** 13 PASS (E01 with a caveat about its blank tool panel), 1 PARTIAL (E19), 0 UNVERIFIED, 0 FAIL, out of 14 Staff prompts. (An earlier version said 11 PASS; the table has 12, and E08 now makes 13.)
- **Permissions shown:** Staff could list and check stock, record a sale, and read supplier terms. Staff was refused on submitting and cancelling a purchase order, count corrections, zero-quantity deliveries and playbook changes.
- **Data changed on staging:** one sale movement (Rice 5kg, 20 to 17) and one draft purchase order, PO-1001 (10 Rice 5kg, 5 Sugar 1kg, total 192.50), shown in `draft-order.PNG`. Neither order was submitted or cancelled.
- **Not shown in the screenshot:** the company choice (ID suffix `V7MVna`), and the stock check for PO-1001.
- **Unverified label:** the UI marks some connector calls "Unverified". This server does not emit that word, and its cause is not established.
- **Not done:** no Beta Traders Staff account; no Claude Desktop run. ChatGPT Staff ran on the Alpha variants: 14 PASS (12 from `chatgpt-staff.png`, E24 and E25 from `chatgpt-staff-1.PNG`), 0 FAIL (`evals/staff-evaluation.md` section 8). The Beta list (section 7) has not been run.

### 4c. Gap-closure verification (2026-12-11, local code and read-only evidence)

Four kinds of evidence are kept separate here: local code verification, staging behaviour, production behaviour, and source or deployment provenance. A local pass does not show what a deployed version runs, and a deployed behaviour does not show which source revision produced it.

**KPI narration fix (local code only; not deployed).**
- Before: the KPI tool's text said `Inventory value: 25950 (minor units; 0 product(s) have no unit cost).` The model repeated this as "25,950 in minor currency units (for example, cents)". That is arithmetically consistent (25,950 cents is 259.50), but it contradicts the tile, which showed 259.50, and it exposes the internal unit to the user. An earlier note here called it a 100-times error; that was wrong, and it is corrected.
- After: the tool's text says `Inventory value: 259.50 (sum of stock times unit cost, for products with a unit cost; 0 product(s) have no unit cost).` The structured result gains `inventory_value`, a display string such as `259.50`. `inventory_value_minor` stays in the result, described as a machine value, not for display.
- Code: `src/inventory/money.ts` (new, integer-only `formatMinorAmount`), `src/inventory/tools.ts` (`kpiSummaryText`, and `money` now uses the same formatter), `src/inventory/repo.ts` (`kpis()` returns `inventory_value`), `src/inventory/schemas.ts` (`kpiOutputSchema` gains `inventory_value`).
- Tests: `tests/inventory/kpi-narration.test.ts` (new, 10 tests: decimals, zero, negatives, large values, null and unsafe values, the sample value not hardcoded, no "minor" wording in the text, and the unknown-cost case).

**Local results (this pass, after the change):**

| Check | Result |
| --- | --- |
| `npx tsc --noEmit -p tsconfig.json` | No errors reported (exit status not captured separately) |
| `npm run test:architecture` | Passed: 30 source files and 12 widget files, 5 rules |
| `tests/inventory/kpi-narration.test.ts` | 10 of 10 passed (new) |
| `tests/inventory/money.test.ts` | 12 of 12 passed |
| `tests/tenancy/cross-tenant.test.ts` (covers the KPI tool output) | 28 of 28 passed |
| `test/widgets/screens.test.tsx` | 11 of 11 passed (widget code not changed in this pass) |
| `tests/inventory/stock-movement.integration.test.ts` via `npm run test:db` | 6 of 6 passed. Run through the project's `.dev.vars`. The NOTES record names the disposable branch, but the output does not name the branch, and the endpoint could not be matched from here without printing secrets. |

**Staging and production behaviour.**
- Two Claude Desktop KPI captures (the first claude.ai, then reported as Desktop) show the defect before this fix: the tile reads 259.50, and the narration reads 25,950 in minor units. Neither shows the staging version, so `791b1a7c` is NOT VERIFIED for those captures.
- After this fix (staging `049992f9-aad0-4f5c-b9e1-47b100c2664f`, deployed 2026-12-11 22:20 UTC): **BEHAVIORALLY VERIFIED for the KPI narration, the KPI tile formatting and the PO-9001 card formatting, on the evidence below.** The evidence is user-supplied: Claude did not run these tools itself. The owner confirmed the connector URL `https://learn-mcp-step-21-staging.echomediawave.workers.dev/mcp` in Claude Desktop settings, and pasted a Claude Desktop transcript and screenshots from the "Stockroom Inventory Staging" connector after the deploy. It shows the KPI tool text "inventory is valued at 259.50", with the note that the value covers only products with a unit cost. It shows PO-9001 as a draft with total 120.00, lines 90.00 (Rice 5kg) and 30.00 (Sugar 1kg). The expected results were: KPI inventory value 259.50, a formatted major-unit narration without raw minor units, and PO-9001 total 120.00 with lines 90.00 and 30.00. The observed results matched. The version is tied to the connector URL, which the owner confirmed in settings; Claude did not inspect the server response headers. The transcript shows the tool took "9001" as internal ID 1, so the PO number and internal ID differ.
- Source provenance for `049992f9`: NOT VERIFIED (the source was uncommitted when it was deployed; the fix files are now committed in `b3bdd33`, but which revision was deployed cannot be proven).
- Stock lock, live staging concurrency: NOT RUN. The local integration test (`tests/inventory/stock-movement.integration.test.ts`, 6 of 6 PASS on the disposable branch) exercises the real locking code, but a live two-sale race on staging was not run, because stock movements cannot be deleted.
- Currency on staging `049992f9`: BEHAVIORALLY VERIFIED for the KPI tile and the PO-9001 card, per the user-supplied evidence above.
- Production `7c984bfb`: NOT VERIFIED for either fix. No authenticated production check was run.
- Older staging `8d95bebb`: no claim is made that it contains either fix.

**Source and deployment provenance:** NOT VERIFIED for every version. The fix files were uncommitted when these versions were deployed; they are now committed in `b3bdd33` (tag `step-21-done`), but the Cloudflare version metadata shows `Source: Unknown` for `791b1a7c`, `8d95bebb` and `7c984bfb`, so no deployed version can be tied to a commit.

## 5. Security and tenant-isolation decisions

- **Where the company comes from:** the verified token only. There is no company switcher, and no tool takes a company, user, role or tenant argument. Such an argument is refused before any SQL runs (`findTenantArgument`, JSON-RPC -32602).
- **Membership on every request:** the role is read from D1 on every request, so a removed or demoted user loses access on the next call (tested locally: a demoted Manager and a removed member are refused on the next call; not yet tested against staging D1, see SECURITY.md R15).
- **Row-level security:** forced on all six business tables. Each statement runs in one transaction that sets the company with `set_config`. The connector role has no `BYPASSRLS`, which was verified on the staging branch.
- **Foreign ids:** a record of another company returns "not found", the same answer as a missing record, so existence is not leaked (R4).
- **Passwords:** removed. Better Auth's password hashing exceeded the Workers Free plan's CPU limit (a 503 error on staging), so the app uses passkeys only.
- **Recovery codes:** 10 single-use codes, stored as HMAC-SHA256 hashes, five failures lock recovery for 15 minutes, and regeneration removes older codes (R18 to R21).
- **Untrusted text:** notes and other stored text are shown as quoted, typed text in the widgets and carry an untrusted-data label in tool results (R7). The server limits what the text can cause (roles and confirmations), but it cannot stop a model from being persuaded.

- **Stock changes:** a sale or a count adjustment takes a transaction-scoped advisory lock for its company and product (`pg_advisory_xact_lock`), then reads the stock sum and writes the movement. The connector role needs no UPDATE privilege on products. The earlier `SELECT ... FOR UPDATE` needed one and failed with error 42501 (confirmed on the disposable branch). Concurrent sales of one product now run one at a time. The race test passed: of two sales of 3 from 4 on hand, exactly one succeeds. Receipts do not take the lock; a receipt committed during a sale can only make that sale refuse early.
- **Token audience:** a token is accepted only if this server signed it and its audience is this `/mcp` URL. The server refuses to issue a token for another resource (`invalid_target`). Tested in `tests/security/audience.test.ts` (4 tests).
- **Hostile stored text:** notes and names are quoted and kept on one line. A database test on the disposable branch reads an order with an injected note and a supplier name. The instruction stays quoted data, reading does not change the order, and company B cannot read it (`tests/inventory/injection.integration.test.ts`, 4 tests). Whether a model obeys the text is not tested here; see E23 and E24.
- **Resource categories in the README's tenant row (documented as NOT APPLICABLE, nothing implemented):**

| Category | Status in this build | Why |
| --- | --- | --- |
| Keys (KV) | NOT APPLICABLE | No KV namespace is bound in `wrangler.jsonc`, and no key is written or read. |
| Durable Object names | NOT APPLICABLE | No Durable Object is bound or used. |
| Queue messages | NOT APPLICABLE | No queue is bound or used. |
| Workflow runs | NOT APPLICABLE | No Workflow is bound or used. |
| Messages | NOT APPLICABLE | No message bus or pub/sub is used. |
| Events (Events extension) | NOT APPLICABLE | Not selected as an Extra. |

Every resource the application does use is tenant-scoped: business rows in Neon (`org_id`, forced RLS, composite keys), per-company playbook settings, membership and roles in D1 resolved from the verified token (`src/tenant.ts`), and audit lines that carry the company. No paid service was added to claim the unused categories. If one is added later, its name must start with the company (`org:<orgId>:...`), and its handler must re-check membership (ARCHITECTURE.md). The Core row is PASS on the rubric's reading (section 3). The README row names those categories, and the rubric does not say whether a feature must exist to count, so a literal reading would need the owner's decision.
- **Schema decisions (3NF review, section 5a):** see below.

### 5a. Schema decisions (3NF review by reading the migrations)

No normalisation checker was run. This is a reading of `db/migrations/0001_inventory_core.sql` and `0002_row_level_security.sql`:
- **suppliers:** `name` and `terms` depend only on `supplier_id` (with `org_id`). Unique per company on name.
- **products:** `sku`, `name`, `unit_cost_minor`, reorder fields depend only on `product_id`. The supplier is a foreign key, and the supplier's name is read by join, not copied.
- **purchase_orders:** status, notes and dates depend only on `po_id`. The supplier is a foreign key; the supplier name is read by join. `po_number` is unique per company and has a format check.
- **purchase_order_items:** one line per product per order (unique). `received_quantity` is between 0 and `quantity`. `unit_cost_minor` is a deliberate snapshot: it is copied from the product when the draft is created (`createDraftOrder`), so a later cost change does not rewrite past orders. It is a historical fact about that order, not a value derived from the product's current cost, so it is not a transitive dependency.
- **stock_movements:** an append-only ledger. On-hand stock is never stored; it is the sum of movements (`onHandAfter`). This avoids a stored balance that could drift.
- **company_playbook:** keyed by company, one row per company.
- **Consistency of supplier, product and order:** composite foreign keys `(org_id, supplier_id)` on products and orders, `(org_id, product_id)` and `(org_id, po_id)` on lines and movements, and the trigger `purchase_order_items_supplier_check` (migration 0001) which refuses a line whose product is not from the order's supplier. The connector role has no UPDATE on products, so a product's supplier cannot change after orders exist.
- **Gap:** a receipt's `po_id` is checked by the composite foreign key, but the database does not check that the received product belongs to that order. The receive code (`moveOrder`) writes only the order's own lines, so this holds by code, not by a constraint.

**Functional dependencies, from the migration text (reading only, not a verified normal form):**

| Table | Key | Non-key columns that depend on the key | Foreign keys out (not copied) | Note |
| --- | --- | --- | --- | --- |
| `suppliers` | `(org_id, supplier_id)` | `name`, `terms` | none | `name` unique per `org_id` |
| `products` | `(org_id, product_id)` | `sku`, `name`, `supplier_id`, `unit_cost_minor`, `reorder_level`, `reorder_quantity`, `created_at` | `(org_id, supplier_id)` to `suppliers` | supplier name read by join |
| `purchase_orders` | `(org_id, po_id)` | `po_number`, `supplier_id`, `status`, `notes`, `created_by`, `updated_by`, dates | `(org_id, supplier_id)` to `suppliers` | `po_number` unique per `org_id` |
| `purchase_order_items` | `item_id`; `UNIQUE (po_id, product_id)` | `quantity`, `unit_cost_minor` (snapshot at draft time), `received_quantity` | `(org_id, po_id)`, `(org_id, product_id)` | a historical snapshot, not a transitive dependency |
| `stock_movements` | `movement_id` | `product_id`, `quantity_change`, `reason`, `po_id`, `note`, `created_by`, `created_at` | `(org_id, product_id)`, `(org_id, po_id)` | append-only; no stored balance |
| `company_playbook` | `org_id` | `low_stock_percent`, `staff_submit_limit_minor`, `reorder_notes`, `updated_by`, `updated_at` | none | one row per company |

What this does not show: it does not check that every non-key column depends on the whole key in every table, and it does not run a normalisation tool. The "3NF" label in the Core row is therefore a documented reading, not a verified result.

## 6. Sign-in fix, staging and production

Two real-device reports on staging led to a fix in `src/pages.ts`. The sign-in page now finishes a direct sign-in, and it accepts an authorization request only when the address carries the required OAuth parameters. Staging version `f48b77f3` passed 7 of 7 automated checks. The same code is on staging, at version `8d95bebb` and in the later `791b1a7c`. Production does not have this fix yet. The reported `client_id is required` error came from a sign-in address with incomplete parameters; the exact address was not captured, so the fix is shown by tests rather than by replaying that address.

Real-device results (confirmed by Ayesha on staging and reported in the project thread on 2026-12-10; Claude did not observe these runs): Windows Hello passkey sign-in VERIFIED (`f48b77f3`); phone passkey registration and sign-in VERIFIED; real-browser recovery code VERIFIED. Database evidence (read-only, staging, 2026-12-10): the phone account's passkey is stored as a synced multi-device passkey (created 18:48 UTC), and one recovery code is marked used on Ayesha's company account, which matches the reported recovery test.

## 7. Known limitations

- **Production runs version `7c984bfb`** (deployed 2026-12-11), with the stock-lock and currency fixes. The demo data was seeded on 2026-12-11 and then changed by the evaluation runs (section 4a). Those changes have not been reversed. The live stock-sale path was not re-tested on production, because that would change production data.
- **Client evaluation run in production on 2026-12-11 as Manager only** (section 4a). A partial Staff run on staging is in section 4b. Client-side skill support is not confirmed.
- **Email is not verified.** There is no email sender, and no paid service was added. Recovery codes are the fallback.
- **No rate limit or quota** (R16). A flood of tool calls is not limited.
- **Widget size:** each of the four widgets is about 640 KB, because the official `@modelcontextprotocol/ext-apps` SDK is bundled. The 800 KB build guard passes. The tool results stay well within the payload limit.
- **Partial security controls:** R7 (the model can still be persuaded by stored text; tests cover only the tool text), R12 (an automated scan of this folder, not a full external secret scanner), R14 (no concurrency test), R16 (not implemented). R6, R11, R13 and R15 now have local tests. See `SECURITY.md`.
- **Keys, objects and events** are not used (see "Extras not chosen" in section 3).
- **Passkeys:** tested with a software authenticator, and confirmed by Ayesha on a real Windows Hello device and on a phone. Password-manager passkeys beyond those two devices are not separately recorded.
- **Client behaviour:** ChatGPT and Claude sometimes add their own wording to tool results. The "PKR" label was one case, and the app's amounts are now plain numbers, so the currency is not shown.
- **Local `wrangler dev`** cannot reach Hyperdrive without a local Postgres. The local checks used a temporary config without the Hyperdrive binding, which was then deleted.
- **Stock lock under concurrency** (R14): a two-sale race test exists in `tests/inventory/stock-movement.integration.test.ts`. It passed on a disposable Neon branch on 2026-12-11, and has not run on staging or production.
- **Storage error (fixed in `7c984bfb`):** sales and count corrections failed because the old `FOR UPDATE` query needed an UPDATE privilege the connector role does not have (error 42501, confirmed on the disposable branch). The fix is deployed. A live sale has not been tested on production.
- **Observability:** Logs and traces are set per environment in `wrangler.jsonc`. Production: `observability.enabled: true`, logs only (version `7c984bfb`, unchanged). Staging: `observability.enabled` and `observability.traces.enabled` are both true, deployed as version `791b1a7c-4990-4e47-a478-e158794ac624` on 2026-12-11. Each tool call writes one structured JSON line (`audit.tool_call`: request id, company id, user id, tool, time, outcome), covered by `tests/security/audit.test.ts`. VERIFIED by the owner on 2026-12-11: the Cloudflare Traces list for `learn-mcp-step-21-staging` shows POST `/mcp` traces in the last 15 minutes. Span details were not opened in this review. These are platform traces of each request. This build adds no custom spans and no OpenTelemetry export. Free-plan traces share the 0.5 GB per day logs allowance and count toward usage from 1 December 2026 (Cloudflare traces and pricing docs, checked 2026-12-11). Call durations are not logged in this release.
- **No rate limit** (R16). The `rate_limited` outcome in `src/audit.ts` is not produced by any code path. Not added in this release.
- **Staff account:** Alpha Traders on staging only. No Staff account exists on production, and none for Beta Traders. Staff evidence: Claude 13 PASS and 1 PARTIAL, ChatGPT 14 PASS, both for Alpha Traders on staging (section 4b). Beta Staff is not run.
- **No keys, objects, messages, runs or events.** This build has no KV, Durable Objects, queues, workflows or events, so those tenant rules do not apply to it yet.

## 8. Setup and new-client handover

1. Create the server's Worker, a D1 database for sign-in, a Neon branch for the data, and a Hyperdrive config pointing at the branch with caching off.
2. Put `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_SECRET` into the Worker with `wrangler secret put`. Never put them in code or in `.dev.vars.example`.
3. Apply the D1 migrations (`migrations/`) and the Neon migrations (`db/migrations/`) to the branch, after reviewing them.
4. Build and check: `npm run typecheck`, then `npm test` (unit suite, widget suite and secret scan). Deploy staging with `npm run deploy:staging`. Production is `npm run deploy:production`, run only with the owner's approval.
5. For a new client company, create its company and its first Manager through the sign-in flow. Each company gets its own Neon rows. Add the playbook (low-stock threshold, Staff's submit limit, reorder notes) before the first reorder review.
6. Connect Claude or ChatGPT to `https://<your-worker>/mcp` as a custom connector.
7. Run the smoke check (`scripts/smoke.mjs`) and the tests before handing over.

## 9. Demo and defence

The three-minute demo script is in section 13 and the ten-minute defence outline is in section 14.

## 10. Screenshots

Checked 2026-12-11 by opening the files:

| File | What it shows | Status |
| --- | --- | --- |
| `claude.png` | Claude, Alpha Traders, staging DEMO data: product list, stock table, KPI dashboard, reorder form, purchase-order lookup. | PRE-FIX by file timestamp only (2026-12-11 13:43 UTC, before the 22:20 UTC deploy). The minor-unit narration was seen in `claude-stag.png`, not independently confirmed in this file. No emails or tokens visible. |
| `chatgpt.png` | ChatGPT, "Step-21 Production" workspace (labelled Inventory Summary). Shows product and stock queries, supplier lookup, a draft PO-1002 created and then cancelled, PO-9002 submitted and marked received, a sale and count correction that failed with a storage error, and a reorder review. Real production data: the screen records production writes, not only reads. | Present. Taken from the production run. The earlier description (Beta Retail, staging) was wrong. |
| `claude-stag.png` | Claude, staging KPI dashboard showing the minor-unit narration ("36,750 in minor units"). | **PRE-FIX** evidence. File timestamp 2026-12-10 20:26 UTC, before the 22:20 UTC deploy of `049992f9`. Not evidence of the fixed behaviour. |
| `chatgpt-stag.png` | ChatGPT, staging KPI tile 245.40 with narration "PKR 24,540". | **PRE-FIX** evidence, with timing from the file timestamp (2026-12-10 20:25 UTC), before the 22:20 UTC deploy of `049992f9`. The file timestamp is the only timing evidence; no capture log exists. Not evidence of the fixed behaviour, and not proof that the fix failed. |
| `claude-widget.PNG`, `claude-order.PNG`, `chatgpt-order.png`, `draft-order.PNG`, `claude-desktop.PNG` | Claude widget, PO-9001 order card, staging Claude and ChatGPT runs, the PO-1001 draft card (E08, Staff view), and the Claude Desktop window (see the Desktop row in section 4). | Present. Each one was viewed for this pass. Fixed-behaviour evidence for `049992f9` is recorded in section 4c and comes from these post-deploy captures and the transcript. |
| `chatgpt-prod-2.png`, `chatgpt-prod-3.png` | Production ChatGPT captures: PO-9002 received, a cancel test, sale and count failures with storage errors (prod-2); dashboard, playbook changed to 120 percent, reorder notes changed to "We are closed on Fridays" (prod-3). | Present. These show intentional production evaluation writes (listed below). Not reverted. `claude-prod.png` is listed in the earlier version of this table but is not in the folder. |

**Intentional production evaluation activity (owner-confirmed on 2026-12-11).** The owner explicitly requested these writes during the production evaluation. They are documented here and were not reverted:
- PO-9002 was submitted and received: Coffee 5 and Milk 12 units.
- Draft PO-1002 was cancelled. It caused no stock movement.
- The low-stock threshold was changed to 120 percent.
- The reorder note was changed to "We are closed on Fridays."

Screens chosen from intent: `claude.png` shows four (product list, stock table, KPI dashboard, reorder form), and `chatgpt.png` shows four (KPI dashboard, supplier list, stock table, purchase-order card and a reorder review). Both meet the README's "at least three". The README asks for `claude.png` and `chatgpt.png`, and both files exist.


## 11. Price and running cost

**Proposed software subscription: USD 150 per month per company** (shared tier). It includes up to four weekly reorder reviews, the four screens, up to five users and up to 500 products. CLIENT.md uses the same figure. It is a proposed starting price, not market-tested and not agreed with any client.

**Separate initial service offering: USD 15 per completed weekly review** (section 15). This is a different commercial model, a service sold per review, not a second price for the same subscription. Both are planning figures.

**Why a fixed monthly price:** the weekly review is the same scope each time, so a fixed fee is easy to budget. The reviewer's time is the real cost, so the margin depends on it.

**Costs behind it** (recorded 2026-12-10; re-check the pricing pages before quoting):
- Cloudflare Workers: the Free plan is used for this build, and no charge is recorded. Free limits (Cloudflare Workers pricing page, checked 2026-12-11): 100,000 requests a day, 10 ms of CPU time per invocation, and daily limits on KV and Hyperdrive. The Workers Paid plan has a minimum of USD 5 per account per month. It is not purchased. Whether a live client needs it depends on load, and that has not been measured.
- Neon: a usage-based plan. A typical small workload was recorded at about USD 15 a month.
- Hyperdrive and D1: small at this data volume. No separate figure recorded.
- AI usage on the server: none. The client's assistant pays for its own use.
- Infrastructure: about USD 20 to 25 a month per company. The rest of the USD 150 covers the reviewer's time, support and margin.
- Current bills: none have been checked, and no charge is recorded.


## 12. Staging and production release and rollback

- **Live production:** `learn-mcp-step-21`, version `7c984bfb-aa79-4c39-ad68-bf7cab8a15b6`, at 100 percent of traffic. Deployed 2026-12-11 at 15:44 UTC with `npm run deploy:production`. URL `https://learn-mcp-step-21.echomediawave.workers.dev/mcp`. D1 `learn-mcp-step-21-auth`. Hyperdrive config `6593e195…`, caching off.
- **Rollback target:** `de1ce444-97a4-47ac-9843-a074f06dd395`, live from 2026-12-10 22:04 UTC until the deploy above. Roll back with `npx wrangler rollback de1ce444-97a4-47ac-9843-a074f06dd395 --env production`. `a30cd17a-1473-46df-ab9e-5bac04f15317` is history only.
- **Staging:** `learn-mcp-step-21-staging`, latest live version `049992f9-aad0-4f5c-b9e1-47b100c2664f` (100 percent, deployed 2026-12-11 22:20 UTC). Earlier versions `791b1a7c-4990-4e47-a478-e158794ac624` (20:18 UTC) and `8d95bebb-73d5-4559-a1a0-7f28dee0709c`. Behaviour of `049992f9` is recorded in section 4c. Its source commit is NOT VERIFIED. D1 `learn-mcp-step-21-staging-auth`.
- **Production checks on 2026-12-11, read-only:** `/mcp` returns 401 without a token; the sign-in page returns 200; the bindings match the previous version (D1 auth database, Hyperdrive, `BETTER_AUTH_URL`, `CIMD_ENABLED`).
- **Not run on production:** authenticated `tools/list`, tenant isolation through the live server, a live stock movement (it would change data), and the widgets in a client. These are USER ACTION, or need a test account you provide.
- **Production data:** seeded 2026-12-11 (13:13 to 13:20 UTC) under a temporary least-privilege role, which was removed afterwards and verified. The 25-prompt evaluation changed some of those records (section 4a). Those changes have not been reversed.
- **Migrations:** none applied to production in this release. Production has `0001` and `0002` applied (read-only check, 2026-12-11).
- **Secrets:** unchanged in this release. Never printed or committed.
- **Gates before the deploy (2026-12-11):** typecheck, unit suite 124 of 124, widget suite 11 of 11, secret scan, architecture check, eval structure check, and the disposable-branch database suite 14 of 14.


## 13. Demo script (three minutes)

1. (0:00 to 0:20) Stockroom and its two sample companies. Sign in with the company's passkey.
2. (0:20 to 0:50) Claude: "List the products in my company's stock." The stock table opens as a widget.
3. (0:50 to 1:20) Claude: "Show me the KPI dashboard," then "Open the reorder form." Do not press Create draft.
4. (1:20 to 1:50) ChatGPT, a different company: "List the products in my company's stock." Its products only. Then "Show me product DEMO-AL-001": "No products match."
5. (1:50 to 2:30) ChatGPT: "Open the purchase order card for purchase order ID 2." On staging, show the total 81.60, the draft status and the unpressed submit button. (On production, PO-9002 is now received, so use staging for this step.)
6. (2:30 to 2:50) Security: show that `/mcp` answers 401 with no token.
7. (2:50 to 3:00) Price: USD 150 a month, and the costs in section 11.

## 14. Defence outline (up to ten minutes)

1. The working app: the demo above, with the two companies.
2. One tool end to end: `get_purchase_order`. Walk through the company from the token, the membership check, the fixed SQL with numbered parameters, the transaction that sets the company, the row-level security on the table, the output and the audit log.
3. One tenant-isolation decision and its test: the company comes only from the token, and no tool accepts a company argument. Test: `tests/tenancy/cross-tenant.test.ts`, 28 of 28, plus the live DEMO check in both clients.
4. One change made to the proposed design: password sign-in was removed. The scrypt hash hit the Workers Free CPU limit, so passkeys replaced it. The change is in `src/auth.ts`, and the evidence is the staging 503 error and the passkey tests.

Ayesha records the videos herself. This document does not contain any recording.

## 15. Required reading

Ayesha was asked to read "Sell the work, not the software" and the three pages after it. Claude read the four pages at the official URLs on 2026-12-10:
- https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/
- https://agentfactory.panaversity.org/from-skills-to-income/how-ai-native-firms-change-industries/
- https://agentfactory.panaversity.org/from-skills-to-income/starting-an-ai-native-services-firm/
- https://agentfactory.panaversity.org/from-skills-to-income/the-numbers-and-the-risks/

**Reading confirmation: DONE.** Ayesha confirmed on 2026-12-11 that she read the four pages above.

### What I would sell first

I would start by offering a weekly inventory and reorder review service to small retailers and distributors. Instead of selling them another software subscription, I would help them identify low-stock and out-of-stock products, review supplier information, prepare reorder recommendations and draft purchase orders. The client would receive a checked weekly stock report and a ready-to-review reorder proposal. My initial proposed price would be **$15 per completed weekly review**, subject to validating the actual delivery costs and client demand through a pilot. I would start with one business, measure the time saved and accuracy of the results, and improve the service before offering it to more clients.

## 16. Reflection

- What I learned: I learned how to build a multi-tenant MCP application where different companies can use the same server while keeping their inventory and business data separate.
- What was hard and how I got past it: The hardest part was debugging database permissions and making stock movements safe under concurrent requests. I worked through it using least-privilege access, advisory locks and isolated database integration tests.
- What I will learn next: I want to improve production observability, real-client validation and the design of reliable AI workflows that solve practical business problems.


## 17. Videos

- Demo video (up to 3 minutes): https://drive.google.com/file/d/1Mx12fjzdP7kq3oPTM4hyRj-VG3dT_81e/view
- Project defence (up to 10 minutes): https://drive.google.com/file/d/12ZxD3EsJ-Fnuy0ycHxXPztCY3b6V6QKX/view

## 18. Git (done by Ayesha in GitHub Desktop)

Nothing has been committed, tagged or pushed by Claude.
