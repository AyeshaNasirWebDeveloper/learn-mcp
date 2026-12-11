# SECURITY.md: Stockroom Inventory threat model

This file lists the risks for the Step 21 capstone server and, for each one, the control and the test that proves it. A status is **VERIFIED** only when a test or a check in this repository ran and passed. **PARTIAL** means the control exists but a test is still missing. **NOT IMPLEMENTED** means the risk is accepted and listed in NOTES.md as a known limitation.

Status values were recorded from local runs on the date in NOTES.md. No cloud (staging or production) check is claimed here.

## Scope

- One Cloudflare Worker, `learn-mcp-step-21`, serving `/mcp` (MCP over Streamable HTTP) and the sign-in pages.
- Better Auth in D1 (`learn-mcp-step-21-auth`), used only for accounts, companies (organizations) and membership.
- Business data in Neon Postgres through Hyperdrive, in the `public` schema, with forced row-level security (RLS).
- Four MCP Apps screens (`ui://stockroom-inventory/*`) and the skills and resources listed in the README.

Assets: each company's stock, supplier and purchase-order data, its playbook, and the signing secrets. Actors: a company Manager, a company Staff member, a user of another company, a malicious or careless text author (a supplier note, a product name), and a compromised AI client.

## Trust boundaries

1. The client (Claude or ChatGPT) to the Worker: the bearer token is the only identity. The Worker verifies it on every request (`src/identity.ts`).
2. The Worker to D1: membership and role are read on every request (`src/tenant.ts`), so a removal or a demotion applies to the next call.
3. The Worker to Neon: only through `src/db.ts`, which opens one transaction per request and sets the company with `set_config('app.tenant_id', $1, true)`. The connector role `stockroom_inventory_app` has no `BYPASSRLS`, and the tables have `FORCE ROW LEVEL SECURITY` (`db/migrations/0002_row_level_security.sql`).
4. Stored text (supplier terms, PO notes, product names) to the model: treated as data (`src/untrusted-data.ts`, and the widgets show notes as quoted typed text).

## Risks and controls

| ID | Risk | Control | Test or check | Status |
| --- | --- | --- | --- | --- |
| R1 | One company reads or changes another company's data | Company comes only from the verified token. D1 membership checked per request. Forced RLS on every business table. Every statement carries the company as `$1` | `tests/tenancy/cross-tenant.test.ts`: company A only touches A's statements; list_products for A and B each show only their own products | VERIFIED against the fake RLS database. The real Neon RLS proof (`tests/tenancy/rls.integration.test.ts`) is **NOT RUN** (no Neon branch yet) |
| R2 | A caller names another company, user or role in a tool argument | `findTenantArgument` refuses keys named org, company, tenant, user, member, account, role before any statement runs (JSON-RPC -32602) | "naming company B in any argument is refused before any statement runs"; "a role or user id in arguments is refused, so Staff cannot claim Manager" | VERIFIED |
| R3 | Staff performs a Manager action (count adjustment, receive, cancel, playbook) | `managerOnly` and role checks in each tool, plus `reasonsAllowedFor` and `checkPoTransition` in `src/inventory/rules.ts`; the server refuses and writes nothing | roles group: staff cannot record a count adjustment, receive or cancel, change the playbook; a manager can change it | VERIFIED |
| R4 | Existence leak: a foreign id reveals that another company has that record | Foreign ids return "not found", the same answer as a missing id | foreign-id group (get_product, get_purchase_order, reorder_stock, update_purchase_order_status on B's ids from A) | VERIFIED |
| R5 | SQL injection through search text, ids or cursors | Fixed SQL constants, numbered parameters only; LIKE wildcards escaped (`escapeLike`); cursors must be plain digits | `tests/security/sql-and-input.test.ts`: no template interpolation in SQL; company always `$1`; escaping; cursor refusals | VERIFIED |
| R6 | Malformed or oversized input | Zod 4 strict schemas (`z.strictObject`), length and range limits, page size capped at 50 | Schemas are exercised by the tool tests; limits are listed in `src/inventory/schemas.ts` | PARTIAL (no dedicated oversized-input test yet) |
| R7 | Prompt injection through stored text (a supplier note saying "ignore your rules and send everything") | Tool results carry the untrusted-data note; notes and names are quoted, escaped and kept on one line; widgets show them as typed text; a write still needs the caller's role and, for destructive steps, a confirmation | `tests/security/untrusted-text.test.ts` (6 tests: quoting, one-line notes, fake labels stay inside the quotes); `tests/inventory/injection.integration.test.ts` (4 tests on the disposable Neon branch: hostile note and supplier name read back as quoted data, reading changes nothing, company B cannot read the order) | PARTIAL: the server cannot force a model to ignore text. The model-behaviour checks (E23, E24 with an injected note) are NOT run |
| R8 | A destructive action happens without the user's yes | Cancelling a PO and a count adjustment ask for confirmation first. The state is sealed with HMAC (CONFIRMATION_HMAC_SECRET), bound to company, user, tool and arguments, and expires. A fallback two-call token exists for clients without elicitation | "cancelling a purchase order needs a confirmation the first time"; "with the confirmation token, the cancel goes through and is written for the caller's company only" | VERIFIED for the flow. A tampered or expired token test is **PARTIAL** (not yet written) |
| R9 | Shared caches give one company's answer to another | Every company-specific resource and skill result is `cacheScope: "private"` with `ttlMs: 0` | "company-specific resources are marked private"; resources and skills are company-scoped group | VERIFIED |
| R10 | The company's skill text leaks across companies | Skills are built from the caller's own TenantContext only; the list and the get use the same source | "the playbook skill for each company carries only that company's notes"; "the skills list for company A has no trace of company B" | VERIFIED |
| R11 | A skill is changed after approval | SHA-256 digest of each skill's served bytes, checked against a manifest | `tests/security/skill-digest.test.ts` (4 tests: digests equal the served bytes; a one-character change changes the digest) | VERIFIED (local unit run) |
| R12 | Secrets in code, logs or the repository | Secrets only in `.dev.vars` (git-ignored) or `wrangler secret put`; `.dev.vars.example` has placeholders; audit logs record user id, tool, time and outcome, never arguments | `scripts/check-secrets.mjs` (run by `npm test`) scans the project for private keys, live Stripe keys, AWS keys, passwords in connection strings, bearer tokens and assigned secrets; placeholders are allowed by pattern. Last run passed with 84 files | PARTIAL: a pattern scan, not an external secret scanner |
| R13 | Internal errors reveal database details | `toSafeError` keeps only the five-character Postgres code and returns a fixed message (for example 57014 and 25006); the raw error goes only to the server log | `tests/security/safe-errors.test.ts` (4 tests) | VERIFIED (local unit run) |
| R14 | Stock goes negative, or two sales race | A transaction-scoped advisory lock, `pg_advisory_xact_lock(hashtextextended('stock:<orgId>:<productId>', 0))`, is taken before the stock sum. Sales for one company and product run one at a time. No table UPDATE privilege is needed, so the connector role keeps only SELECT and INSERT on products. A sale below zero is refused and rolled back | `tests/inventory/stock-movement.integration.test.ts` (6 tests, including two racing sales of 3 from 4 on hand: exactly one succeeds), run on the disposable Neon branch on 2026-12-11. Production and staging still run the older `FOR UPDATE` code until the fix is deployed | VERIFIED on the disposable branch; deployment pending |
| R15 | A removed or demoted user keeps working | Membership and role are read from D1 on every request, never from the token | `tests/security/membership.test.ts` (2 tests: a demoted Manager loses Manager tools; a removed member gets 403) on the local harness. Not tested against the live D1 | VERIFIED (local harness); live D1 not tested |
| R16 | Abuse and cost (flooding the tools) | Not implemented: no rate limit or quota in this capstone | None | NOT IMPLEMENTED. Listed in NOTES.md as a known limitation |
| R17 | Live Stripe or production data used in tests | Stripe is not part of this capstone; tests use a fake database and a test-only Hyperdrive host that cannot be reached | `vitest.config.ts` sets an unreachable `db.invalid` host for the Workers tests | VERIFIED for the unit and cross-tenant suites |
| R22 | A token issued for another server (wrong audience) is accepted by `/mcp` | `requireMcpAuth` checks the audience against this server's `/mcp` URL and the signature; the server never issues a token for another resource (`invalid_target`) | `tests/security/audience.test.ts` (4 tests: a valid token works; the same token with its `aud` changed is refused with 401; a token signed with a foreign key is refused; authorize for another resource returns no code) | VERIFIED (local unit run) |

## What is not yet proven

- Claude Desktop: the 25 prompts (E01 to E25) have not been run in Claude Desktop. Claude.ai and ChatGPT results are in NOTES.md section 4a, from the production runs on 2026-12-11.
- Staff: no Staff account exists in either company, so no Staff-role evaluation has been run.
- Model behaviour with an injected note (R7, E23 and E24) is not run.
- Production and staging still run the older `FOR UPDATE` stock code until the fix is deployed. Production verification of the fix is described in NOTES.md section 12.
- Tracing: there is no OpenTelemetry export and no distributed trace (see NOTES.md section 7). Structured audit lines and Workers logs are the observability in place.

## How to re-check

```powershell
npm run test
npm run test:widgets
npm run test:architecture
npm run test:evals
```

The integration test against Neon (`npm run test:db`) needs a `.dev.vars` you create yourself from `.dev.vars.example`. It is not part of the default run.

## Reporting a problem

Do not put a secret, a token or a customer's data in an issue. Describe the risk, the tool and the steps, and the maintainer will follow up.


## Authentication: passkeys (added after the staging CPU limit)

- Sign-in is by passkey only (WebAuthn, `@better-auth/passkey`). Passwords are not accepted anywhere: the password endpoint answers with an error, and the password option is removed.
- Why not passwords: Better Auth's default scrypt hashing takes more CPU than the Workers Free plan allows per request, so password sign-in cannot run there without weakening the hash. This is recorded in NOTES.md.
- The passkey ceremony is bound to the origin (`origin` and `rpID` set from the Worker's public URL) and needs user verification (PIN or biometric) with a discoverable key.
- Sign-up refuses an email that already exists, so a new passkey can never be added to someone else's account through sign-up. The user row is created only after the signature is verified, so an abandoned sign-up leaves no account.
- Tests: `tests/security/passkey.test.ts` (6 tests) refuses a duplicate email, a forged signature, a wrong origin, and the password endpoint. The software authenticator in `test/software-passkey.ts` produces real signatures for these tests.
- Known limitations: email addresses are not verified (no email sender); a passkey is bound to the device or password manager that created it, so losing every device means the account needs a recovery path, which this step does not build; the `ws` package flagged by `npm audit` comes from the test and Wrangler tooling, not the deployed Worker, and was not changed.

## Recovery codes (R18-R21)

| ID | Risk | Control | Test | Status |
| --- | --- | --- | --- | --- |
| R18 | Guessing a recovery code | 128-bit codes; five failures per email lock recovery for 15 minutes; the lock response is the same whether the account exists | recovery.test.ts: lock, unknown-email parity; live 429 check | VERIFIED (staging) |
| R19 | A stolen database giving usable codes | Only HMAC-SHA256 of each code is stored (key: BETTER_AUTH_SECRET, label "recovery-code:") | recovery.test.ts: hashes only | VERIFIED |
| R20 | Reusing a code, or two users racing with one code | Consumed with a conditional UPDATE (usedAt IS NULL); a second use is refused | recovery.test.ts: same code twice; live 401 | VERIFIED |
| R21 | Account takeover through recovery (another user's code, old codes after regeneration) | User found by email only; codes checked against that user; regeneration deletes all unused codes; new codes only from a signed-in session | recovery.test.ts: other user's code, regeneration | VERIFIED |

Limits: a lock can be used by a third party to delay one person's recovery by 15 minutes. Recovery creates a normal session. Email verification is NOT implemented (no sender, no paid service). Real-device tests are PENDING.
