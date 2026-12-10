# Architecture — Step 18: Deploy and Test (carried forward from Step 17)

This document describes the actual architecture and enforceable boundaries of the Step 18 server.
It is used by `scripts/check-architecture.sh` in CI to block any change that crosses a defined rule.

## Boundaries

### 1. Database transactions and tenant context
- **Only module:** `src/tenant-router.ts`
- **Only function:** `dbForTenant(ctx)` / `dbForCompany(route)` opens a transaction
- **How:** Calls `withTransaction()` which sets `app.tenant_id` via `set_config('app.tenant_id', $1, true)` — **transaction-only**, the setting disappears when the function returns
- **Tools, resources and widgets must NEVER** import `pg` or call `withTransaction`, `set_config`, or any database-direct function
- **Why:** Guarantees row-level security is always active per transaction; prevents bypassing RLS

### 2. Setting database tenant configuration
- **Only module:** `src/tenant-router.ts`
- **Function:** `connectionStringFor(ctx)` returns the Hyperdrive connection string for the company's tier (shared or dedicated)
- **Only code that calls `set_config('app.tenant_id', ...)`:** `src/db.ts` `withTransaction()`
- **Why:** The tenant router is the single entry point that decides which company's database to use; no other module decides the database binding

### 3. KV key building
- **Only module:** `src/tenant.ts`
- **Functions:** `tenantKey(ctx, ...parts)` → `org:${orgId}:${parts.join(":")}`
- **Function:** `tenantObjectName(ctx, scope)` → `org:${orgId}` (company-wide) or `org:${orgId}:user:${userId}` (per-user)
- **Tools, resources and widgets must NEVER** build KV keys using orgId or userId from tool arguments
- **Why:** KV keys are always scoped to the authenticated company; using IDs from tool args would allow cross-tenant key construction

### 4. Durable Object name building
- **Only module:** `src/tenant.ts`
- **Function:** `tenantObjectName(ctx, scope)` — uses verified orgId from auth token
- **Never:** Accept orgId or userId as tool input arguments
- **Why:** Durable Object names are derived from verified identity; accepting them from arguments would allow handle hijacking

### 5. Reading environment secrets
- **Allowed modules:** Any module that receives `env` as a parameter (typical Cloudflare Workers pattern)
- **Specifically:** `src/index.ts` receives the `env` binding; `src/auth.ts` reads `env.AUTH_DB`, `env.BETTER_AUTH_SECRET`
- **Never:** Hard-code secrets in source code; never log secrets, tokens, or connection strings
- **Why:** Secrets must come from the runtime binding, never from code or tool arguments

### 6. Folder import restrictions
- **`src/` may import:** from `src/`, `test/`, `tests/`, and config files (wrangler.jsonc, vitest.config.ts)
- **`src/` must NOT import:** from `node_modules` directly for database drivers (pg, neon, etc.), or from other step folders
- **`test/` and `tests/` may import:** anything needed for test fixtures, but integration tests must use the Vitest plugin bindings, not direct driver calls
- **`scripts/` may import:** other scripts in the same step folder, but must not import `pg` or database drivers

### 7. No user/company identity from tool arguments
- **Rule:** No tool input schema may contain `org_id`, `user_id`, `company`, `tenant`, or similar fields
- **Enforcement:** `src/identity.ts` `findTenantArgumentInRpc()` rejects any such field in the RPC arguments
- **Why:** Company and user identity must come from the verified JWT token, never from caller-supplied data. Accepting them from arguments would break tenant isolation.

### 8. Safe boundaries for background processing
- **Queues:** Every message carries a `TenantEnvelope` `{ orgId, userId, requestId }`; the consumer re-checks authority in D1 before delivering
- **Workflows:** Each run re-checks tenant authority in D1 before publishing; runs under service identity with least scope if no person behind it
- **Events:** Same authority re-check pattern — read message, authorize, claim, deliver, re-authorize before publish
- **Tasks:** Same pattern — re-check membership/role at time of consequential action

### 9. Tool schema boundaries
- **All tool input schemas** must be validated with Zod
- **No tool schema** may pass `orgId` or `userId` as a schema property that the caller provides
- **The `identity.ts` gate** runs before any tool handler; any tool argument containing an identity field is rejected at the `/mcp` level

## Architecture Check Script

`scripts/check-architecture.sh` searches the source code for each rule and fails if the pattern is found outside the allowed modules. It is intended to run in CI on every push.

### Required deliberate negative test
1. Save the clean version of the relevant file.
2. Temporarily introduce a direct database-driver import in a tool module that violates an architecture rule.
3. Run `scripts/check-architecture.sh`.
4. Capture the actual non-zero failure output showing the violated rule, file and line.
5. Restore the exact original file.
6. Run the check again and confirm it passes.
7. Put the actual deliberate-failure output in `NOTES.md`.

### How the check works
The script uses `grep`/`rg` to search source files for patterns that would violate architecture rules. It checks:
- No `pg` import in `src/` tool modules (except in `db.ts`, `tenant-router.ts`, and test helpers)
- No `set_config` call outside `src/db.ts`
- No KV key construction outside `src/tenant.ts`
- No Durable Object name construction outside `src/tenant.ts`
- No `org_id` or `user_id` in tool input schemas (checked via grep for patterns in `src/*tools.ts`)
- Architecture rules documented in `ARCHITECTURE.md` are searchable and enforceable

### Known limitations
- The check cannot detect logical flaws in query design or RLS policy correctness
- The check cannot detect if a tool's outputSchema leaks sensitive data
- The check uses text patterns and may produce false positives/negatives on complex code
- The check does not cover widget UI code (widgets/ folder) for database import violations
- The check cannot verify runtime behaviour; it only searches source code patterns

## Billing boundaries (Step 20)

These rules are enforced by tests in `tests/billing/`. `scripts/check-architecture.sh` was not changed.

1. **The gate runs before every tool.** `src/identity.ts` calls `enforcePlan` after the company is verified and routable, so no tool handler decides whether a call has been paid for. `get_my_plan` and `upgrade_plan` are not counted. If the plan cannot be read, the call is refused.
2. **One meter per company.** `UsageMeter` is a Durable Object named `org:<orgId>` by `tenantObjectName(ctx, "company")`. It checks and counts in one step, so concurrent calls cannot pass the limit. A refused call is not counted.
3. **The plan lives in Neon.** `src/billing/neon-store.ts` is the only billing SQL, and it reaches the database through `src/tenant-router.ts` under forced row-level security.
4. **Only a verified webhook changes a plan.** `/stripe/webhook` checks the signature on the raw body, then finds the company from the stored Checkout session or subscription, never from metadata. The lookup is a narrow `SECURITY DEFINER` function that returns only a company id. Each event id is applied once, and an older event cannot undo a newer one.
5. **Payment stays outside the chat.** `upgrade_plan` returns a Stripe Checkout link (URL-mode elicitation, or a plain link). No tool, widget or form accepts card details.
6. **Costly work is confirmed.** A large bulk import uses the Step 16 sealed confirmation, bound to company, user, tool, arguments and expiry, and each confirmation works once.
7. **Queued work re-checks the plan.** The import consumer and the report Workflow stop if the company's paid plan was cancelled after the work was queued.
