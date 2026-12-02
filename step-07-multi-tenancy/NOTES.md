Deployed MCP URL: https://learn-mcp-step-07.mcp-bootcamp.workers.dev/mcp

# Step 07 — Multi-tenant MCP server (shared and dedicated tenants)

## 1. What I built

The Step 06 sales server, made multi-tenant by design:

- **Tenant context** (`src/tenant.ts`, `src/identity.ts`): `{ orgId, userId, role, tier }`
  (plus `requestId`) resolved once per request. The company comes only from the
  verified token; membership, role and tier are re-read from D1 on every request.
- **Tenant router** (`src/tenant-router.ts`): shared-tier companies →
  `HYPERDRIVE` (database `neondb`, shared tables + forced RLS); the dedicated
  company → `HYPERDRIVE_ENTERPRISE` (its own database `stockroom_enterprise`).
  Fails closed; tools never see the tier.
- **Company tools**: `list_my_companies`, `get_company_settings`,
  `update_company_settings` (admin; Neon + KV cache `org:<orgId>:settings`,
  cleared on update), `invite_member` and `remove_member` (admin; Better Auth
  organization plugin).
- **Company picker** at `/choose-company`: someone in several companies picks
  one when connecting; to switch, they reconnect.
- **Guard**: any tool/prompt argument naming a company or user id is refused (`-32602`).
- **Helpers for later steps**: `tenantKey()`, `tenantObjectName()`, `TenantEnvelope`.
- **`TENANCY.md`**: pool / bridge / silo comparison, the decision, every place
  company data is touched, and the test results.
- **`tests/tenancy/`**: unit, cross-tenant (over MCP) and real-database suites.

Optional per-company SSO: **not done**.

## 2. Infrastructure (Step 07 only; earlier steps untouched)

| Resource | Name / id | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-07` | deployed, current version `c29adc2d-60ed-446b-9111-5003558041be` |
| D1 (auth + tenant registry) | `learn-mcp-step-07-auth` (`f03be9ae-…`, EEUR) | migrations `0001_better_auth`, `0002_tenants` applied remotely |
| KV | `learn-mcp-step-07-settings` (`4e196c00…`) as `SETTINGS_CACHE` | settings cache |
| Neon branch | `step-07` (`br-dry-math-beut1k6m`), parent `step-06-dev` | created by me in the Neon console |
| Neon databases | `neondb` (shared), `stockroom_enterprise` (dedicated) | both at migrations 0001–0007 |
| Hyperdrive | `learn-mcp-step-07-shared` (`bfb42207…`) → `neondb`; `learn-mcp-step-07-enterprise` (`2fc77700…`) → `stockroom_enterprise` | both as `stockroom_app`, caching disabled |
| Connector password | new for `step-07` (`npm run db:app-password`), never displayed | smoke tests 34/34 passed |

New Neon migration `0007_company_settings.sql`: table `company_settings`,
forced RLS with the same `tenant_isolation` policy, `stockroom_app` gets
SELECT/INSERT/UPDATE only, TRUNCATE refused; a guard checks all 11 company tables.

New D1 migration `0002_tenants.sql`: `tenant(org_id, tier, db_binding)`.

## 3. How to run

```powershell
npm install
npm run typecheck
npm test                    # unit + cross-tenant suite (no real database)
npm run test:db             # real step-07 branch, both databases, rolled back
npm run db:status:all       # migration status of every tenant database
npm run db:migrate:all      # apply migrations to every tenant database
npm run tenant:setup -- <orgId> shared|dedicated
npm run deploy
```

Environment (`.dev.vars`, git-ignored; see `.dev.vars.example`):
`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `DATABASE_URL` (owner, step-07,
direct), `NEON_DEV_BRANCH_ID`, `APP_DATABASE_URL` (stockroom_app). Production
secret: BETTER_AUTH_SECRET set with wrangler secret put from a freshly generated random value piped straight in; wrangler secret list confirms that the secret is configured without displaying its value (2026-12-02).

## 4. Tests (actual results, 2026-12-02)

| Command | Result |
| --- | --- |
| `npm run typecheck` | 0 errors |
| `npm test` | 9 files, **163 passed** |
| `npm run test:db` | 4 files, **36 passed** (3 consecutive runs) |
| `npm run db:app-password` (step-07) | 34 passed, 0 failed |

Details of what the cross-tenant suite attempts are in `TENANCY.md` §6.

## 5. Live checks

- `POST /mcp` without a token → **401** with `WWW-Authenticate` pointing to
  `/.well-known/oauth-protected-resource/mcp` (verified with curl).
- Protected-resource metadata → 200, resource = this `/mcp`.
- Test companies (created by me through the live sign-up, 2026-12-02):
  **Alpha Traders Admin company** (Claude, shared tier, data in `neondb`) and
  **Beta Retail Admin company** (ChatGPT, dedicated tier → `HYPERDRIVE_ENTERPRISE`,
  data in `stockroom_enterprise`), each seeded with the sample data by
  `npm run tenant:setup` (250 orders each).
- Database check as `stockroom_app`: in `neondb` Alpha sees 250 orders and
  Beta 0; in `stockroom_enterprise` Beta sees 250 and Alpha 0; with no company
  set, 0 in both. Owner counts: Alpha's rows exist only in `neondb`, Beta's only
  in `stockroom_enterprise`.
- A request with a fabricated token (and an `org_id` argument naming Beta) → **401**.
- Fix found while testing: ChatGPT first connected as Alpha because the
  browser was still signed in as Alpha (normal single sign-on). The consent
  and company pages now show who is signed in and offer "Use a different
  account" (sign out, same signed request continues on `/sign-in`); covered by
  `tests/tenancy/second-account.test.ts`. Redeployed as version `c29adc2d`.
- **Claude (Alpha, shared tier)** — `claude.png`: `list_my_companies` shows only
  "Alpha Traders Admin company" (admin); its 5 newest orders (SO-2025-02xx);
  settings changed as admin from the defaults to USD / 250,000.00; Beta's order
  `WEB-20261202-A18D6946` **not found**. Asked to call `list_orders` with Beta's
  company id, Claude declined before calling the tool (the schema has no such
  field), so the screenshot shows the model's refusal, not the server's
  `-32602`; the server-side refusal is proven by the test suites.
- **ChatGPT (Beta, dedicated tier)** — `chatgpt.png`: Beta's own sales summary
  and two orders created in Beta's company (`WEB-20261202-7F1F4DD5`,
  `WEB-20261202-A18D6946`); Beta's settings still the defaults (PKR,
  `is_default: true`) after Alpha's change.
- Database confirmation (owner, read-only): both WEB orders exist only in
  `stockroom_enterprise`, owned by Beta; `neondb` has none. Alpha's saved
  settings row (USD, 250000.00) is in `neondb`; `stockroom_enterprise` has no
  settings row. So each company's queries reached its own database.
- An earlier ChatGPT attempt used customer id 1 / product id 1, which belong to
  the built-in demo company: correctly "No customer with id 1 was found".

## 6. Design decisions

- Shared schema + RLS by default; dedicated Neon database for the enterprise
  tier. For cost, the dedicated database is a second database on the same
  branch (a real deployment would use a separate Neon project).
- Tenant registry in D1 (read in the same query as the membership check), not in Neon.
- A company/user id in tool arguments is **refused**, not silently ignored.
- Settings cache entries carry their `orgId` and are ignored if it does not match.

## 7. Known limitations

- No SSO per company (optional part not done).
- `invite_member` only adds existing accounts; emails are unverified.
- Moving a company between tiers and closing a company are not automated.

## 8. Reflection

- I learned how to implement multi-tenancy with tenant isolation, shared and dedicated databases, and secure tenant-aware MCP tools.
- The most challenging part was ensuring that one tenant could never access another tenant’s data. I overcame this by implementing tenant context validation and testing cross-tenant access in both database setups.
- Next, I want to learn more about advanced MCP security, authentication, and scalable multi-tenant architecture.
