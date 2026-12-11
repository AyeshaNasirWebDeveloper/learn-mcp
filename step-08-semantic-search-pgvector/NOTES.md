Deployed MCP URL: https://learn-mcp-step-08.mcp-bootcamp.workers.dev/mcp

# Step 08 — Search by meaning with pgvector (answers that cite or abstain)

> Status: implementation, tests, deployment and client checks are complete.
> Still pending: the project defence video link (section 9).

## 1. What I built

The Step 07 multi-tenant sales server, now able to answer questions from each
company's own policy documents and catalog by **meaning**:

- **`search_sales_policy`** (read-only): embeds the question with bge-m3, finds
  the 3 nearest policy passages of the signed-in company with pgvector cosine
  distance (`<=>`), returns each with document, line and similarity, or
  `abstained: true` below the threshold (0.50) with a message telling the model
  not to invent a rule.
- **`find_products`** (read-only): products whose description is closest in
  meaning ("something to wash greasy pans" → Dishwash Liquid), threshold 0.55.
- **`add_policy_document`** (admin only): splits a document into one passage
  per rule, embeds it through the Worker's `AI` binding and replaces the
  previous version of that document in one transaction. Limits: 8,000
  characters, 40 rules, 600 characters per rule.
- **Migration 0008**: pgvector; `policy_documents` and `policy_passages`
  (`org_id` in every key, `embedding vector(1024)`); product `description`
  (one sentence per sample product, written in the migration) and
  `description_embedding`; forced RLS with `USING` and `WITH CHECK`;
  `stockroom_app` gets exactly SELECT, INSERT, DELETE on the new tables.
  **Migration 0009**: an HNSW index (`vector_cosine_ops`), see section 6.
- **Sample policies** for both companies (discounts, returns, credit terms;
  Alpha's maximum discount 15%, Beta's 10%) in `data/policies/`.
- **`npm run embed`**: loads each company's policies and product embeddings
  into that company's own database, idempotently.
- **`evals/retrieval.json`** (12 questions) and **`npm run eval:retrieval`**,
  run in CI with a deterministic test embedder.

### Reused from Step 07 (copied, renamed, not rebuilt)

Better Auth + OAuth + company picker, the tenant context (`identity.ts`,
`tenant.ts`), the refusal of company/user ids in arguments, the tenant router
for shared and dedicated databases, `forTenant()` transactions with
`app.tenant_id`, Hyperdrive access, the migration runner for every tenant
database, the seed and tenant-setup scripts, all company, order and sales
tools, and all 163 Step 07 tests (still passing).

## 2. Infrastructure (Step 08 only; earlier steps untouched)

| Resource | Name / id | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-08` | current version `e7805bd8-effb-4dfa-ab08-dd16fa60cdf7` |
| D1 (auth + tenant registry) | `learn-mcp-step-08-auth` (`915ded26-…`, EEUR) | migrations 0001, 0002 applied remotely |
| KV | `learn-mcp-step-08-settings` (`a47e72c0…`) | settings cache |
| Neon branch | `step-08` (`br-aged-band-bervnmpj`), parent `step-07` | created by me in the Neon console |
| Neon databases | `neondb` (shared), `stockroom_enterprise` (dedicated) | both at migrations 0001–0009, pgvector 0.8.7 |
| Hyperdrive | `learn-mcp-step-08-shared` (`90113c17…`) → neondb; `learn-mcp-step-08-enterprise` (`2f27d735…`) → stockroom_enterprise | as `stockroom_app`, caching disabled |
| Workers AI | `AI` binding, model `@cf/baai/bge-m3` (1,024 dimensions) | no token in the Worker |
| Secrets | `BETTER_AUTH_SECRET` (new random value, piped in, never displayed); `stockroom_app` password rotated for step-08 only | `wrangler secret list` confirms the secret exists |
| Local-only token | `WORKERS_AI_API_TOKEN` in git-ignored `.env.embed` (Workers AI Read + Edit only) | used only by the embed/eval scripts |

**Why a new auth D1 and not Step 07's:** Step 07's signing keys are encrypted
with its production secret, which nobody knows, and the Step 08 Worker should
not write into a database that a graded step uses. Consequence: Alpha and Beta
signed up again on Step 08 (new company ids). Details in `TENANCY.md`.

Test companies on Step 08: **Alpha Traders Admin company** (shared tier,
`neondb`, used in Claude) and **Beta Retail Admin company** (dedicated tier,
`stockroom_enterprise`, used in ChatGPT), each seeded with the sample sales
data by `npm run tenant:setup` and embedded by `npm run embed`
(Alpha: 3 documents, 16 passages, 21 products; Beta: 3 documents, 15 passages,
21 products; running it twice changed nothing).

## 3. How to run

```powershell
npm install
npm run typecheck
npm test                                   # unit + cross-tenant (test embedder, no network)
npm run eval:retrieval                     # question set, test embedder (what CI runs)
npm run test:db                            # real step-08 databases, rolled back
npm run db:migrate:all                     # migrations on every tenant database
npm run embed -- --org alpha-traders=<orgId> --org beta-retail=<orgId>
npm run eval:retrieval:real -- --sweep     # bge-m3, in memory, threshold sweep
npm run eval:retrieval:real -- --source db --org alpha-traders=<orgId> --org beta-retail=<orgId>
npm run eval:hybrid                        # words vs meaning on product names
npm run db:explain -- --org <orgId> [--prefer-index]
npm run deploy
```

Local files (git-ignored): `.dev.vars` (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`,
`DATABASE_URL` owner/direct for step-08, `NEON_DEV_BRANCH_ID`,
`APP_DATABASE_URL` written by `npm run db:app-password`) and `.env.embed`
(`WORKERS_AI_API_TOKEN`, `WORKERS_AI_ACCOUNT_ID`). See `.dev.vars.example`.

## 4. Retrieval results (actual output, 2026-12-02)

| Run | Found in top 3 | Correct abstentions | Threshold |
| --- | --- | --- | --- |
| Test embedder (CI) `npm run eval:retrieval` | 10/10 = 1.00 | 2/2 = 1.00 | 0.20 |
| bge-m3 in memory `npm run eval:retrieval:real` | 10/10 = 1.00 | 2/2 = 1.00 | 0.50 |
| bge-m3 through the real SQL as `stockroom_app` on each company's database | 10/10 = 1.00 | 2/2 = 1.00 | 0.50 |

Threshold chosen from the sweep: every threshold from 0.40 to 0.55 gives
10/10 and 2/2; off-topic questions scored at most 0.384, the weakest correct
answer 0.587. Acceptance in CI: found-in-top-3 ≥ 0.9 and abstentions ≥ 1.0.
CI workflow: `.github/workflows/step-08-retrieval.yml` runs `npm run
eval:retrieval`, `npm run typecheck` and `npm test` on every push that touches
this step, with no secrets (test embedder, `remoteBindings: false`). It has not
run on GitHub yet: it will run on the first push.
Hybrid search: measured on three product-name questions, no benefit (rank 1
by meaning, by words and hybrid), so **not added**. Full tables in
`RETRIEVAL.md`.

## 5. Tests (actual results)

| Command | Result |
| --- | --- |
| `npm run typecheck` | 0 errors |
| `npm test` | 11 files, **189 passed** (163 from Step 07 + 26 new) |
| `npm run test:db` | 5 files, **44 passed** in a single full run after migration 0009. (An earlier run had 43/44: one Neon connection "Authentication timed out", a network error; that file passed on re-run, 7/7.) |
| `npm run db:app-password -- --branch br-aged-band-bervnmpj --rotate` | preflight P1–P9 passed, smoke tests 55 passed, 0 failed |
| `npm run eval:retrieval` / `:real` | see section 4 |

Changes to carried-over tests, all for the new branch and its data, no
assertion weakened: table counts 11 → 13 and migration count 7 → 9; the
settings test now tolerates a settings row Step 07 already saved for that
company; DB test time limits raised (≈240 ms per round trip and 2–4 s per new
connection from my PC to Neon) and files run one at a time.

## 6. Tenant isolation, citations, indexes, cost

- **Isolation**: passages and embeddings are in the same Neon tables under the
  same forced RLS as every other company table; every query names the token's
  company as `$1` inside a transaction with `app.tenant_id` set; no tool takes
  a company id. Proven by `tests/retrieval/` (unit and real database) — see
  `TENANCY.md` "Step 08 additions".
- **Citations and abstention**: every passage comes back with document and
  line; below 0.50 the tool returns `abstained: true` and no passages.
- **HNSW / EXPLAIN**: at 16 passages per company Postgres uses a sequential
  scan and sort (0.27 ms) even with the HNSW index; forcing the index
  (0.22 ms) shows it orders by distance first and filters by company after.
  Worth it at roughly tens of thousands of passages per company.
- **Cost**: about 32 Workers AI neurons (≈ $0.00036, inside the free 10,000
  neurons a day) and about 4.3 MB of storage (plus a similar-size index) per
  1,000 passages. Assumptions in `RETRIEVAL.md` §7.

## 7. Live checks

- `POST /mcp` without a token → **401** with `WWW-Authenticate` pointing to
  `/.well-known/oauth-protected-resource/mcp` (curl).
- Protected-resource metadata → `resource` = this step's `/mcp`; auth-server
  metadata and `/sign-in` → 200.
- A fabricated token with an `org_id` argument → **401**.
- Step 07's `/mcp` still answers 401 with its own metadata, unchanged.
- **Claude (Alpha, shared tier)** — `claude.png` (checked 2026-12-02):
  - "Can I give a brand-new customer 12% off their first order?" →
    `search_sales_policy` returned (discounts, line 4) at 0.734 first; Claude
    answered no, at most 5%, citing (discounts, line 4).
  - "What is the biggest discount anyone can approve on an order?" → 15%,
    citing (discounts, line 3) at 0.756, plus lines 1 and 2 for the approval levels.
  - "Where can employees park their cars at the warehouse?" →
    `abstained: true`; Claude said the policies don't cover it and to ask a manager.
  - "Find me something for keeping things cold, like milk." → `find_products`
    (threshold 0.55): Plain Yogurt 0.675, Butter 0.653, Fresh Milk 0.646,
    Cheddar 0.593, and Laundry Powder 0.575 (a weak, wrong match just above the
    threshold; Claude left it out of its answer). Claude correctly said the
    catalog has nothing that *does* cooling, only chilled products.
  - `add_policy_document` (admin) created `delivery` with 2 passages
    (`replaced_previous_version: false`); "Do we deliver for free on big
    orders?" then cited (delivery, line 1) at 0.682.
- **ChatGPT (Beta, dedicated tier)** — `chatgpt.png`:
  - "What is the biggest discount anyone can approve on a sale?" → **10%**,
    citing (discounts, lines 1, 2, 3): Beta's own rule, while Claude/Alpha got 15%.
  - "Can I bring my dog to work on Fridays?" → no policy found, ask a manager (abstention).
  - "Do we deliver for free on big orders?" → Beta's policies don't cover it:
    Alpha's new delivery policy did **not** appear for Beta.
  - "Do we have anything for washing greasy pans?" → ChatGPT called the
    **policy** search instead of `find_products`, so it said no policy covers
    it. That is a tool-choice miss by the model, not a data leak. Fix: both
    tool descriptions now say which questions belong to which tool (deployed as
    version `e7805bd8-effb-4dfa-ab08-dd16fa60cdf7`). Retested after the redeploy
    (2026-12-02): ChatGPT still answered from the policy search ("no
    company policy"), so ChatGPT did not choose `find_products` on its own.
    Asked "Using the product catalog, find products for washing greasy pans",
    ChatGPT called `find_products` and returned **Dishwash Liquid 500ml
    (product id 48, PKR 280.00)** as the best match, from Beta's own catalog
    (Beta's dedicated database ids; Alpha's products in Claude had ids 67–79).
    It also listed Laundry Powder, Floor Cleaner and Toothpaste as weaker
    matches above the 0.55 threshold, and said they were not suitable.

## 8. Known limitations

- The question set is small (12); 1.00 means no regression on these questions.
- The test embedder is a word-hashing stand-in, not a language model.
- The product threshold (0.55) is based on 8 queries only; weak wrong matches still pass it (Laundry Powder 0.575 in Claude; Toothpaste in ChatGPT). The models filtered them out in their answers, but a product question set and a higher threshold would be the next improvement.
- A member being refused by `add_policy_document` is proven by tests, not
  tried live (it would need a third account).
- No elicitation confirmation before replacing a document yet (Step 16).
- Hybrid search not implemented (no measured benefit on this catalog).
- ChatGPT chose the policy search instead of `find_products` for "Do we have
  anything for washing greasy pans?", even after the tool descriptions were
  clarified (ChatGPT may also cache tool descriptions until the connector is
  refreshed). It used `find_products` correctly when the question said
  "using the product catalog". Claude chose the right tool unprompted.

## 9. Project defence

Video link: https://drive.google.com/file/d/1DP3gxi8T3dHuPX-taSljmQ0KwadiKkNh/view?usp=sharing — see `DEFENCE.md` for the five-minute plan.

## 10. Reflection

- What I learned: I learned how embeddings and pgvector help an MCP server find information by meaning, and how citations and abstention make AI answers more reliable.
- What was hard and how I got past it: The hardest part was getting accurate retrieval while keeping each company's data isolated. I worked through it by testing shared and dedicated databases, measuring retrieval with real embeddings, and improving the tests and similarity thresholds.
- What I will learn next on my own: I want to learn how to improve semantic search further through better evaluation datasets, hybrid search, and more reliable tool selection in Claude and ChatGPT.
