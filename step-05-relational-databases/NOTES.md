Live MCP URL: https://learn-mcp-step-05.mcp-bootcamp.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon: Notes

**Done when:** the Step 04 server is backed by Neon Postgres, its migrations take a flat sales spreadsheet through 1NF, 2NF and 3NF into tables owned by a company (`org_id`), and three read-only tools let Claude and ChatGPT explore the schema, answer business questions and show why normalization matters.

**Status:** built, migrated, tested and deployed on **30 November 2026 (UTC)**. Worker `learn-mcp-step-05`, version `221b0dde-0d6a-4e30-a57a-cf35fb6732fc` (deployed 22:05 UTC). Tested with 95 unit tests, 14 integration tests against Neon, live checks, and in Claude and ChatGPT (screenshots taken 1 December 2026). The remaining required tasks are in section 12.

## 1. What I built

- The Step 04 OAuth server (Better Auth, companies and roles), now with a **sales database on Neon Postgres** instead of the KV notes. The notes tools, note resources, the summarize prompt and the KV binding were removed.
- **Auth stays in D1:** a new database for this step, `learn-mcp-step-05-auth`, so Step 04's data is never touched. `list_company_members` (admin only) is kept.
- **Business data in Neon:** a flat spreadsheet loaded as-is into `staging.flat_sales`, then normalized by numbered migrations into `customers`, `categories`, `products`, `orders` and `order_items`. Every row belongs to a company (`org_id`).
- **Three read-only tools:** `describe_schema`, `answer_business_question` (ten fixed questions) and `compare_designs` (the same question on the flat sheet and on the normalized tables).
- **A migration runner, demos and a seed script** in the project (`scripts/`, `db/`).

### Request flow

1. Claude or ChatGPT calls `/mcp`; `protectMcp` (`src/identity.ts`) verifies the access token and re-reads the user's membership and role in D1 (unchanged from Step 04).
2. `createServer` (`src/server.ts`) builds the MCP server for that one verified identity and registers the tools.
3. A sales tool builds fixed SQL with the company from the token as `$1` and runs it through `runReadOnly` (`src/db.ts`): one `READ ONLY` transaction with a statement timeout, sent to Neon as one HTTPS request.

### Deployment and resources

| Item | Value |
|---|---|
| Worker | `learn-mcp-step-05`, version `221b0dde-0d6a-4e30-a57a-cf35fb6732fc`, 3,947 KiB (711 KiB gzipped), startup 165 ms |
| D1 (auth only) | `learn-mcp-step-05-auth`, id `e142fcc0-ac40-4412-9bd0-8f244225cfb4`, region EEUR, migration `0001_better_auth.sql` applied (local and remote) |
| Neon (sales data) | Postgres 18.7, database `neondb`, branch `br-empty-meadow-be21si47`, used for all migrations and integration tests |
| Bindings | `AUTH_DB` (D1); vars `BETTER_AUTH_URL`, `CIMD_ENABLED = "false"`; no KV |
| Secrets | `BETTER_AUTH_SECRET` (new production value) and `DATABASE_URL`, set by me with `wrangler secret put`; values never printed or committed |

### Files (`step-05-relational-databases/`)

| File | Purpose |
|---|---|
| `src/index.ts` | Routing; builds the MCP handler with the real read-only runner |
| `src/server.ts` | `createServer(ctx, run)`: `list_company_members` and the sales tools for one verified caller |
| `src/sales-tools.ts` | The three sales tools |
| `src/questions.ts` | The ten fixed business questions (SQL) |
| `src/compare.ts` | Flat-sheet versions of the ten questions, anomaly queries, findings |
| `src/schema-info.ts` | Catalog queries for `describe_schema` |
| `src/sales-schemas.ts` | Zod input and output schemas |
| `src/db.ts` | Neon driver, `runReadOnly`, `toSafeError` |
| `src/auth.ts`, `identity.ts`, `members.ts`, `cimd.ts`, `redirect-policy.ts`, `zod-init.ts` | From Step 04, unchanged |
| `src/pages.ts` | Sign-in and consent pages, wording changed from notes to sales data |
| `db/migrations/0001-0004` | The flat sheet and the 1NF, 2NF and 3NF migrations |
| `db/demos/*.sql` | Anomalies, reconciliation and cross-company demos (all end in `ROLLBACK`) |
| `scripts/migrate.mjs` | Migration runner (`npm run db:status`, `npm run db:migrate`) |
| `scripts/generate-flat-sales.mjs` | Deterministic generator of migration 0001 |
| `scripts/run-sql.mjs` | Runs a demo file; refuses files that do not start with `BEGIN;` and end with `ROLLBACK;` |
| `scripts/seed-company.mjs` | Copies the demo data into one real company |
| `test/*` | Unit tests (Workers runtime) and the Neon integration test |

## 2. How to run, test and deploy

```powershell
Set-Location step-05-relational-databases
npm ci
Copy-Item .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET, DATABASE_URL, NEON_DEV_BRANCH_ID
npm run typecheck
npm test                                  # 95 unit tests, never reach Neon
npm run db:status                         # read-only: which migrations ran
npm run db:migrate                        # applies pending db/migrations/*.sql in order
npm run test:db                           # 14 read-only integration tests against Neon
npm run db:demo:anomalies                 # or db:demo:reconcile, db:demo:cross-org
npx wrangler d1 migrations apply learn-mcp-step-05-auth --local
npx wrangler dev --port 8787
```

Remote (done once, each step approved by hand): `wrangler d1 create learn-mcp-step-05-auth`, `wrangler d1 migrations apply learn-mcp-step-05-auth --remote`, `wrangler secret put BETTER_AUTH_SECRET`, `wrangler secret put DATABASE_URL`, `npm run deploy`. A signed-in user's company is filled with `npm run db:seed:company -- <orgId>`.

**On a fresh Neon branch:** set `DATABASE_URL` (and `NEON_DEV_BRANCH_ID`) for that branch in `.dev.vars`, then `npm run db:migrate` applies every pending migration in order; `npm run db:status` should show 4 applied, 0 problems.

**What was verified in this step:** the migrations were applied to branch `br-empty-meadow-be21si47`, which had no tables before migration 0001, in two runs: first 0001 alone (then the anomaly demo), and later 0002, 0003 and 0004 in one `npm run db:migrate`. Both runs applied cleanly and `npm run db:status` reports 4 applied, 0 pending, 0 problems. A single run of all four from scratch was not performed.

## 3. The flat spreadsheet and its anomalies

Migration `0001_staging_flat_sales.sql` is generated by `scripts/generate-flat-sales.mjs` (seed 20250101, no clock or `Math.random`; two runs give the same sha256 `2086a3a3…ef793`). It creates `staging.flat_sales`: one row per order line, repeating the customer's name, email and city and the product's name, category and price, for company `demo` in 2025.

- 468 rows, 250 orders, 15 customers, 20 products sold, 5 rows with several products in one cell (`'Green Tea 100g; Dishwash Liquid 500ml'`, quantities `'4; 6'`).
- Mehran Retail's city changes from Karachi (15 rows) to Hyderabad (12 rows) from 2025-06-15.
- Green Tea 100g costs 450.00, then 495.00 from 2025-07-01.
- Saffron Threads 2g is sold exactly once (order SO-2025-0137).
- Product, category, price and quantity columns are `text`, because some cells hold lists.

`npm run db:demo:anomalies` (one transaction ending in `ROLLBACK`) showed, exactly as predicted:

| Anomaly | What I did | Result |
|---|---|---|
| Already in the data | Cities of Mehran Retail | Hyderabad 12, Karachi 15 |
| Update | Moved Indus Mart to Larkana on its Q1 rows only | `UPDATE 6`, then Larkana 6, Sukkur 26 |
| Insertion | Added Rose Water 250ml, never sold | Only possible as a fake row: 469 rows, 468 with an order, 250 orders |
| Deletion | Deleted Saffron's only order | `DELETE 1`, then 0 rows: its category and price are gone |

A read-only check afterwards found 468 rows, Indus Mart only in Sukkur and Saffron present: the rollback kept nothing.

## 4. Normalization: 1NF, 2NF and 3NF

The intermediate tables stay in the `staging` schema for this walkthrough. `staging.flat_sales` is only ever read; no migration updates or deletes it.

**1NF (`0002_first_normal_form.sql`): one value per cell.** `staging.sales_lines_1nf` has one row per product per order (473 rows). The lists are split with `string_to_array` and zipped by position with a four-argument `unnest(...) WITH ORDINALITY`, so each product keeps its own category, price and quantity. Price becomes `numeric(12,2)` and quantity `integer`, with `CHECK`s. Guards stop the migration if list lengths differ, if a sheet row produces no lines, or if the split lines do not add up to the row's `line_total`. A read-only check of the real data confirmed all 10 split lines match their cells and all 463 single-product rows map one to one.

**2NF (`0003_second_normal_form.sql`): every column depends on the whole key.** The key of a sale line is `(org_id, order_id, product_name)`.
- `order_date` and the customer columns depend only on the order: moved to `staging.orders_2nf`.
- `category_name` depends only on the product: moved to `staging.products_2nf`.
- `quantity` and `unit_price` depend on the whole key: they stay in `staging.order_items_2nf`.
The primary keys double as checks: an order with two dates or a product with two categories would fail with a duplicate key instead of one value being picked silently.

**3NF (`0004_third_normal_form.sql`): no column depends on another non-key column.**
- Customer name and city depend on the email, not on the order: `customers`, and orders keep only `customer_id`.
- A category's name is a fact about the category: `categories`, and products keep only `category_id`.

**Conflicts resolved by a fixed, documented rule.** A customer's name and city come from their latest order (latest `order_date`, then highest `order_id`): Mehran Retail is in Hyderabad. A product's current price is the price on its latest sale: Green Tea 100g is 495.00. The original conflicting values stay in `staging.flat_sales`.

**A copy kept on purpose.** `order_items.unit_price` repeats a price, which 3NF would normally forbid. It is the price at the time of sale and must not change when `products.unit_price` (the current catalog price) changes. Old Green Tea sales keep 450.00.

**Rose Water 250ml** (Personal Care, 380.00) is inserted directly into `products`, with no fake order. A guard stops the migration if it was not inserted.

### Entity-relationship diagram

```mermaid
erDiagram
    categories {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE (org_id, name)"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "UNIQUE (org_id, email)"
        text city
    }
    products {
        text org_id PK, FK "FK part: (org_id, category_id)"
        bigint product_id PK
        bigint category_id FK "FK (org_id, category_id)"
        text name "UNIQUE (org_id, name)"
        numeric unit_price "current price"
    }
    orders {
        text org_id PK, FK "FK part: (org_id, customer_id)"
        text order_id PK
        bigint customer_id FK "FK (org_id, customer_id)"
        date order_date
    }
    order_items {
        text org_id PK, FK "in both FKs"
        text order_id PK, FK "FK (org_id, order_id)"
        bigint product_id PK, FK "FK (org_id, product_id)"
        integer quantity "CHECK > 0"
        numeric unit_price "price at time of sale"
    }
    categories ||--o{ products : "(org_id, category_id)"
    customers ||--o{ orders : "(org_id, customer_id)"
    orders ||--|{ order_items : "(org_id, order_id)"
    products ||--o{ order_items : "(org_id, product_id)"
```

In the diagram, `PK, FK` marks a column that is part of the primary key and also part of a composite foreign key: every foreign key is `(org_id, <id>)`, so `org_id` is in both keys of `products`, `orders` and `order_items`.

### Tenancy in the keys

Every primary key starts with `org_id` and every foreign key includes it, for example `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. A row can therefore only point at a row of the same company. `npm run db:demo:cross-org` (rolled back) proved it:

| Attempt | Outcome |
|---|---|
| demo order to a demo customer | accepted (1 row) |
| demo order to another company's customer | refused, foreign key (23503) |
| demo order line to another company's product | refused, foreign key (23503) |
| demo order line to a demo product | accepted (1 row) |

### Reconciliation

`npm run db:demo:reconcile` (read-only) after migration 0004:
- Counts: 468 sheet rows, 473 1NF lines, 5 categories, 15 customers, 21 products (20 sold plus Rose Water), 250 orders, 473 order items.
- Total revenue 536,650.00 in both designs; 0 orders with different totals; 0 lines missing or extra in either direction.
- Mehran Retail in Hyderabad, Green Tea at 495.00, while the sheet still shows both cities and both prices; Rose Water is the only product never sold.

## 5. The tools

| Tool | Input | What it returns |
|---|---|---|
| `describe_schema` | none | Tables, columns and keys from `information_schema` and `pg_catalog`; structure only, no rows |
| `answer_business_question` | `question` (one of 10), `from`, `to` (YYYY-MM-DD, at most 366 days, default all of 2025), `limit` (1 to 20, default 5) | `{ question, from, to, rows }` |
| `compare_designs` | same as `answer_business_question` | The question on the flat sheet and on the normalized tables, the relevant anomaly rows, and findings |

The ten questions: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `products_never_sold`, `largest_orders`, `category_share_by_month`.

`compare_designs` shows, for example: `revenue_by_city` counts Mehran Retail in both cities on the flat sheet (16 customers instead of 15); `top_products` turns a multi-product cell into one "product" and shows Green Tea at two prices; `products_never_sold` cannot be answered from the sheet at all (insertion anomaly), while the normalized tables return Rose Water; monthly totals agree.

**Read-only and tenant rules:**
- The model never sends SQL: each question is fixed text, and inputs are bound as `$2`, `$3` and `$4`.
- `$1` is always the company from the verified token. No input names a company or user; extra arguments are ignored. Every table is filtered by `org_id = $1` and every JOIN matches `org_id`.
- Every query runs through `runReadOnly`: one `READ ONLY` transaction (`REPEATABLE READ`) with `SET LOCAL statement_timeout = 5000`. `readOnlyHint` only tells the client; the read-only transaction is what actually prevents writes.
- Database errors reach the model as a fixed message; only the Postgres error code is logged.

## 6. Migrations and the runner

`scripts/migrate.mjs`:
- Applies `db/migrations/NNNN_name.sql` in filename order, each file exactly once, recorded in `public.schema_migrations` (version, name, sha256 checksum, applied time). In this step the migrations were applied in two runs (0001, then 0002 to 0004) on a branch that had no tables before 0001 (section 2).
- Each file runs in its own transaction together with its record: either both commit or neither does. A failure in one file leaves earlier files applied and recorded.
- A checksum mismatch (a file changed after it was applied) blocks both `status` and `up`. Line endings are normalized to LF before hashing, and `.gitattributes` keeps `*.sql` as LF, so a Windows checkout does not change a checksum. I checked that the stored checksum of 0001 still matches.
- A transaction-scoped advisory lock (`pg_advisory_xact_lock`) allows only one run at a time; it is released automatically at commit or rollback.
- `status` is read-only; only `up` creates the tracking table.
- It uses the driver's WebSocket `Pool`, because a migration file holds several statements, which the HTTP driver cannot run in one query.

## 7. Seeding a real company

A new account on the deployed Worker gets its own company in D1. `scripts/seed-company.mjs <orgId>` copied the demo data into my test company in one transaction: 468 sheet rows, 5 categories, 15 customers, 21 products, 250 orders and 473 order items, with new ids, matched by natural keys. A read-only check afterwards: the copy matches the demo company (revenue 536,650.00, Mehran Retail in Hyderabad, Rose Water never sold), the demo rows are unchanged, and no row anywhere references another company's row. The script refuses to run without an org id, on `demo`, or if the company already has data.

## 8. Test results

### 8.1 Unit tests (`npm test`, Workers runtime): 95/95 passed

| File | Tests | What it proves |
|---|---|---|
| `auth-flow.test.ts` | 3 | OAuth flow gives an `at+jwt` token for `/mcp`; legacy clients behind the same gate |
| `auth-security.test.ts` | 40 | Step 04 token, PKCE, callback and page checks, now probed with `list_company_members` |
| `schemas.test.ts` | 9 | Unknown question or SQL text rejected; bad dates, ranges over 366 days and bad limits rejected; company fields stripped |
| `sales-tools.test.ts` | 34 | Static checks of 23 queries (10 normalized, 10 flat, 3 anomaly): `$1` is the company, `org_id = $1`, every JOIN matches `org_id`, no input in the SQL, no write keywords. Tool calls through the real token check with a fake database: the token's company is `$1`, an `org_id` argument is ignored, errors are safe |
| `tenant-isolation.test.ts` | 9 | Another company only queries its own company; a member of my company queries my company; a removed member gets 403 before any query; demotion and removal |

The unit tests point `DATABASE_URL` at an unreachable host and never contact Neon.

### 8.2 Integration tests (`npm run test:db`, Neon): 14/14 passed

- A guard first checks that the connection is branch `br-empty-meadow-be21si47` and refuses to run otherwise.
- A write inside `runReadOnly` (`UPDATE ... WHERE false`) is refused with 25006; `pg_sleep(2)` with a 200 ms timeout is stopped with 57014.
- All ten questions return rows for `demo` and nothing for an unknown company; 2025 revenue is 536,650.00 and Rose Water is the only product never sold.
- `compare_designs` finds the planted anomalies (16 vs 15 customers by city, 5 multi-product cells, Green Tea's two prices, Rose Water only in the normalized answer, equal monthly totals) and nothing for an unknown company.
- The demo company's row counts are identical before and after the run: nothing changed.

### 8.3 Review of the migrations before running them

A read-only review before migrations 0002 to 0004 found no blocking problems and led to these changes, all made before 0002 to 0004 were applied:

1. `0002`: a guard that stops the migration if a sheet row produces no lines (a NULL list would otherwise disappear silently).
2. `0004`: the header comment now says a customer's name *and* city come from the latest order.
3. `0004`: a guard that stops the migration if Rose Water 250ml was not inserted.
4. `db/demos/reconcile.sql`: a line-by-line comparison (order, product, quantity, price) in both directions, not only totals.
5. `db/demos/cross-org-fk.sql`: only a foreign-key violation (23503) counts as refused; any other error is reported as unexpected, and each outcome shows the real row count.
6. `db/demos/cross-org-fk.sql`: a fourth step, a valid same-company order line, as a control.
7. `scripts/migrate.mjs`: a transaction-scoped advisory lock, with a re-check inside the lock that the file is still pending.
8. `scripts/migrate.mjs` and `.gitattributes`: line endings normalized to LF before hashing, and `*.sql` kept as LF on checkout.

### 8.4 A startup bug found in local testing

With `wrangler dev`, if `/sign-in` was the first request, every later auth request returned 500: "This promise was created by a request that has since ended". `getAuth()` was called before the static pages were served, so a page request created the Better Auth instance and returned before its setup finished. The fix in `src/index.ts` serves the pages and 404s first and calls `getAuth()` only for auth routes. Re-tested locally and live with `/sign-in` first: all routes correct.

## 9. Live verification (30 November 2026)

With `/sign-in` requested first: `/sign-in` 200, `/consent` 200, unknown path 404, protected-resource metadata with resource `…/mcp`, authorization-server metadata with issuer `…/api/auth`, S256 only and no CIMD, `/api/auth/jwks` 200, and `/mcp` without a token returns 401 with the `resource_metadata` header. The consent page reads "It cannot change any data."

## 10. Screenshots

- `claude.png`: Claude with the Step 05 connector. It calls *Describe the sales database* and explains the five tables, keys and the flat sheet; calls *Answer a business question* for the top products of 2025 (Laundry Powder 1kg first, 58,860) and for products never sold (Rose Water 250ml).
- `chatgpt.png`: ChatGPT with the same server. It makes a real `describe_schema` call (*Described sales database schema structure*) and explains the six tables, their columns and keys; then the top products of 2025 (same results as Claude), the two-cities question answered with `compare_designs` (Mehran Retail, Karachi and Hyderabad, total revenue 536,650 unchanged), and products never sold (Rose Water 250ml).

Authentication and consent flow (visual evidence that sign-up, sign-in and consent work on the Step 05 Worker; they show only a test name and a test address, with passwords masked):

- `sign-up.PNG`: the Step 05 account registration page (*Create an account*).
- `sign-in.PNG`: the Step 05 sign-in page.
- `consent.PNG`: the OAuth consent screen shown before granting the client access to the MCP server (*Allow access?*), with the requested scopes and the text "It cannot change any data".

## 11. Known limitations and future improvements

1. The Worker connects to Neon as the database owner role. A least-privilege role, row-level security and Hyperdrive come in Step 06.
2. The demo data is generated and belongs to company `demo`; a real company gets a copy through the seed script.
3. `revenue_by_city` uses each customer's current city, so past orders count under where the customer is now.
4. Preview URLs are on by default (`preview_urls` is not set in `wrangler.jsonc`).
5. The Step 04 Worker has the same startup bug as section 8.4; Step 04's code was not changed in this step.

## 12. Still to do (Ayesha)

**Required:**
- [ ] Sync the fork with the bootcamp repo (still to do in GitHub Desktop before submission; the fork is behind the bootcamp's `main`).
- [x] Reviewed the diff in GitHub Desktop, committed and pushed.
- [x] Tagged `step-05-done` and pushed the tag (it is on `origin`).
- [ ] Submit or update the form (done once, for the whole bootcamp, with the last completed step and its live `/mcp` URL).

Step 05 is not a milestone step, so no defence recording is required for it.

## 13. Defence preparation

> Preparation notes only. Step 05 needs no recorded defence; these help for the Step 08 milestone.

### 13.1 Five-minute demo outline

1. **0:00-0:45, the problem:** the flat sheet and its anomalies (`npm run db:demo:anomalies`).
2. **0:45-2:00, normalization:** 1NF split, 2NF partial dependencies, 3NF and the ER diagram; the copy of `unit_price` kept on purpose.
3. **2:00-3:00, tenancy in the keys:** composite keys and `npm run db:demo:cross-org` (23503).
4. **3:00-4:15, live:** in Claude, `describe_schema`, a business question, and `compare_designs` for `revenue_by_city`.
5. **4:15-5:00, safety:** fixed SQL with `$1` from the token, the read-only transaction and timeout (25006, 57014), and the tests.

### 13.2 Likely reviewer questions

1. **What is 1NF, 2NF and 3NF here?** 1NF split the multi-product cells; 2NF moved order facts and product facts out of the line table; 3NF moved customer and category facts into their own tables.
2. **Why keep `unit_price` on `order_items`?** It is the price charged at the time of sale; the catalog price can change later without rewriting past revenue.
3. **How did you choose between conflicting values?** Latest order (then highest order id) for a customer's name and city, latest sale for a product's current price. The originals stay in staging.
4. **Why is `org_id` in every key?** So a foreign key can only match a row of the same company; the cross-company demo shows 23503.
5. **Can the model run its own SQL?** No. It picks one of ten named questions; the SQL is fixed and inputs are parameters.
6. **What stops a write?** Every query runs in a `READ ONLY` transaction; `readOnlyHint` only informs the client. The integration test shows 25006.
7. **Where does the company come from?** From the verified token only; no input field names a company, and the tests show an `org_id` argument is ignored.
8. **Why Neon's HTTP driver in the Worker but a WebSocket Pool for migrations?** HTTP is one request per transaction, which suits a stateless Worker; migration files have several statements, which need the simple protocol and `BEGIN`/`COMMIT` of a Pool client.
9. **What happens if a migration fails halfway?** The file and its record roll back together; earlier files stay applied.
10. **How do you know the normalized data is right?** Reconciliation: same totals, 0 orders and 0 lines different, plus the integration tests.

## 14. Reflection

- **What I learned:** normalizing a flat sales sheet through 1NF, 2NF and 3NF removes update anomalies, and putting `org_id` in every key means a foreign key can only match a row of the same company.
- **What was hard and how I got past it:** with `wrangler dev`, if `/sign-in` was the first request, every later auth request returned 500. I traced it to `getAuth()` being called before the static pages were served, changed `src/index.ts` to serve the pages first and call `getAuth()` only for auth routes, and re-tested locally and live with `/sign-in` first (section 8).
- **What I will learn next on my own:** least-privilege database roles and row-level security, because this Worker still connects to Neon as the owner role, which Step 06 replaces.
