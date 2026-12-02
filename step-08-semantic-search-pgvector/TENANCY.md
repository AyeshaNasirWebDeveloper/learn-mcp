# TENANCY.md — Multi-tenancy decision record (Step 08)

Step 08 keeps every Step 07 decision (the Step 07 record below is carried
over unchanged as the record of why) and adds search by meaning. This first
part lists only what Step 08 changed or added.

## Step 08 additions

### Where the new data lives

| Data | Table / store | Company in the key | Isolation |
| --- | --- | --- | --- |
| Policy documents | `public.policy_documents` (Neon) | PK `(org_id, document_id)` | forced RLS, `tenant_isolation` policy TO `stockroom_app` |
| Policy passages + embeddings | `public.policy_passages` (Neon, `vector(1024)`) | PK `(org_id, document_id, line)`, FK `(org_id, document_id)` | forced RLS, same policy |
| Product descriptions + embeddings | `public.products` (new columns) | existing PK `(org_id, product_id)` | existing forced RLS |
| Embeddings model | Workers AI (`AI` binding) | none: it receives only the text of one request | nothing is stored at Workers AI |

No separate vector database, so no second place where tenancy could go wrong.
Migration 0008 runs on **every tenant database** (`neondb` and
`stockroom_enterprise`) through `npm run db:migrate:all`; its guard checks that
all 13 company tables keep forced RLS and the exact reviewed policy.

### Rules for the three new tools

- `search_sales_policy`, `find_products` (read-only) and `add_policy_document`
  (admin only) receive the tenant context and the router's `TenantDb`. They
  have no company or user argument, and identity.ts refuses one with `-32602`.
- Every statement names `ctx.orgId` as `$1` **and** runs inside `forTenant()`
  with `app.tenant_id` set, so a missing WHERE is caught by RLS, and RLS being
  off would be caught by the WHERE.
- `stockroom_app` has exactly SELECT, INSERT, DELETE on the two new tables
  (no UPDATE, no TRUNCATE; `refuse_truncate` trigger) and still only SELECT on
  products: product embeddings are written by the owner-run `npm run embed`.
- `add_policy_document` replaces a document in ONE transaction (delete the
  old passages, delete the old row, insert the new ones), for the caller's
  company only. A member gets `Forbidden (403)` before anything is embedded or
  written.
- Each passage records the embedder that made it; a search only compares a
  question with passages from the same embedder.
- Logs carry the tool, request id and error code only: never the question,
  passage text or vectors.

### Scripts that write company data (owner role, step-08 branch only)

`npm run embed -- --org <folder>=<orgId>` resolves the company's database the
same way the tenant router does (the `tenant` row in `learn-mcp-step-08-auth`),
refuses any branch but `NEON_DEV_BRANCH_ID` (the Step 06 and Step 07 branches
are on a deny list), names the company as `$1` in every statement, and loads
one company per transaction.

### Auth database decision

Step 08 has its **own** D1 `learn-mcp-step-08-auth` and its own new
`BETTER_AUTH_SECRET`, not Step 07's. Reusing Step 07's D1 would mean the Step 08
Worker writing sessions, OAuth clients and consents into a database that a
graded step depends on. Also, Better Auth's signing keys in it are encrypted
with Step 07's production secret, which was generated and piped straight into
Cloudflare and is known to nobody. The cost: the two test companies were
signed up again, so their company ids in Step 08 differ from Step 07's. The
Neon branch `step-08` is a copy of `step-07`, so Step 07's companies' rows are
still in it, unused.

### Cross-tenant proof for Step 08

Run on 2026-12-02 in `step-08-semantic-search-pgvector`:

- `npm test` (Workers runtime, real OAuth, fake databases that record the
  router's choice and the company of every statement): 11 files, **189
  passed** (163 carried over from Step 07 + 26 new). The new
  `tests/retrieval/retrieval-tools.test.ts` uses company A (shared: Alice
  admin, Amir member) and B (dedicated: Bilal admin), each storing a
  `discounts` document with the SAME id and different rules:
  - the same question gets A's 15% rule from the shared database and B's 10%
    rule from the dedicated database;
  - A asking with B's exact wording (and B with A's) never sees the other's text;
  - `org_id`, `company_id`, `tenantId` arguments → `-32602`, nothing embedded or queried;
  - `find_products` returns only the caller's products, from the caller's database;
  - a member calling `add_policy_document` → `Forbidden (403)`, nothing embedded or written;
  - replacing A's document runs the four statements in ONE write transaction
    for A only, and B's document with the same id is untouched.
- `npm run test:db` (real `step-08` branch, as `stockroom_app`, every
  statement rolled back): 5 files, **44 passed** in a single full run after
  migration 0009 (an earlier run had one failure ("Authentication timed out" opening a Neon connection, a network
  error, not an assertion) passed when its file was re-run, 7/7).
  `tests/retrieval/policy-search-db.integration.test.ts` checks, on BOTH
  databases: pgvector installed, forced RLS and exactly one `tenant_isolation`
  policy on both new tables, `vector(1024)`; in the shared database A's search
  with B's own words never returns B's passage, naming B as `$1` from A's
  transaction returns nothing, and with the WHERE removed A sees only A's
  passages; the dedicated company's passages exist only in
  `stockroom_enterprise` and are invisible to a shared company; inserts
  labelled with another company → `42501`; no company set → 0 rows and inserts
  refused; `UPDATE`/`TRUNCATE` on the new tables and `UPDATE products` → `42501`.
- Live data (owner, read-only check after `npm run embed`): `neondb` holds
  only Alpha's 16 passages and 21 product embeddings; `stockroom_enterprise`
  only Beta's 15 passages and 21 product embeddings.

---

# Step 07 record (carried over)


Stockroom serves many small distributors on a shared plan and one large
retailer that wants its own database. One deployment (`learn-mcp-step-07`)
must serve all of them, and no company may ever see another's data.

## 1. The three isolation models

| | Shared schema + RLS (pool) | Schema per tenant (bridge) | Database / Neon project per tenant (silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row carries `org_id`; forced row-level security filters by the company set for the transaction. A missing policy or a role with `BYPASSRLS` is a leak. | Namespace. A wrong `search_path` or a cross-schema query is a leak; roles and the database are still shared. | Physical. A query on one company's connection cannot reach another company's rows at all. Strongest. |
| **Cost** | Lowest: one database and one connection pool for everyone. Neon bills compute and storage, not tenants. | Low to medium: one database, but the catalog grows with every tenant's tables. | Highest: a database (or project, compute endpoint, Hyperdrive config) per tenant. |
| **Migrations** | One run. | One run per schema: N times, and a failure halfway leaves schemas on different versions. | One run per database: N times, same risk; needs a runner that loops over every tenant database. |
| **Noisy neighbours** | One heavy company slows everyone (shared compute and pool). Needs per-company limits. | Same as pool: shared compute. | Contained: a dedicated compute endpoint only slows its own tenant (on a separate Neon project). |
| **Backups / restore** | One backup. Restoring ONE company means extracting its rows. | Per-schema dump possible. | Per-tenant point-in-time restore (Neon branches) without touching others. |
| **Compliance** | Hard to prove separation; data residency is the same for everyone. | Somewhat easier. | Easy to prove, can be placed in its own region and deleted as a whole. |
| **Onboarding** | A row in D1; nothing in Postgres. | Create a schema + run migrations. | Create a database, run migrations, add a Hyperdrive config and binding, redeploy. |

## 2. Decision

- **Default (shared tier): shared schema with forced row-level security** (the
  Step 06 design) for the many small distributors. Cheapest, one migration
  run, and RLS is already forced and tested.
- **Enterprise (dedicated tier): its own Neon database** behind its own
  Hyperdrive config, for the large retailer. The same numbered migrations run
  there, so the same tables, the same `stockroom_app` role and the same RLS
  policy exist inside it as defence in depth.
- **Schema per tenant: rejected.** It adds per-tenant migration work without
  the physical separation enterprise customers actually ask for.
- **What was built for this bootcamp (cost):** the dedicated database is
  `stockroom_enterprise`, a second database on the **same** `step-07` Neon
  branch (`br-dry-math-beut1k6m`), created with `CREATE DATABASE` by
  `npm run db:create-tenant-dbs`. This shows the routing, the separate
  migrations and the separate Hyperdrive config at zero extra cost. It shares
  the branch's compute and the cluster-wide `stockroom_app` role, so it does
  **not** give noisy-neighbour isolation, per-tenant PITR or a separate
  password. In production the enterprise tenant would get its own Neon
  **project** (own compute, region, role and backups); only the
  `db/tenant-databases.json` entry and the Hyperdrive config would change,
  not the code.

## 3. One tenant context per request

`src/identity.ts` → `src/tenant.ts`, before any tool runs:

1. The access token is verified (signature, `at+jwt`, issuer, audience = this
   `/mcp`, expiry). `orgId` = the `org_id` claim, `userId` = `sub`. The company
   is chosen when the user connects (a picker at `/choose-company` for people in
   more than one company); a token speaks for one company for its whole life.
2. `resolveTenant()` reads the **current** membership, role and tier in one D1
   query (`member` LEFT JOIN `tenant`). No row → **403**, so a removed member is
   refused on the next call; a demoted admin is a member on the next call.
3. Any `tools/call` or `prompts/get` argument named like a company or user id
   (`org_id`, `orgId`, `company_id`, `tenant_id`, `user_id`, … at any depth) is
   refused with JSON-RPC `-32602` before any handler runs.
4. A company the router cannot serve (unknown/unbound dedicated binding) gets
   **503**; it is never sent to the shared database instead.
5. The frozen `TenantContext { orgId, userId, role, tier, databaseBinding, requestId }`
   is passed to `createServer`, which hands every tool the context and the
   `TenantDb` from `dbForTenant(ctx)`. Tools never see the tier.

Helpers for every later step: `tenantKey(ctx, ...parts)` → `org:<orgId>:…`,
`tenantObjectName(ctx)` → `org:<orgId>:user:<userId>` (or `org:<orgId>`),
`TenantEnvelope { orgId, userId, requestId }` with `tenantEnvelope(ctx)` and
`readTenantEnvelope()` (strict Zod schema).

## 4. Tenant router

`src/tenant-router.ts` is the only code that picks a database:

| Tier | Where the tier comes from | Binding | Hyperdrive config | Neon database |
| --- | --- | --- | --- | --- |
| shared (default) | no row in D1 `tenant` | `HYPERDRIVE` | `learn-mcp-step-07-shared` (`bfb42207…`) | `neondb` |
| dedicated | `tenant` row: `tier='dedicated'`, `db_binding='HYPERDRIVE_ENTERPRISE'` | `HYPERDRIVE_ENTERPRISE` | `learn-mcp-step-07-enterprise` (`2fc77700…`) | `stockroom_enterprise` |

Both configs connect as `stockroom_app` (no `BYPASSRLS`) with **caching
disabled**. Both paths go through `forTenant()`, which sets
`app.tenant_id` with `set_config(..., true)` in every transaction. The binding
named in D1 must be on an allowlist in code.

Why the `tenant` table is in D1, not Neon: the router must know *which*
database holds a company before it can open one, and it reads the tier in the
same query as the membership check. It holds no business data.

Migrations: `npm run db:migrate:all` runs `db/migrations/*.sql` on every
database in `db/tenant-databases.json`, one at a time, after checking the
branch is `NEON_DEV_BRANCH_ID`. Both databases are at `0001`–`0007` with
identical checksums (checked by the test suite).

## 5. Every place the server touches company data

| Place | Data | How it gets the company |
| --- | --- | --- |
| `list_orders`, `get_sales_summary`, `create_order` | Neon orders, customers, products, order items | `TenantDb` from the router; `org_id = $1` from `ctx.orgId`; RLS via `app.tenant_id` |
| `answer_business_question`, `compare_designs`, `describe_schema` | Neon normalized tables, `staging.flat_sales`, catalog | Same read-only `TenantDb` |
| `get_company_settings`, `update_company_settings` | Neon `company_settings` (RLS) + KV `org:<orgId>:settings` | Router `TenantDb`; KV key from `tenantKey(ctx, "settings")`; cached value must also carry the same `orgId` |
| `list_company_members`, `invite_member`, `remove_member` | D1 `member`, `user` | `ctx.orgId`; people named by email, never user id |
| `list_my_companies` | D1 `member`, `organization` | `ctx.userId` (only the caller's own memberships; ids not shown) |
| Resources / prompts | none (removed in Step 05) | Requests for guessed URIs are refused by the SDK |
| Logs | tool name, `requestId`, error type / Postgres code | No company id, rows, messages or SQL in logs |
| OAuth (`/api/auth`, `/choose-company`) | D1 sessions, consents | Better Auth; `set-active` checks membership; `consentReferenceId` re-checks it |

## 6. Cross-tenant test results

Run on 2026-12-02 in `step-07-multi-tenancy` (actual output counts).

**`npm test`** (Workers runtime, real OAuth and token check, simulated D1/KV,
fake databases that record which database and company were used):
9 files, **163 passed, 0 failed** (160 before the second-account fix). Of these, `tests/tenancy/`:

- `tenant-module.test.ts` — tenantKey / tenantObjectName / envelope (incl.
  prefix-shifting parts refused), tenant-id argument detection, resolveTenant
  (shared, dedicated, non-member → null, demotion and removal seen at once,
  unsafe ids), D1 `tenant` CHECK constraints, router (shared → `HYPERDRIVE`,
  dedicated → `HYPERDRIVE_ENTERPRISE`, unknown/missing binding throws, no
  fallback).
- `cross-tenant.test.ts` — companies A (shared: Alice admin, Amir member)
  and B (dedicated: Bilal admin). Every attempt failed as required:
  - all 6 read tools: A only ever touched A on the shared database, B only B
    on the dedicated database;
  - guessed customer id → "not found", queried only inside A;
  - `org_id` / `orgId` / `company_id` / `tenant_id` (also nested) and
    `user_id` arguments → `-32602`, zero queries; no tool schema has such a field;
  - guessed `note://`, `order://`, `stockroom://` resource URIs, `resources/list`
    and `prompts/get` → refused, no data;
  - KV: A's and B's settings under separate keys; a value planted under A's key
    carrying B's company is ignored; an update clears the entry;
  - switching: Better Auth refuses `set-active` to B for Alice; a token with
    `org_id` edited to B → 401; `list_my_companies` shows only her company;
  - roles: member → `Forbidden (403)` on all four admin tools; B's admin
    cannot remove A's member; demoted admin refused on the next call;
  - life cycle: invite existing account → works; removed → next call 403;
    self-removal refused; removed member 403 before any query;
  - dedicated company with an unbound binding → 503, zero queries.

**`npm run test:db`** (Node, real `step-07` branch, connected as
`stockroom_app` to **both** `neondb` and `stockroom_enterprise`, every
statement rolled back): 4 files, **36 passed, 0 failed** (3 consecutive runs;
one earlier run skipped one file when its connection hook hit the 10 s
default timeout, so the hook timeout was raised to 60 s).
`tests/tenancy/cross-tenant-db.integration.test.ts` (9 tests):

- `SELECT … FROM <table>` with **no WHERE** as company A returns exactly A's
  rows on all 7 readable tables (incl. `company_settings`); with no company
  set, 0 rows everywhere;
- company B's real order id guessed by A → 0 rows;
- inserts labelled company B into `orders`, `order_items`, `company_settings`
  → `42501`; the same insert for A works (control);
- A's `UPDATE` aimed at B's settings → 0 rows changed;
- `DELETE`, `TRUNCATE`, unexposed staging table → `42501`;
- `app.tenant_id` does not survive the transaction (next one sees 0 rows);
- the dedicated database holds none of the shared companies' rows, RLS works
  inside it too, and both databases have identical migration checksums.

## 7. Not done / limits

- **Optional per-company SSO (Better Auth SSO plugin): not implemented.**
- `invite_member` adds an *existing* account by email (Better Auth
  `addMember`); there is no email sender, and emails are not verified (Step 04
  limitation), so an admin must be sure the address belongs to the right person.
  The tool also reveals whether an email has an account.
- Closing a company and moving a company between tiers (data migration) are
  not automated; `tenant:setup` refuses to move a company that has data.
- Per-company rate limits for noisy neighbours come later (Durable Objects, step 11).
- The dedicated database shares the branch's compute and role (see §2).
