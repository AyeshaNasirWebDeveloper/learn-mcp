# Step 08 defence: five-minute plan (Ayesha)

Step 08 is a milestone step (milestones are 4, 8, 10, 15, 18 and 21), so the
checklist asks for a recorded defence of up to five minutes, with its link in
NOTES.md. Say everything in your own
words; this page is a checklist, not a script to read aloud.

## 0:00–1:00 It works (live)

- Claude, connected to `…/learn-mcp-step-08…/mcp` as **Alpha Traders Admin**:
  ask *"Can I give a brand-new customer 12% off their first order?"*. Point at
  the citation **(discounts, line 4)** and that the answer is "no, 5% max".
- Ask *"Where can employees park their cars?"* → the tool returns
  `abstained: true` and Claude says the policies don't cover it.
- ChatGPT as **Beta Retail Admin**: *"What is the biggest discount anyone can
  approve on a sale?"* → **10%** (Beta's rule 3), while Alpha gets **15%**.

## 1:00–2:30 One tool end to end: `search_sales_policy`

Walk the path in the code:
1. `src/identity.ts` verifies the token; `src/tenant.ts` reads membership,
   role and tier from D1 → one `TenantContext` (company from the token only).
2. A `org_id`/`company_id` argument is refused with `-32602` before any tool runs.
3. `src/retrieval.ts` `searchPolicies()` embeds the question with bge-m3
   (`src/embed.ts`, `AI` binding, 1,024 numbers checked).
4. `src/tenant-router.ts` picks the database (shared `HYPERDRIVE` or
   dedicated `HYPERDRIVE_ENTERPRISE`); `forTenant()` opens a READ ONLY
   transaction and sets `app.tenant_id`.
5. `SEARCH_POLICY_SQL` (`src/retrieval-core.ts`): `ORDER BY embedding <=> $2`,
   `WHERE org_id = $1 AND embedding_model = $3`, `LIMIT 3`;
   similarity = `1 - distance`.
6. Below the threshold (0.5 for bge-m3, chosen from the eval sweep) →
   `abstained: true` and a message telling the model not to guess.

## 2:30–3:30 One tenant-isolation decision

Choose one and explain *why*:
- Passages live in the **same Neon tables with forced row-level security**
  (migration 0008: `org_id` in every key, `USING` + `WITH CHECK` on
  `app.tenant_id`, `stockroom_app` without `BYPASSRLS`), not in a separate
  vector database that would need its own tenancy rules. Proof:
  `tests/retrieval/policy-search-db.integration.test.ts` — company A searching
  with B's exact words never gets B's passage, even with the WHERE removed.
- Or: the dedicated company's passages live only in `stockroom_enterprise`.

## 3:30–4:30 One change you made / rejected

Pick something you actually decided, for example:
- Threshold 0.5 picked from measurements (off-topic best 0.38, weakest
  correct answer 0.59), not guessed.
- Hybrid search (words + meaning) was **measured and not added**: on three
  product-name questions meaning already ranked the right product first.
- Step 08 got its own auth D1 instead of reusing Step 07's (unknown
  production secret encrypts Step 07's signing keys; don't risk a graded step).
- Every passage records which embedder made it, so test vectors and bge-m3
  vectors are never compared.

## 4:30–5:00 Close

The eval numbers (10/10 found in top 3, 2/2 abstentions, real model) and that
CI runs the question set with the test embedder on every push.

## Questions a reviewer may ask (answer in your own words)

- Why must the question and passages use the same model?
- What does `<=>` return, and why `1 - distance`?
- What happens if the threshold is too low / too high? (show the sweep)
- Why is the test embedder not proof that search "understands" meaning?
- Does the HNSW index get used at this size? (show the EXPLAIN in RETRIEVAL.md)
- What stops an admin of company A from replacing company B's document?
- What does a vector cost to store and to make? (RETRIEVAL.md)
