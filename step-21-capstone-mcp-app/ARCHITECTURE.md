# ARCHITECTURE.md: Stockroom Inventory

The rules below are enforced by `npm run test:architecture` (`scripts/check-architecture.mjs`). Change a rule here and the code it governs in separate changes, never together.

## Request path

```mermaid
flowchart LR
  Client[Claude or ChatGPT] -->|bearer token| Mcp["/mcp (src/index.ts)"]
  Mcp --> Id[identity.ts: verify token, resolve company and role from D1]
  Id --> Srv[server.ts: create the MCP server for this caller]
  Srv --> Tools[inventory/tools.ts: 16 tools]
  Srv --> Res[inventory/resources.ts and skills/]
  Tools --> Repo[inventory/repo.ts: SQL constants and functions]
  Repo --> Db[db.ts: one transaction, set_config for the company]
  Db --> Neon[(Neon: public tables, forced RLS)]
  Id --> Auth[(D1: members and roles)]
```

## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Routes: `/mcp` (protected), sign-in, consent, company chooser, discovery. Builds the handler once at module level |
| `src/identity.ts` | Verifies the token (`requireMcpAuth`), resolves the caller's company and role from D1 on every request, refuses tenant arguments |
| `src/tenant.ts` | `TenantContext` (company, user, role, request id). Only place that reads membership |
| `src/db.ts` | The only module that opens connections and transactions, and the only one that sets the company |
| `src/inventory/repo.ts` | Every SQL statement for the business tables, as fixed constants with numbered parameters, and the functions that run them |
| `src/inventory/rules.ts` | Pure rules: stock status, movement signs, purchase-order transitions, reorder proposals, paging. No I/O |
| `src/inventory/schemas.ts` | Zod 4 schemas: every tool input and output, the widget data, and the playbook |
| `src/inventory/tools.ts` | The 16 tools. Checks the role, asks for confirmation when needed, calls repo, shapes the answer |
| `src/inventory/resources.ts` | Two resources and two prompts. Contain no company data |
| `src/skills/` | The shared skill (`weekly-reorder-review`) and the company's own playbook skill, from the caller's company only |
| `src/confirmations.ts` | Sealed, expiring confirmation state (HMAC) and the two-call fallback |
| `src/audit.ts` | One audit line per tool call: user, tool, time, outcome. No arguments |
| `src/ui/widgets.ts` | Registers the four screens as `ui://stockroom-inventory/*` |
| `widgets/` | React screens (stock table, reorder form, purchase-order card, KPI dashboard). They import the schemas only |
| `db/migrations/` | Neon schema, the purchase-order sequence, forced RLS and the connector role's grants (no DELETE anywhere) |
| `migrations/` | D1 schema for Better Auth only |

## Rules

1. **One door to the database.** Only `src/db.ts` imports the driver (`pg`), opens a transaction or sets `app.tenant_id`.
2. **Tools receive the database; they never open it.** Tools, resources, skills and widgets may import from the database module only `toSafeError`. They receive a `TenantDb` as a parameter.
3. **SQL lives in one place.** Business SQL (`public.` tables) is only in `src/inventory/repo.ts`. D1 membership SQL is only in `src/auth.ts` and `src/tenant.ts`.
4. **Widgets render data.** A widget imports only `src/inventory/schemas.ts` from the server and never reads configuration or secrets.
5. **Tenant identity never comes from the caller's input.** No tool input names a company, tenant, user or role identifier. The tools file is checked for this.

## Data model (summary)

- Every business row has `org_id`. Row-level security allows a row only when `org_id = current_setting('app.tenant_id')`.
- Stock on hand is the sum of `stock_movements` for a product (no stored balance to drift).
- Purchase orders move through `draft` → `submitted` → `received`, or `cancelled`. A received quantity cannot exceed the ordered quantity. A line's product must belong to the order's supplier (a trigger checks this).
- Purchase-order numbers come from `public.purchase_order_number_seq`.
- Composite foreign keys `(org_id, id)` stop a row from one company pointing at another company's row.

## Concurrency

A stock change takes a transaction-scoped advisory lock for its company and product (`pg_advisory_xact_lock`) before it reads the stock sum and writes the movement. The lock needs no table UPDATE privilege; the connector role has none on products. A receipt locks the order before it books stock.

## Decisions and their reasons

- **Shared tables with forced RLS, no per-company database.** One schema for every company keeps migrations single. Enterprise tiers (dedicated databases) were not chosen for this capstone.
- **Staff and Manager map to Better Auth's member and admin roles.** The role is read per request, so a demotion applies at the next call.
- **`createMcpHandler` (stateless) instead of the deprecated `McpAgent` class.**
- **Skills over MCP plus a plain tool fallback.** Clients without skills call `run_weekly_reorder_review`, which applies the same rules.

## Not in this capstone

Queues, Durable Objects, Workflows, Tasks, Events, search by meaning, billing and directory listing are not used. Their omission reasons are in NOTES.md. Because no key, object, message, run or event is created, the tenant rules for those categories are NOT APPLICABLE; the business rows, playbook settings, membership and audit lines that this build does use are all tenant-scoped.

## Recovery codes (added 2026-12-10)

- `src/recovery.ts` is a Better Auth plugin. Its two endpoints are `/api/auth/recovery/generate-codes` (needs a session) and `/api/auth/recovery/use-code` (email and code, no session).
- It reads and writes only its own tables (`recovery_code`, `recovery_attempt`) in D1. It never reads or writes `member`, and it never sets a tenant or touches Neon.
- The user is found by email for recovery and from the session for generating codes. No company or user id is accepted from a request body, which keeps the tenant rule in this file.
- The architecture check (`npm run test:architecture`) passes with this module.
