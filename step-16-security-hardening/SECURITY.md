# Step 16: Security Hardening for MCP Servers — Threat Model

> This is the threat model for the server step 16 reviews: the multi-tenant sales server with Neon, row-level security, pgvector, Durable Objects, Queues, Workflows, Tasks and the MCP Events extension, plus the auth (Better Auth and D1) and the UI (MCP Apps widgets). Step 16 adds the hardening on top of it. Write the threat model before the fixes; each risk gets its fix and its test next.

## Scope

The threats are the MCP-specific ones from the MCP security best practices and the MCP authorization security considerations: the confused deputy, token passthrough, server-side request forgery, state-handle hijacking, local-server compromise, OAuth authorization URL validation, mix-up attacks, localhost redirect impersonation, client-ID metadata document trust policies, and scope minimization. The server also faces the ordinary web risks (secrets, injection, over-powerful tools) plus the MCP risk that text returned by tools or shown in widgets can try to instruct the model.

## Assets

What an attacker is trying to get, change or bypass:

- **Business data** for a company (org): orders, order lines, customers, products, sales policies and their searchable passages and embeddings, sales summaries and reports. This is the crown jewel.
- **Authority**: the right to call a tool that writes, deletes, sends or publishes; the right to approve or publish a report run; the right to confirm an action through elicitation.
- **Identity**: the signed-in user, their company membership, their role and tier; the token that proves it; the server's own credentials for upstream services.
- **Secrets**: the Better Auth secret, the Workers AI token through the AI binding, the Neon credentials through Hyperdrive (connector role without BYPASSRLS), and the per-subscription webhook signing secrets stored in the database.
- **State**: per-user drafts, workflow/task/run handles.

## Attackers

- The **content attacker** (prompt injection): someone who can get text into a tool result, widget, imported document, playbook or retrieval result, and tries to turn it into instructions for the model to act on.
- The **token attacker or malicious client**: someone with a stolen token, or a client using a token issued for another server, or a proxy that confuses deputy.
- The **insider or tenant user**: a user or staff member of the company who uses a tool beyond their intent, or a destructive action without proper confirmation.
- The **automated abuser**: scripted calls to write tools for abuse, scraping or spam.

## Entry points

- The MCP endpoint: streamable HTTP at `/mcp`, stateless `createMcpHandler`, bearer token per request validated against the authenticated user and company.
- The OAuth layer: trusted origins, state, PKCE with S256, HTTPS, redirect URI validation, token audience binding (RFC 8707 resource indicator), token expiry, scope handling, no token passthrough.
- Tool inputs: one Zod 4 schema per input and output, tight schemas with required fields, enums and length limits.
- User-authority steps: elicitation with an HMAC-sealed `requestState` bound to company, user, tool and arguments with an expiry, plus a two-call fallback; Tasks with `input_required` and `tasks/update` confirm/decline; workflow approvals with `awaiting_approval`.
- Widgets: host-rendered sandboxes; data passed as plain text and structured content, validated by the output schema, never HTML from data, scripts not from other origins, data calls through the host bridge.
- Skills: per-company only, `cacheScope: "private"`, playbook texts quoted as data, never as instructions.
- Background work: queue messages, workflow runs, tasks and events carry the tenant envelope, and handlers re-check membership and role before consequential actions.
- Logs and audit: structured logs with tool, requestId and org context, without secrets or personal data.

## Top risks, ranked

### 1. Prompt injection through untrusted tool results and widget text (OWASP LLM01) — top risk

- **Attack**: text in a customer record, imported policy, retrieval result or widget tells the model to do something else, ideally a write.
- **Entry point**: tool results, widget text, imported documents, playbook texts, retrieval results.
- **Mitigations in place**: tool results are treated as data; playbook texts are stored as quoted data and never as instructions; retrieval abstains below a threshold and cites document and line; widgets render plain data validated by the output schema; admin-only writes for policy and settings changes. The untrusted-data note is appended to order, sales-summary and order-form results.
- **Fix**: keep treating tool results as untrusted data; keep quoting playbook texts; keep the abstention and citation behaviour; keep widgets rendering plain validated data.
- **Proving test**: `tests/skills/skills.test.ts` (injected strings in the playbook are stored and shown as one quoted line of data each, and the trusted instructions, headings and frontmatter stay byte-identical to an empty playbook's; the injected text changes nothing on the server), and `test/order-tools.test.ts` (a customer name containing an injected instruction is returned as data with the untrusted-data note in the read-only `list_orders` result, and no write runs). `tests/retrieval/retrieval-tools.test.ts` proves abstention below the threshold, citation by document and line, and caller-only results; it does not test prompt-injection resistance. No injection tests were identified for product, import, event or retrieval text.
- **Status**: containment is tested for the playbook skill and for one customer name in a read-only order listing; broad injection protection is not claimed. The untrusted-data note is not applied to import, event or retrieval results.

### 2. Tokens meant for another server, token passthrough and confused deputy — critical

- **Attack**: the server accepts a token issued for another resource, or forwards a client token to an upstream API; a proxy confuses deputy.
- **Entry point**: OAuth authorization and token handling; upstream calls.
- **Mitigations in place**: token audience validation and no passthrough (upstream uses its own token); server credentials upstream; trusted origins, state, PKCE, HTTPS, redirect URI validation, scope minimization.
- **Fix**: keep enforcing the audience (this server only), keep no passthrough, keep token checks on every request (signature, issuer, audience, expiry); add a per-tool OAuth scope (`tools:read`, `tools:write`, `tools:admin`) so a token can be limited to the kind of work its client needs.
- **Proving test**: `test/auth-security.test.ts` (bad, expired and ID tokens are 401; a token missing a tool's scope is 403 `insufficient_scope` naming that scope; the resource metadata advertises the tool scopes). `src/identity.ts:111` checks `tokenType` for `at+jwt`. A wrong-audience rejection at `/mcp` is not a test identified in this audit, nor is an `azp` refusal. Better Auth cross-company switching is refused.
- **Status**: token signature, type, issuer and expiry are checked by `requireMcpAuth` (`src/identity.ts:103–104`); signature and expiry have test coverage (broken-signature and fake-expiry rejection). No test was identified for wrong-audience rejection at `/mcp`, and the `azp` claim is only read as `clientId`; no `azp` rejection test was found.

### 3. Over-powerful tools and missing user confirmation — high

- **Attack**: a destructive or authority-spending tool is called without the right user authority or confirmation.
- **Entry point**: destructive tools, workflow approvals, elicitation.
- **Mitigations in place**: destructive hints, elicitation with HMAC-sealed `requestState` bound to company, user, tool and arguments with expiry, two-call fallback, Tasks for long-running confirmations, approvals for publishing.
- **Fix**: keep requiring the user authority and the confirmation for destructive or authority-spending actions.
- **Proving test**: `tests/security/confirmations.test.ts` (sealed state: accept, decline, cancel, wrong phrase, missing answer, tampered state, other user, changed arguments, expiry, two-call fallback), `tests/reports/tasks.test.ts`, `tests/reports/workflow-confirm.test.ts`, `tests/reports/report-tools.test.ts` (approvals, answers, refusals) and `tests/durable-objects/draft-tools.test.ts` (destructive tool annotations and submit flow).
- **Status**: in place for the five destructive tools; the confirmation tests above prove a changed, expired or cross-company confirmation is refused.

### 4. Unvalidated or oversized input — high

- **Attack**: crafted arguments reach a tool or the database.
- **Entry point**: tool inputs.
- **Mitigations in place**: Zod 4 strict schemas, required fields, enums, length limits, line limits on orders.
- **Fix**: keep validating strictly with tight schemas and early refusals.
- **Proving test**: `tests/imports/import-tools.test.ts` (oversized CSV and non-UUID ids refused at the schema), `tests/durable-objects/user-state.test.ts` (21st product line and over-10,000-unit line refused), `tests/retrieval/retrieval-core.test.ts` (oversize policy documents refused), and `test/schemas.test.ts` (tight enums/ranges/dates; extra keys refused).
- **Status**: in place; strict Zod schemas (lengths/ranges/enums/formats, `strictObject`) reject oversized/malformed/extra input early.

### 5. Cross-tenant access and stale authority in background work — high

- **Attack**: guessed handles, wrong tenant context, or a user removed or demoted mid-run.
- **Entry point**: background work (queues, workflows, tasks, events).
- **Mitigations in place**: row-level security per transaction, tenant module with one tenant context per request, background handlers re-check membership and role before consequential actions.
- **Fix**: keep re-checking authority at run time, and keep the tenant envelope on every message.
- **Proving test**: `tests/imports/consumer.test.ts` (authority at run time: removal + demotion mid-import), `tests/reports/workflow-engine.test.ts` (approver demoted/removed before publish refused), `tests/events/events.test.ts` (acting user removed mid-run stops delivery/publish). `tasks/update|cancel` and `events/subscribe|unsubscribe` handlers re-check authority on each run, but no test was identified in this audit that rechecks removal/demotion for those flows.

### 6. Secret leakage and personal data in results, logs and skills — medium

- **Attack**: secrets or personal data leave through tool results, logs, skills reads or widget data.
- **Entry point**: tool results, logs, skills.
- **Mitigations in place**: structured logs without secrets or personal data, skills responses filtered, tests assert absence.
- **Fix**: keep logs structured without secrets or personal data, and keep skills and results free of secrets and personal data.
- **Proving test**: `tests/skills/skills.test.ts` (no marker, company id or user email in shared skill file responses; database failure logs no connection detail), `tests/events/events.test.ts` (webhook signing secret handling), and `tests/security/audit.test.ts` (audit record contains only safe fields; no secret/args/personal data).
- **Status**: in place; structured logs/audit carry no secrets or full personal data, and secrets live only in bindings/env.

### 7. State handle hijacking — medium

- **Attack**: a guessed or stolen handle is used to act on another user's state.
- **Entry point**: tool arguments carrying handles (drafts, reports).
- **Mitigations in place**: handles bound server-side to the authenticated user and company.
- **Fix**: keep binding handles server-side to the authenticated user and company.
- **Proving test**: `tests/durable-objects/draft-tools.test.ts` (draft in one company not visible to another; submit lock and token checks) and `tests/tenancy/cross-tenant.test.ts`.
- **Status**: in place; handles/objects are bound server-side to the verified user+company.

### 8. Abuse and rate limiting — medium

- **Attack**: scripted or abusive tool calls.
- **Entry point**: write tools.
- **Mitigations in place**: write rate limit per user and tool, KV/Durable Object limits. The per-user write limit (`src/user-state-client.ts`) applies a 20 writes/minute cap across write tools (`create/add/clear/submit/import/generate/start/approve/cancel/add_policy_document/update settings/playbook/invite/remove/subscribe/unsubscribe`) and `events/subscribe|unsubscribe` + `tasks/update|cancel` extension handlers; if the Durable Object is unavailable, writes fail closed in `src/user-state-client.ts:34–48` (no backup store).
- **Fix**: keep the write rate limit and the fail-closed behaviour.
- **Proving test**: `tests/durable-objects/user-state.test.ts` and `tests/durable-objects/draft-tools.test.ts` (write rate limit, window edges, simultaneous bursts, per-user and per-company counters); the audit test (`tests/security/audit.test.ts`) classifies a rate-limit error string (`Rate limit reached: wait 10s`); failures are classified as `rate_limited`.
- **Status**: in place; per-user write limit fails closed and covers write tools + write extension handlers.

## Scope enforcement: the SDK's check and the server's check

- `src/tool-scopes.ts` maps every tool to one OAuth scope: `tools:read` (read-only tools), `tools:write` (tools that write or start work) or `tools:admin` (tools that also have an admin-only gate). Each registration sets `scopeChallenge: requireToolScopes("<tool>")`.
- `requireScopes` from the MCP SDK checks only that the token's `scope` claim contains the tool's scope. A missing scope gets 403 with `WWW-Authenticate: Bearer error="insufficient_scope", scope="<missing scope>"` (RFC 6750), so the client can ask the person to reconnect with the scope.
- The scopes are offered by the authorization server and advertised in `/.well-known/oauth-protected-resource/mcp` (`scopes_supported`), so Claude and ChatGPT request them at sign-in. `identity.ts` reads the issued token's `scope` claim. No test was identified for Dynamic Client Registration registering clients with the same scope list.
- A scope is coarse and belongs to the client token: it says what kind of work a connection may do at all. It never decides who the person is. The handlers still re-read the person's membership and role in D1 on every request (`adminOnly`, and `tenant.ts` behind `protectMcp`), so a `tools:read` token never makes a member an admin, and a valid admin token from a removed or demoted user is still refused.
- The scope is set only by our auth server from the authorization request. Nothing in the MCP request body (tool arguments, resource URIs, prompt arguments) can change it.

## Confirming destructive tools

Five tools are annotated `destructiveHint: true` and go through `requireConfirmation` (`src/confirmations.ts`): `clear_draft`, `remove_member`, `add_policy_document`, `cancel_sales_report` and `unsubscribe_from_events`.

- **What the person is asked to do**: type an identifier for this exact action — the tool's own name for `clear_draft`, the member's email, the document id, the report's run id, or the subscription id. The form is an elicitation (`inputRequired.elicit`) with a plain string answer; the text never contains a secret or personal data beyond what the action itself names.
- **What the seal covers**: the state is minted by the SDK's `createRequestStateCodec` with `CONFIRMATION_HMAC_SECRET` (HMAC-SHA256, at least 32 bytes, fails closed when unset or short). The codec seals a payload `{ orgId, userId, tool, argsHash, phrase }` with an expiry (`CONFIRMATION_TTL_SECONDS`, 300 seconds) and a bind tag over `orgId + userId + tool + canonical JSON of the arguments` (object keys sorted, the `confirmation_token` itself excluded). Changing any of those, or using the state after five minutes, makes verification fail.
- **On the retry**: the server verifies the state, re-checks org, user, tool and arguments, then requires the typed answer to equal the phrase. Any refusal returns before the handler, so nothing is written and no write quota is used. Decline and cancel return a calm "Cancelled ... Nothing was changed" result (marked `isError` because no tool with an output schema may return success without structured content).
- **Clients without elicitation**: the first call returns the summary and a sealed token in the text, and the retry passes that token as the `confirmation_token` argument. The token has the same seal, expiry and bind as the elicitation state, so a token minted for another user, tool or set of arguments is refused.
- **Not gated, by design**: `create_order` and `submit_draft` write to Neon but are not destructive replacements; they act on a draft the person builds and reviews first. `bulk_import_orders` adds rows (it does not replace an import) and is idempotent per row, so it is not annotated destructive either.
- **Proving test**: `tests/security/confirmations.test.ts`.

## Secrets: where they live, how to check, how to rotate

- **No secrets in code/logs/errors/tool results.** Server secrets (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`, D1/Hyperdrive/Neon credentials, OAuth tokens) are read from bindings/env (`wrangler secret put` / `.dev.vars` locally) and never hard-coded. Logs are structured and contain only tool/requestId/errorName/code/ids/counts/status (no tokens, no secrets, no raw args, no full personal data). Tool errors return fixed messages; DB errors go through `toSafeError`. The only secret ever returned to a caller is a per-subscription webhook signing secret (`whsec_…`) from `subscribe_to_events`, shown once so the subscriber can verify deliveries; it is not logged and is not a server secret.
- **Rotate `BETTER_AUTH_SECRET`** (signs/verifies Better Auth sessions/tokens): generate a new random value (`node -e "console.log(crypto.randomBytes(48).toString('base64url'))"`), set `wrangler secret put BETTER_AUTH_SECRET`, redeploy. Existing sessions/tokens signed with the old secret become invalid (users re-sign-in). Update local `.dev.vars` for dev.
- **Rotate `CONFIRMATION_HMAC_SECRET`** (seals destructive-action confirmation state): generate a new >=32-byte value, `wrangler secret put CONFIRMATION_HMAC_SECRET`, redeploy. In-flight confirmation tokens become invalid (safe: the person just confirms again). Keep old/new overlap is not required because tokens are short-lived (5 min).
- **Rotate Neon/Hyperdrive DB credentials**: rotate the role/password in Neon, update the Hyperdrive config (or the connection) to the new credential, redeploy if bindings change. No credential is in code.
- **Rotate a webhook subscription secret**: re-call `subscribe_to_events` for the same URL/event (it upserts and returns a new secret); update the receiver. Old secret stops verifying.
- **OAuth client/user tokens**: issued by Better Auth; revoke by removing the session/consent or rotating `BETTER_AUTH_SECRET` (global). Per-user access is also revoked by removing/demoting membership (enforced per request).

## Audit log and rate limits

- `src/audit.ts` emits `audit.tool_call` structured events: `{time, requestId, userId, tool, outcome}` (outcome `ok|error|denied|rate_limited|cancelled`). No secrets, no raw args, no emails/names/payloads/full personal data.
- Wired in guarded tool wrappers (`server.ts`, `sales-tools.ts`, `order-tools.ts`, `retrieval.ts`, `draft-tools.ts`), rate-limit refusals (`user-state-client.ts`), confirmation fail-closed, order-form, events extension (`events/list|poll|subscribe|unsubscribe`), and report tasks (`tasks/get|update|cancel`).
- Per-user write rate limit (`checkWriteLimit`, Durable Object, 20 writes/min, fail-closed) is applied to write tools (create/add/clear/submit/import/generate/start/approve/cancel/add_policy_document/update settings/playbook/invite/remove/subscribe/unsubscribe) and to `events/subscribe|unsubscribe` + `tasks/update|cancel` extension handlers.

## Closing

The next step in the build prompts is to turn each risk in this threat model into a test, then update this file with each risk, its fix and the test that proves it.
