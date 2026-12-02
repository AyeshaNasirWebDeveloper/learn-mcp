# RETRIEVAL.md — search by meaning (Step 08)

How Stockroom's sales server answers policy and product questions by meaning,
cites its source, abstains when nothing fits, and how that is measured.
All numbers below were measured on 2026-12-02 on the Neon branch `step-08`.

## 1. The pipeline

```
admin document ──split: one passage per rule──► passages (document, line, text)
                                                    │ embed (bge-m3, 1,024 numbers)
                                                    ▼
                 Neon: policy_passages (org_id, document_id, line, content, embedding vector(1024))
                                                    ▲ forced RLS, org_id in every key
question ──embed (same model)──► vector ──ORDER BY embedding <=> question LIMIT 3──┘
                                     similarity = 1 - cosine distance
                                     below the threshold → abstained: true
```

| Piece | Where |
| --- | --- |
| Splitting, test embedder, thresholds, search SQL (shared by Worker, scripts, eval) | `src/retrieval-core.ts` |
| `embed()` for the Worker (Workers AI `AI` binding, batches of 50, 1,024-number check) | `src/embed.ts` |
| Tools `search_sales_policy`, `find_products`, `add_policy_document` | `src/retrieval.ts` |
| Migration: pgvector, tables, product columns, RLS, grants | `db/migrations/0008_policy_search.sql` |
| HNSW index | `db/migrations/0009_policy_passages_hnsw.sql` |
| Sample policies (Alpha 15% max discount, Beta 10%) | `data/policies/` |
| Loader (`npm run embed`) | `scripts/embed.mjs` |
| Question set and eval | `evals/retrieval.json`, `scripts/eval-retrieval.mjs` |

**Why the question and the passages must use the same model.** A model places
texts in its own space of 1,024 directions; another model's space has
different directions, so a cosine between vectors from two models is
meaningless. Every passage therefore records `embedding_model`, and the search
only compares a question with passages made by the same embedder (so CI's
test vectors and production's bge-m3 vectors can never be mixed).

## 2. Model

`@cf/baai/bge-m3` on Workers AI, 1,024 dimensions (checked on every vector:
`assertVectors`), batches of 50 texts per call (the model's sync API allows up
to 100). The Worker uses the `AI` binding (no token); the local scripts use the
REST API with `WORKERS_AI_API_TOKEN` from the git-ignored `.env.embed` (a name
Wrangler does not read). Each passage is embedded as `"<title>: <rule>"` so a
short rule keeps its context.

## 3. Threshold: measured, not guessed

`npm run eval:retrieval:real -- --sweep` (bge-m3, 12 questions):

| Threshold | Found in top 3 | Correct abstentions |
| --- | --- | --- |
| 0.35 | 10/10 | 0/2 |
| **0.40 – 0.55** | **10/10** | **2/2** |
| 0.60 | 8/10 | 2/2 |
| 0.65 | 5/10 | 2/2 |

Off-topic questions reached at most **0.384**; the weakest correct answer had
**0.587**. Chosen policy threshold: **0.50** (inside the safe band, near its
middle, a little closer to the off-topic side because a wrong confident answer
costs more than an abstention). The test embedder has its own scale: **0.20**
(off-topic best 0.082, weakest correct 0.408).

Product search (`find_products`), measured on Alpha's catalog with bge-m3:
relevant queries' best match 0.584–0.751 ("a spicy snack" → Masala Chips
0.751, "something to keep the kitchen floor clean" → Floor Cleaner 0.703);
off-topic queries ("a laptop charger", "office printer paper", "a spare tyre")
reached up to 0.511. Product threshold: **0.55** (it was 0.45 before this
measurement, which would have returned unrelated products). Only 8 queries,
so this is a starting point, not a tuned value.

## 4. Retrieval evaluation (book lesson 19.16)

`evals/retrieval.json`: 12 questions in the user's words, 6 per company, 5
answerable (expected document and line) + 1 off-topic (`abstain`). Acceptance:
found-in-top-3 ≥ 0.9 and correct abstentions ≥ 1.0; below either, the script
exits 1.

| Run | Command | Found in top 3 | Correct abstentions | Threshold |
| --- | --- | --- | --- | --- |
| Test embedder, in memory (CI) | `npm run eval:retrieval` | 10/10 = 1.00 | 2/2 = 1.00 | 0.20 |
| bge-m3, in memory | `npm run eval:retrieval:real` | 10/10 = 1.00 | 2/2 = 1.00 | 0.50 |
| bge-m3, **real path** (tool SQL, `stockroom_app`, `app.tenant_id` set, each company's own database) | `npm run eval:retrieval:real -- --source db --org alpha-traders=<id> --org beta-retail=<id>` | 10/10 = 1.00 | 2/2 = 1.00 | 0.50 |

The in-memory and database runs gave identical similarities (pgvector's
`1 - (a <=> b)` equals the script's cosine), so CI's in-memory check measures
the same ranking the server runs.

Honest limits: 12 questions is a small set; 1.00 means "no regression on these
12", not "always right". The test embedder hashes words (with light stemming
and a short synonym table); it tests the pipeline and catches regressions in
splitting, ranking, threshold and citations, not language understanding.

CI: `.github/workflows/step-08-retrieval.yml` runs `npm run eval:retrieval`,
`npm run typecheck` and `npm test` on every push touching this step, with no
secrets and no network to Cloudflare or Neon.

## 5. Search by words beside search by meaning (hybrid)

`npm run eval:hybrid`: three questions naming a product by exact name and
size, on the demo catalog; rank of the expected product:

| Question | Meaning | Words (Postgres full-text) | Hybrid (rank fusion) |
| --- | --- | --- | --- |
| "Do we sell Black Tea 500g?" | 1 | 1 | 1 |
| "Price of Mineral Water 1.5L" | 1 | 1 | 1 |
| "Trash Bags 30pc in stock?" | 1 | 1 | 1 |

**Decision: hybrid search not added.** It brought no measurable benefit on
this catalog (21 products with distinctive names). It would matter with real
SKU codes (for example `BT-500-PK`) or thousands of similar names, where
embeddings blur codes; then the measurement should be repeated.

## 6. Indexes and EXPLAIN

`npm run db:explain -- --org <orgId>` runs `EXPLAIN (ANALYZE, BUFFERS)` of the
real search SQL as `stockroom_app` with the company set (company ids redacted).

| | Plan for the passages | Time |
| --- | --- | --- |
| Before 0009 (Alpha, 16 passages) | Bitmap Index Scan on `policy_passages_pkey` (org_id) → top-N heapsort on distance | 0.282 ms |
| After 0009, normal plan (Alpha 16, Beta 15) | **Seq Scan** on `policy_passages` + filter org_id → top-N heapsort | 0.268 ms / 0.292 ms |
| After 0009, `--prefer-index` (seq scans, bitmap scans and sorts discouraged, teaching only) | **Index Scan using `policy_passages_embedding_hnsw`**, `Order By: embedding <=> …`, then `Filter: org_id = …` | 0.216 ms |

Findings:
- At this size the HNSW index is **not used**, correctly: reading 16 rows and
  sorting them is cheaper than walking the graph. Exact search also gives exact
  answers.
- The forced plan shows the trade-off: the index returns the nearest vectors
  of **all** companies first and filters by company afterwards. With many
  companies in the shared database, the 40 candidates HNSW returns by default
  (`hnsw.ef_search`) could all belong to other companies, leaving fewer than 3
  results. pgvector 0.8 (installed: 0.8.7) has iterative index scans
  (`hnsw.iterative_scan`) for this; partial indexes or partitioning per large
  tenant are the other options in the Neon docs. Row-level security still
  applies either way: the index never hands another company's row to
  `stockroom_app`.
- When it becomes worthwhile: roughly tens of thousands of passages per
  company, when the sequential scan and sort take milliseconds. Costs: extra
  storage (graph about the size of the vectors again), slower inserts, and
  approximate results. Kept because it is additive and documented; at this
  size it is never chosen.

## 7. Storage and Workers AI cost per 1,000 passages

Sources: Workers AI pricing page and bge-m3 model page (read 2026-12-02);
pgvector's README for the vector size.

- **Price**: bge-m3 is listed at **$0.012 per million input tokens = 1,075
  neurons per million tokens** (the model page shows $0.0118); neurons beyond
  the free allowance cost **$0.011 per 1,000**; the free allowance is
  **10,000 neurons per day**.
- **Assumption**: one passage = one short rule plus its title, about 30 tokens
  (our rules are 10–25 words; tokens ≈ 1.3 × words + title).
- **Embedding 1,000 passages**: 30,000 tokens → about **32 neurons** →
  **$0.00036**, i.e. free within the daily allowance (about 300,000 passages a
  day fit in it). Re-embedding everything after a model change costs the same.
- **Questions**: about 15 tokens each → the free allowance covers roughly
  600,000 questions a day.
- **Storage**: a `vector(1024)` value takes 4 × 1024 + 8 = **4,104 bytes**
  (float32 per dimension plus a header; pgvector README). 1,000 passages ≈
  4.1 MB of vectors + about 0.2 MB of text and row overhead ≈ **4.3 MB**, plus
  an HNSW index of the same order (≈ 4–8 MB). Rows over 2 kB are stored
  out of line (TOAST) and float data barely compresses. On Neon's free plan
  (0.5 GB per project) that is roughly 50,000–100,000 passages including the
  index, before other data.

## 8. What the tools return

`search_sales_policy` → `{ abstained, threshold, best_similarity, passages:
[{ document_id, document_title, line, text, similarity }], message }`. The text
content lists `(document, line)` for each passage and tells the model to answer
only from them and cite them; on abstention it tells the model to say the
policies don't cover the question and not to guess.

`find_products` → `{ abstained, threshold, products: [{ product_id, name,
unit_price, description, similarity }], message }`.

`add_policy_document` (admin) → `{ document_id, title, passages,
replaced_previous_version }`. Limits: 8,000 characters, 40 rules, 600
characters per rule, id `^[a-z0-9][a-z0-9-]{0,39}$`; errors say which limit and
what to do.
