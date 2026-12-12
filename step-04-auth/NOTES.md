Live MCP URL: https://learn-mcp-step-04.mcp-bootcamp.workers.dev/mcp

# Step 04: Adding Authorization with Better Auth and D1: Notes

**Done when:** the notes server from Steps 02 and 03 only works for signed-in users, every request knows the user, their company (tenant) and their role, each user sees only their own notes, an admin-only `list_company_members` tool shows a role check, and the server is deployed and used in Claude and ChatGPT.

**Status:** Step 04 was built, deployed and tested on **29 November 2026 (UTC)**. The Worker `learn-mcp-step-04` (version `0196d431-c565-4c0e-9955-4f55baa8726d`) was deployed at 22:09 UTC and tested with 136 automated tests, locally with the MCP Inspector, and live in ChatGPT and Claude from 22:20 UTC (in Pakistan time, UTC+5, this was the early hours of 30 November). The consent and connector screenshots were taken, and the step was committed and pushed as `34127bd`, on **30 November 2026** (commit time 17:48 PKT). A cleanup later on 30 November staged the removal of the committed archive from Git tracking and rotated the local development secret (section 10); the cleanup was committed as `c5f0d27`, which carries the `step-04-done` tag. The remaining tasks are listed in section 12.

**Defence video:** https://drive.google.com/file/d/1OfmLLTonLYCvzzODoq67MoEYRVxvfHwi/view

## 1. What I built

The Step 03 notes server (four tools, `note://{id}` resources, the `summarize_notes` prompt, Workers KV) now sits behind OAuth sign-in:

- **Better Auth 1.7.29** is the OAuth authorization server, running inside the same Worker. Its `@better-auth/mcp` plugin (`mcp()`) is the OAuth provider for MCP, the `jwt` plugin signs access tokens, and the `organization` plugin gives every user a company and a role.
- **Cloudflare D1** (`learn-mcp-step-04-auth`) stores only auth data: users, sessions, companies, members, OAuth clients, consents, refresh tokens and signing keys.
- **Sign-in:** email and password, on two small pages served by the Worker (`/sign-in`, `/consent`).
- **First sign-up** creates a personal company with the new user as `admin`.
- **Every `/mcp` request** must carry a valid access token. The user comes from the token's `sub` claim, the company from our `org_id` claim, and the role is looked up in D1 on every request.
- **Notes are private per user,** even inside the same company. Every KV key starts with `org:<orgId>:user:<userId>:`.
- **New tool `list_company_members`** is admin-only. Members get a clear `Forbidden (403)` tool error.
- **Client registration:** Dynamic Client Registration (DCR). Client ID Metadata Documents (CIMD) are implemented but switched off (section 6).

### Request flow

1. Claude or ChatGPT calls `/mcp` without a token and gets `401` with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`.
2. The client reads the protected-resource metadata (`resource` = `…/mcp`, `authorization_servers` = `…/api/auth`), then the authorization-server metadata at `/.well-known/oauth-authorization-server/api/auth`.
3. The client registers itself at `/api/auth/oauth2/register` (DCR) and opens `/api/auth/oauth2/authorize` with PKCE (S256) and `resource=…/mcp`.
4. Better Auth redirects the browser to `/sign-in` with a signed query. The user signs in or creates an account, then allows access on `/consent`.
5. The company for this connection is taken from the signed-in session (or, right after sign-up, from the user's membership in D1) and stored with the consent. It becomes the `org_id` claim of the access token.
6. The client exchanges the code (with the PKCE verifier) for an access token (`typ: at+jwt`, audience `…/mcp`).
7. On every `/mcp` call, `identity.ts` verifies the token, looks up the membership and role in D1, and passes `{ userId, orgId, role }` to `createServer`. Every tool, resource and prompt is registered with that identity.

### Deployment and resources

| Item | Value |
|---|---|
| Worker | `learn-mcp-step-04`, version `0196d431-c565-4c0e-9955-4f55baa8726d` (deployed 2026-11-29 22:09 UTC), 3,742.54 KiB (657.18 KiB gzipped), startup 122 ms |
| D1 (auth only) | `learn-mcp-step-04-auth`, id `afeca6cd-76df-42f7-bc22-2ea1fbe2d9ed`, region WEUR, migration `0001_better_auth.sql` applied (16 tables incl. `d1_migrations`, 22 indexes) |
| KV (notes) | `learn-mcp-step-04-notes`, id `263215c00c9f4645948429b2a759a72a`. Step 02 and Step 03 namespaces untouched |
| Vars | `BETTER_AUTH_URL` = the workers.dev URL, `CIMD_ENABLED` = `"false"` |
| Secret | `BETTER_AUTH_SECRET`, set by me with `wrangler secret put` (its value is never printed; `wrangler secret list` shows only the name) |

Running `wrangler secret put` before the first deploy made Wrangler create the Worker with a placeholder script (version `45f72c83…`, "Automatic deployment on upload"). Read-only checks showed it had no bindings and its workers.dev route was off (`404 error code: 1042`). The real deploy replaced it and kept the secret.

### Files (`step-04-auth/`)

| File | Purpose |
|---|---|
| `src/index.ts` | Routing (`/mcp`, `/api/auth/*`, `/.well-known/*`, pages), `createServer(ctx)` with the verified identity, all five tools |
| `src/auth.ts` | Better Auth configuration (D1, `jwt`, `organization`, `mcp()`, DCR, redirect check, company in the token) |
| `src/identity.ts` | The `/mcp` gate: token verification, `at+jwt` check, D1 role lookup, 401 and 403 responses |
| `src/redirect-policy.ts` | Exact allowlist of OAuth callback URLs |
| `src/cimd.ts` | CIMD plugin and allowlisted fetch transport, used only if `CIMD_ENABLED` is `"true"` |
| `src/members.ts` | Reads one company's members from D1 |
| `src/pages.ts` | `/sign-in` and `/consent` pages, script and CSS, with security headers |
| `src/zod-init.ts` | Bundler workaround (section 7) |
| `src/env.d.ts` | Type for the `BETTER_AUTH_SECRET` secret |
| `src/notes-store.ts`, `resources.ts`, `schemas.ts` | Step 03 code, now scoped per user |
| `src/prompts.ts`, `events.ts` | Unchanged from Step 03 |
| `migrations/0001_better_auth.sql` | Better Auth's tables for D1 (generated, creates tables only) |
| `test/*` | 6 test files (section 4) plus helpers (`oauth.ts` runs the real OAuth flow) |
| `wrangler.jsonc`, `vitest.config.ts`, `.dev.vars.example` | Config. The example file holds placeholders only |

## 2. How to run, test and deploy

```bash
cd step-04-auth
npm ci
cp .dev.vars.example .dev.vars      # then put your own random BETTER_AUTH_SECRET in .dev.vars
npm run typecheck                    # wrangler types && tsc
npm test                             # 136 tests in the Workers runtime
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npx wrangler dev --port 8787         # BETTER_AUTH_URL in .dev.vars must match this port
```

Remote (already done once, each step approved by hand):

```bash
npx wrangler d1 create learn-mcp-step-04-auth
npx wrangler kv namespace create learn-mcp-step-04-notes
npx wrangler secret put BETTER_AUTH_SECRET        # prompts for the value; never in git or chat
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
npm run deploy
```

On Windows PowerShell the commands are the same except the copy step:

```powershell
Set-Location step-04-auth
npm ci
Copy-Item .dev.vars.example .dev.vars   # then edit .dev.vars and set your own BETTER_AUTH_SECRET
npm run typecheck
npm test
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npx wrangler dev --port 8787
```

A random local secret can be generated in PowerShell with `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"` and pasted into `.dev.vars` (never into chat or git). If port 8787 is busy (for example an earlier step's `wrangler dev` is still running), stop that server first: Wrangler would otherwise pick another port, and sign-in breaks because `BETTER_AUTH_URL` says 8787.

`.dev.vars` is ignored by git (root `.gitignore`). Only `.dev.vars.example` is committed.

## 3. Design decisions

- **One auth server, inside the Worker.** Better Auth's `mcp()` plugin is the OAuth provider. No separate identity service and no second authorization server (the stack guide's "one authorization server" rule).
- **Company from the session, never from tool input.** It is fixed when the user connects and carried in the signed `org_id` claim. No tool, resource or prompt takes a company or user ID. Extra arguments such as `orgId` are ignored (tested).
- **Role from D1 on every request, not from the token.** A demotion or removal takes effect on the next call, even while the token is still valid.
- **Notes private per user, not shared per company.** README: "each user sees only their own notes". Two users in the same company have different key prefixes.
- **Key layout (a change from the README's example).** The README shows `org:<orgId>:user:<userId>:note:<noteId>`. I kept Step 03's account segment after `note:`, so keys are `org:<orgId>:user:<userId>:note:<encodedAccount>:<noteId>` plus a locator `org:<orgId>:user:<userId>:id:<noteId>`. The account filter stays a KV prefix search, and every key still starts with the README's `org:…:user:…:` prefix. Because keys are longer, the encoded account limit dropped from 450 to 300 characters, and IDs are limited to 64 safe characters (`[A-Za-z0-9_-]`) so no ID can shift a prefix.
- **Exact callback allowlist on top of Better Auth's exact-match rule.** DCR lets anyone register any URL, so authorization also requires one of: `https://claude.ai/api/mcp/auth_callback`, `https://chatgpt.com/connector_platform_oauth_redirect`, `https://chatgpt.com/connector/oauth/{id}` (one URL-safe segment), or `http://localhost|127.0.0.1|[::1]` with path `/callback`, `/oauth/callback` or `/oauth/callback/debug`.
- **Token check beyond the library default.** `requireMcpAuth` checks signature, issuer, audience and expiry. Its default audience is the base URL, so I pass the `…/mcp` resource and issuer `…/api/auth` explicitly (the token's audience must include `…/mcp`), and I additionally require `typ: at+jwt`, a safe `sub` and the `org_id` claim.
- **Admin-only tool returns a tool error, not an HTTP 403.** The model sees a readable `Forbidden (403): …` message and can explain it. A removed member gets a real HTTP 403 before any tool runs.
- **Personal company on sign-up, `allowUserToCreateOrganization: false`.** Users cannot create extra companies through the API.

## 4. Test results

### 4.1 Automated tests (Vitest in the Workers runtime, real D1 migration applied)

`npm run typecheck`: exit 0. `npm test`: **136/136 passed** in 6 files.

| File | Tests | What it proves |
|---|---|---|
| `notes-store.test.ts` | 18 | Storage rules from Step 03 inside one user's scope |
| `notes-tools.test.ts` | 32 | The tools over real MCP requests with a real access token |
| `resources-prompts.test.ts` | 27 | Resources and the prompt with a real token |
| `auth-flow.test.ts` | 3 | Full OAuth flow gives an `at+jwt` token with `sub`, `org_id` and audience `…/mcp`. Legacy (2025-protocol) requests are behind the same gate and see only the caller's notes |
| `auth-security.test.ts` | 40 | 401 + `resource_metadata`; discovery (S256 only, DCR on, CIMD not advertised); garbage, forged-signature, `alg: none`, ID-token and expired tokens rejected; no PKCE, `plain` PKCE, wrong or missing verifier, wrong `resource`, unregistered or unapproved callbacks all refused; loopback allowed for native clients only; 18 allowlist unit cases; CIMD transport allowlist and redirect refusal; page security headers |
| `tenant-isolation.test.ts` | 16 | A user in another company AND another user in the same company cannot list, read, delete or open (`resources/read`, `resources/list`) Ayesha's note; admin sees only her own company's members; member gets `Forbidden (403)`; demotion and removal take effect on the next call |

**Mutation checks** (code broken on purpose, then restored and compared byte for byte): removing the user from the key prefix failed 6 tests, making everyone admin failed 2, removing the callback allowlist failed 1, removing the membership check failed 1.

**Not proven by a separate test:** the `at+jwt` type check on its own. An ID token is also rejected by the audience check, so the test passes either way.

### 4.2 Local (`wrangler dev --port 8787`, simulated D1 and KV)

- `npx wrangler d1 migrations apply learn-mcp-step-04-auth --local`: 38 commands, 16 tables, 22 indexes.
- Discovery metadata advertised `http://localhost:8787/mcp` and issuer `http://localhost:8787/api/auth`. `/mcp` without a token gave 401, `/sign-in` gave 200.
- **MCP Inspector (run by me, Ayesha):** OAuth sign-up and sign-in worked, the Inspector connected, five tools were listed, `list_company_members` returned my new account as `admin`, and `create_note`, `get_note` and `delete_note` worked.
- **Scripted check (Claude, two synthetic users):** `resources/templates/list` returned `note://{id}`; the owner's `resources/list` and `resources/read` returned the note; the other user's `resources/list` was empty and `resources/read` of the owner's note gave `-32602 Resource not found`; a malformed URI gave `-32602`; `prompts/list` returned `summarize_notes`; tag `meeting` and no tag worked, tag `fax` gave `-32602`; completion `m` returned `meeting`; the test note was deleted afterwards.

### 4.3 Live checks after deploy (read-only, 29 November 2026)

Protected-resource metadata: `resource` `https://learn-mcp-step-04.mcp-bootcamp.workers.dev/mcp`, `authorization_servers` `[…/api/auth]`. Authorization-server metadata: issuer `…/api/auth`, registration endpoint present, `code_challenge_methods_supported` `["S256"]`, no `client_id_metadata_document_supported`. `/mcp` without a token: `401` with the `resource_metadata` header. `/sign-in`: `200` with the CSP and `X-Frame-Options: DENY`. Step 03 was still live.

### 4.4 Claude (screenshot `claude.png`)

The connector "Stockroom Notes step 4" was used in a chat titled "Test account note". The screenshot shows each tool call expanded, with its request and response:

1. `list my notes`: `list_notes` response `Notes: None`.
2. `create a note for a test account`: the first `create_note` call is marked **Failed** with `Error POSTing to endpoint: Bad Gateway` ("the outcome is unknown"). Claude then called `list_notes` for account "Test Account" (response `None`, so the failed call had saved nothing) and retried. The retry created note `8bf8b751-fb40-4ef1-bedc-ccafb05cf3b6` (account "Test Account", title "Test note", kind other, created `2026-11-29T22:41:57.462Z`).
3. `get it back by id`: the first `get_note` call also failed with `Bad Gateway`; the retry returned the note, with the body labelled "user-written text, shown as data".
4. `list my company members`: `list_company_members` response with one member: name "Ayesha Test", email `ayesha-test@example.com`, role `admin`, joined `2026-11-29T22:29:02.012Z`, `Truncated: No`.
5. `list my notes`: one note. `delete it by id`: response `Deleted: true`. `list my notes`: `Notes: None`.

The two `Bad Gateway` errors (HTTP 502) were reported by Claude when posting to our endpoint. Both retries succeeded, and the follow-up `list_notes` showed no duplicate note was created. The cause was not investigated (no Worker logs were checked).

### 4.5 ChatGPT (screenshot `chatgpt.png`)

The connector "Stockroom Notes – Step 04" was used in a chat titled "List saved notes":

1. `list my notes`: 0 notes.
2. `create a note for a test account`: created note `da1efcaf-7b1d-45f7-926f-645f8bb5e4bf`.
3. `get it back by id`: returned the full note.
4. `list my company members`: 1 member, "Ayesha Test" (`ayesha-test@example.com`), Admin, results not truncated.
5. `list my notes`: 1 note. `delete it by id`: deleted (`deleted: true`). `list my notes`: empty.

### 4.6 How each client registered (read-only query of the remote D1)

| Client | Registration | Callback | Token endpoint auth |
|---|---|---|---|
| ChatGPT (22:20 UTC) | DCR (`clientDiscoveryId` empty) | `https://chatgpt.com/connector_platform_oauth_redirect` | `none` (public client) |
| Claude (22:38:32 and 22:38:40 UTC) | DCR, registered **twice** 8 seconds apart | `https://claude.ai/api/mcp/auth_callback` | `client_secret_post` (confidential client) |
| Claude (2026-11-30 11:51:14 and 11:51:22 UTC, reconnect for the consent screenshot) | DCR, again registered **twice** 8 seconds apart | `https://claude.ai/api/mcp/auth_callback` | (not re-checked) |

After the 29 November tests the remote D1 held 1 user, 1 company, 1 member (`admin`), 2 consents and 2 refresh tokens, and the remote KV held 0 keys (both test notes deleted). On 30 November it still held 1 user and 1 member.

## 5. Screenshots

All four image files in `step-04-auth/` were inspected on 2026-11-30.

**Using my own notes (CRUD and the admin tool):**

- `claude.png` (1366×3932): the Claude chat from section 4.4, with every tool call expanded (requests, responses and the two `Bad Gateway` failures). It shows list, create, get, `list_company_members` (admin), list, delete and list.
- `chatgpt.png` (1366×3467): the ChatGPT chat from section 4.5, with the same sequence.

**Connecting and consent:**

- `signin.PNG` (465×650): despite its name, this is Claude's **"Add custom connector"** dialog, not our `/sign-in` page. It shows the connector URL `https://learn-mcp-step-04.mcp-bootcamp.workers.dev/mcp`, Authentication **"Sign in now — Detected"** (Claude found our OAuth discovery) and OAuth client **"Register automatically (DCR) — Detected"**; the CIMD option is not marked as detected, which matches CIMD being off. The connector name in it is typed "Stickroom Notes step 04".
- `consent.PNG` (529×410): our **"Allow access?"** page (cropped, so the address bar is not visible) for app `SzaqjDMZjJuyqTZSrUddBBQGAFZgFiDA` with scopes `openid profile email offline_access`. A read-only query of the remote D1 matched that client ID to a Claude DCR registration (2026-11-30 11:51:22 UTC, callback `https://claude.ai/api/mcp/auth_callback`) with one stored consent.

**Not shown in any screenshot:** our `/sign-in` page (email and password form). The OAuth sign-in itself is evidenced by the consent page, the consents in D1 and the working tool calls, and locally by the MCP Inspector run (section 4.2).

The only email visible is the test address `ayesha-test@example.com`. `claude.png` also shows the internal Better Auth user ID; no secrets or tokens are visible.

## 6. CIMD: why it is off

With Client ID Metadata Documents the client's ID is an HTTPS URL, and our server must fetch it. That is a server-side request to a URL chosen by a stranger. Better Auth's CIMD plugin requires a transport that resolves DNS once, rejects private and special-use addresses, **pins the checked address for the connection** and refuses redirects. Its ready-made transport does this with `node:dns` and `node:https`. A Worker's `fetch()` takes a hostname and resolves it itself, and I found no Workers API that connects HTTPS to an address we checked ourselves, so **DNS-rebinding protection cannot be guaranteed** on Workers.

What exists anyway (`src/cimd.ts`, covered by tests): an allowlist of ChatGPT's documented client-ID URLs (`https://chatgpt.com/oauth/client.json` and `https://chatgpt.com/oauth/{id}/client.json`), a transport that refuses anything else without fetching and refuses redirect responses, plus the plugin's own 5 KB limit and timeout. Anthropic documents no CIMD URL for claude.ai or Claude Desktop, so none is listed. The allowlist and Cloudflare's private-network blocking **reduce** the risk. They are **not** equivalent to DNS pinning, so `CIMD_ENABLED` is `"false"` and the server does not advertise CIMD. Both vendors document falling back to DCR when CIMD is not advertised, and section 4.6 confirms both clients used DCR. Neither vendor documents what happens if CIMD is advertised and then rejected, so I did not rely on that.

## 7. The Zod initialization fix

The first `wrangler dev` crashed at startup with `Uncaught TypeError: ZodLazy is not a constructor`. Better Auth loads some of its own code with dynamic `import()`. Because of that, esbuild (Wrangler's bundler) wrapped zod in a lazy-init function, and since zod declares no side effects, the init call in front of the MCP SDK's schema file was dropped. The SDK then ran `z.lazy()` before zod was initialised. The 136 tests did not catch it, because Vitest loads modules one by one instead of running the bundle.

Fix: `src/zod-init.ts` does `await import("zod/v4")` and is the first import in `src/index.ts`. esbuild always turns a dynamic import into an explicit init call, so zod is initialised before any other top-level code. I checked the bundle (the init call now comes before the MCP SDK code), `wrangler dev` started, typecheck stayed at exit 0 and the tests stayed at 136/136. Lesson: start the real bundle locally before trusting unit tests.

## 8. SSO vs Enterprise-Managed Authorization

- **SSO** (`@better-auth/sso`, OIDC or SAML) changes **how a person proves who they are**: they sign in with their company's identity provider (for example Okta or Microsoft Entra ID) instead of a password on our page. The rest of the OAuth flow stays the same: the person still clicks through our consent page, and our server still decides what they may do.
- **Enterprise-Managed Authorization (EMA)** removes the per-person consent. The company's identity provider decides once which employees may use the connector and gives the AI app a signed pass, an ID-JAG (Identity Assertion JWT Authorization Grant). The AI app sends that pass to our authorization server and gets an ordinary access token back, with no browser and no consent screen.
- **What our server would need to accept an ID-JAG:** verify the JWT against the identity provider's published keys (JWKS), check `iss` is that trusted provider, `aud` is our authorization server, and `exp`; map its `sub` (and email, for existing accounts) to a user and the company linked to that provider; re-check membership and role in D1 as today; then issue our own `at+jwt` access token for `…/mcp`.
- **Better Auth support:** I searched the installed `better-auth`, `@better-auth/oauth-provider`, `@better-auth/mcp` and `@better-auth/cimd` 1.7.29 for ID-JAG, the JWT-bearer grant and the token-exchange grant and found none. I did not install or check `@better-auth/sso`. SSO itself (README item 9) was skipped by my choice, so neither SSO nor EMA is built in this step.

## 9. Security

- No secrets in git: `.dev.vars` is ignored, `.dev.vars.example` has placeholders, the test secret in `vitest.config.ts` is a fixed test-only string, and the production secret was set by me with `wrangler secret put`.
- Tokens: every `/mcp` request goes through `protectMcp` in `src/identity.ts`. PKCE S256 is required and `plain` is refused. What is checked, where, and whether a test proves it on its own:

| Check | Done by | Independent test? |
|---|---|---|
| Signature (our own keys, read in-process) | Better Auth `requireMcpAuth` | Yes: forged signature and `alg: none` rejected |
| Issuer `…/api/auth` | `requireMcpAuth` (`issuer` passed explicitly) | **No** (no test signs a token with another issuer); discovery test checks the published issuer |
| Audience includes `…/mcp` | `requireMcpAuth` (`resource` passed explicitly) | Partly: an ID token (audience = client ID) is rejected, but it also fails the type check; authorize with another `resource` is refused |
| Expiry | `requireMcpAuth` | Yes: expired-token test |
| `azp` claim present | `requireMcpAuth` (`requiredClaims: ["azp"]`) | **No** |
| `typ: at+jwt` | own check in `identity.ts` | **No** (the ID-token test passes either way) |
| Safe `sub` and `org_id` present | own check in `identity.ts` | **No** |
| Membership and role in D1 on every request | own check in `identity.ts` | Yes: removed member gets 403, demoted admin loses the admin tool; mutation check confirmed |
- Redirects: exact match with the registered URI **and** the callback allowlist. Loopback only on real loopback hosts, plain http, fixed paths, and only for clients registered as `native`.
- Pages: `script-src 'self'` (no inline script), `frame-ancestors 'none'` and `X-Frame-Options: DENY` (no clickjacking on the consent button), `Referrer-Policy: no-referrer`, `no-store`. Untrusted text (client ID, scopes) is shown with `textContent`.
- Browser POSTs to Better Auth are only accepted from our own origin (`trustedOrigins`).
- Logs never include note text or error messages, only the tool name and error type (from Step 03).

## 10. Security incident: committed archive and local secret rotation

**Scope of this cleanup:**

- **Tracked project changes (committed in the cleanup commit `c5f0d27`):** the root-level `step-04-auth.rar` is deleted from Git tracking, and this Step 04 `NOTES.md` is updated (the status paragraph, this section, the to-do list, the defence preparation, and a stray blank line removed from inside the section 4.6 table, with all three rows kept). Nothing else.
- **Local-only changes (never committed):** the local development secret was rotated in `.dev.vars` (git-ignored), and `*.rar` was added to `.git/info/exclude`, Git's local ignore list for this clone only, so the archive on disk cannot be re-added by accident. The bootcamp's tracked `.gitignore` was not changed.

The Step 04 application source code (`src/`, tests, migrations) and its production configuration (`wrangler.jsonc`, the deployed Worker, its secrets, the D1 database and the KV namespace) were not modified. All earlier technical documentation, test evidence and known limitations are kept; the former sections 10 to 12 are now 11 to 13.

- **What happened:** a 98 MiB archive, `step-04-auth.rar`, was committed at the repository root in `34127bd` and pushed to my fork. A file listing of the archive taken earlier (file names only, without extracting it) shows that it includes `step-04-auth/.dev.vars`, `step-04-auth/.wrangler/state` and `node_modules`. The archive was not extracted or opened during this cleanup. Because the local `.dev.vars` was last modified before the archive was created, I treated the local `BETTER_AUTH_SECRET` as exposed.
- **Production: not changed.** The production secret, the signing key (D1 `jwks`) and the Claude and ChatGPT connections were left as they were. A read-only check found that the local secret could not decrypt the live signing key, which is consistent with production using a separate `BETTER_AUTH_SECRET`. The check ran in memory, printed only yes or no, and was deleted afterwards.
- **Done on 30 November 2026 (Pakistan time, after the `34127bd` commit):**
  - The archive was removed from Git tracking with `git rm --cached` for the cleanup commit (staged at the time; later committed and pushed as `c5f0d27`). The file stays on disk, and a local-only exclude (`.git/info/exclude`) stops `*.rar` from being added again.
  - The local `BETTER_AUTH_SECRET` in `.dev.vars` was replaced with a new random value, generated and written without being displayed. It was generated independently of the production secret, which was not touched.
  - There was no local signing key to reset: the local D1 had never had its migrations applied (`no such table: jwks`), so a new key is created, encrypted with the new secret, on the first local run.
  - The existing auth test suite passed (6 files, 136 of 136 tests). These tests use their own fixed test secret from `vitest.config.ts`, so they show the auth code still works but do not directly verify the newly rotated local secret. The first local sign-in with `npm run dev` will.
- **Still true:** the archive remains in the history of `34127bd`. Removing it would need a history rewrite and a force-push, which I chose not to do, because the exposed local secret has been rotated and the evidence above is consistent with production using a separate secret.
- **Lesson:** never add archives or build folders at the repository root. Check `git status` and the GitHub Desktop file list for unexpected large or binary files before every commit.

## 11. Known limitations and future improvements

1. **CIMD off** (section 6). Revisit if Workers gains a way to pin a resolved address, or move the metadata fetch behind a component that can.
2. **Email addresses are not verified** (no email sender). Anyone can sign up, but they only ever get their own empty company.
3. **Open DCR:** anyone can register clients, so the `oauthClient` table can grow (Claude registered twice in one connection). The callback allowlist limits the harm; a cleanup job or registration rate limit would help.
4. **Rate limiting:** Better Auth's limiter counts per Worker isolate, which is weak on Workers. A Durable Object limiter fits later (Step 11).
5. **`list_changed` notifications** from Step 03 go to every listener on the same isolate. They carry no data, only "something changed".
6. **Token audience:** with the `openid` scope, Better Auth also adds its userinfo URL to `aud`, next to `…/mcp`.
7. **Preview URLs:** Wrangler warned that `preview_urls` is not set, so each version also gets a public preview URL (same code, same sign-in). Setting `"preview_urls": false` is a small follow-up.
8. **Claude `Bad Gateway` errors:** the first `create_note` and the first `get_note` from Claude failed with `Error POSTing to endpoint: Bad Gateway` and succeeded on retry. ChatGPT showed no such error. Not investigated yet; checking the Worker's logs (observability is on) during the next Claude test would show whether the 502 came from the Worker or before it.
9. **Consent page** shows the client ID, not a friendly client name.

## 12. Still to do (Ayesha)

**Already done (not repeated below):** the original Step 04 commit `34127bd` (code, tests, `NOTES.md` and the four screenshots `claude.png`, `chatgpt.png`, `consent.PNG`, `signin.PNG`) is committed and pushed to my fork, and the Worker is deployed and was tested live (sections 4 and 5).

**Required before Step 04 can pass:**

- [x] **Cleanup commit:** the archive removal and the `NOTES.md` update (section 10) were committed and pushed as `c5f0d27`. `34127bd` was not changed.
- [x] **Tag:** `step-04-done` is an annotated tag on `c5f0d27` and is pushed to my fork.
- [x] **Project defence:** recorded (up to five minutes; see section 13); its link is at the top of this file. Step 04 does not pass without it (`SUBMITTING.md`, section 9).
- [ ] **Form:** submit or update the form with the fork URL, step 04 and the live `/mcp` URL.

**Optional improvements (not required for submission):**

- [ ] A screenshot of our `/sign-in` page itself (email and password form). The consent page and the D1 records already evidence the sign-in.
- [ ] Rename `signin.PNG` to something like `claude-connector-setup.png`, because it shows Claude's connector dialog, not our sign-in page (update section 5 if renamed).
- [ ] A live second account (another company) or a member account, to show isolation and the 403 live. Both are proven only by the automated tests so far, because Claude and ChatGPT both used the same account, "Ayesha Test".
- [ ] The follow-ups listed in section 11 (for example `"preview_urls": false` and checking the Worker logs for the Claude `Bad Gateway` errors).

## 13. Defence preparation

> **Preparation notes.** The project defence has been recorded; its link is at the top of this file. This section holds the study notes prepared for it.

Study notes for the recording. Everything here points to code, tests and evidence that exist in this folder; I explain it in my own words, not by reading this aloud.

### 13.1 Architecture and request flow

- One Cloudflare Worker (`learn-mcp-step-04`) is both the **MCP server** (`/mcp`) and the **OAuth authorization server** (Better Auth at `/api/auth/*`, plus `/sign-in` and `/consent` pages). Routing is in `src/index.ts`.
- Flow (details in section 1): `/mcp` without a token returns 401 with `resource_metadata`, then discovery, DCR registration, sign-in and consent, code plus PKCE verifier exchanged for an `at+jwt` access token, then every `/mcp` call passes through `protectMcp` (`src/identity.ts`) before `createServer(ctx)` registers the tools for that one verified identity.
- The MCP handler is stateless: `createMcpHandler(createServer)` is created once at module level, and only after `protectMcp` passes does it call `createServer` with the verified identity in `authInfo`. Notes live in KV and auth data in D1; nothing is kept in Worker memory between requests.

### 13.2 Better Auth, OAuth and JWT

- **Better Auth 1.7.29** (`src/auth.ts`) with three plugins: `mcp()` (OAuth provider for MCP clients: metadata, DCR, authorize, token), `jwt` (signs access tokens with a key pair stored in D1 `jwks`; the live key is EdDSA/Ed25519 and its private key is encrypted with `BETTER_AUTH_SECRET`), and `organization` (companies and roles).
- **OAuth 2.1 with PKCE S256** (`plain` refused). The user proves who they are on our sign-in page and approves the client on our consent page.
- **The access token** is a JWT with `typ: at+jwt`, issuer `…/api/auth`, audience `…/mcp`, `sub` (user), `azp` (client) and our `org_id` claim (added in `src/auth.ts`, `ORG_CLAIM`).
- **Verification** (`src/identity.ts`): `requireMcpAuth` checks signature, issuer, audience, expiry and `azp`; my own code then requires `typ: at+jwt`, a safe `sub` and `org_id` (table in section 9).

### 13.3 D1 and KV responsibilities

- **D1 `learn-mcp-step-04-auth`: auth data only.** Users, sessions, companies, members and roles, OAuth clients, consents, refresh tokens and signing keys (`migrations/0001_better_auth.sql`). It is read on every `/mcp` request to re-check membership and role.
- **KV `learn-mcp-step-04-notes`: the notes.** Small, read-mostly data. Every key starts with `org:<orgId>:user:<userId>:` built from the verified token (key layout in section 3).
- Why split: auth data needs relational queries and strong consistency (memberships, roles); notes are simple key-value records. Business data moves to Neon from Step 05.

### 13.4 MCP tools

| Tool | Purpose | Annotations |
|---|---|---|
| `list_notes` | List the caller's own notes, optionally for one account | read-only, idempotent |
| `get_note` | Read one of the caller's notes by ID | read-only, idempotent |
| `create_note` | Save a new note for the caller | not read-only, not destructive |
| `delete_note` | Delete one of the caller's notes by ID | destructive, idempotent |
| `list_company_members` | Admin only: list the members and roles of the caller's company | read-only, idempotent |

Also from Step 03, now scoped per user: the `note://{id}` resources and the `summarize_notes` prompt. No tool, resource or prompt takes a user or company ID as input.

### 13.5 Authentication, authorization and tenant isolation

- **Authentication:** who is calling comes only from a verified access token (`sub`).
- **Company:** fixed when the user connects (from the session or the membership created at sign-up), stored with the consent and signed into `org_id`. Never taken from tool input; an extra `orgId` argument is ignored (tested).
- **Authorization:** role re-read from D1 on every request, so a removal (HTTP 403 before any tool runs) or a demotion (admin tool returns `Forbidden (403)`) works on the next call.
- **Isolation:** KV keys are prefixed with company and user, so another company and another user in the same company see nothing (`tenant-isolation.test.ts`, 16 tests; mutation check: removing the user from the prefix failed 6 tests).
- **Tenant-isolation decision to explain:** notes are private per user, not shared per company, and the role comes from D1, not the token.

### 13.6 Security decisions and limitations

- Decisions: exact callback allowlist on top of DCR, CIMD off (no DNS pinning on Workers, section 6), strict page headers (CSP, `frame-ancestors 'none'`), `trustedOrigins`, logs without note text, secrets only in `.dev.vars` (ignored) and Wrangler secrets.
- Limitations to admit (section 11): open DCR, unverified emails, per-isolate rate limiting, some token checks without an independent test (section 9), the Claude `Bad Gateway` retries not investigated.
- Incident to explain honestly (section 10): an archive was committed; the local secret was rotated; the local secret could not decrypt the live signing key, consistent with production using a separate secret.

### 13.7 Testing and deployment evidence

- `npm run typecheck` exit 0 and `npm test` 136/136 in 6 files (section 4.1), plus mutation checks.
- Local: MCP Inspector sign-in and tool calls (section 4.2).
- Live: metadata, 401 and page headers checked (section 4.3); full tool sequence in Claude and ChatGPT (sections 4.4 and 4.5) with screenshots `claude.png`, `chatgpt.png`, `consent.PNG` and `signin.PNG` (section 5); DCR registrations confirmed in D1 (section 4.6).
- Live URL: `https://learn-mcp-step-04.mcp-bootcamp.workers.dev/mcp`.

### 13.8 Five-minute demonstration outline (plan)

1. **0:00–0:30, the problem:** Stockroom needs each user signed in, tied to a company and role, and seeing only their own notes.
2. **0:30–1:30, live MCP call:** in Claude (or ChatGPT), with the connector to `https://learn-mcp-step-04.mcp-bootcamp.workers.dev/mcp` already added, ask it to create a note, then list notes and list company members as admin. Expand the tool call so the request and the structured response are visible.
3. **1:30–2:15, token verification:** open `src/identity.ts` (`protectMcp`): `requireMcpAuth` checks signature (our D1 `jwks` key), issuer, audience `…/mcp`, expiry and `azp`; my own checks require `typ: at+jwt`, a safe `sub` and the `org_id` claim. Without a token, `/mcp` returns 401 with `resource_metadata`.
4. **2:15–2:45, D1 membership and role check:** still in `protectMcp`, the user's membership and role in that company are read from D1 on every request; a missing membership is refused with HTTP 403 before any tool runs. `createServer` then receives only the verified `{ userId, orgId, role }`.
5. **2:45–3:30, KV tenant-prefixed storage:** in `src/notes-store.ts`, `create_note` writes under `org:<orgId>:user:<userId>:note:…` (plus the `…:id:<noteId>` locator), and every list is a prefix search on the same `org:<orgId>:user:<userId>:` prefix, so no tool input can choose another company or user.
6. **3:30–4:15, isolation test:** run or show `test/tenant-isolation.test.ts`: another company (Bilal) and another user in the same company (Chanda) cannot list, get, delete or read Ayesha's note, extra arguments naming her company or user ID are ignored, a demotion takes effect on the next call, and a removed member gets 403. Mention the mutation check (removing the user from the prefix failed 6 tests).
7. **4:15–5:00, one change I made:** CIMD kept off instead of trusting a hostname allowlist; exact callback URLs; extra token checks (question 9 below).

### 13.9 Likely reviewer questions

Questions a reviewer may ask, with short answers to put in my own words:

1. **Why not a shared API key?** It cannot tell people apart, cannot be limited per user and is hard to revoke. OAuth gives each user their own revocable token.
2. **What happens on the first call?** `/mcp` returns 401 with a `resource_metadata` link. The client reads the protected-resource and auth-server metadata, registers (DCR), sends the user to `/sign-in` and `/consent`, and swaps the code plus PKCE verifier for an access token. Why MCP at all: it is the open protocol that both Claude and ChatGPT speak, so one server exposes its tools, resources and prompts to both clients without a separate integration for each.
3. **Where does the company come from?** From the signed-in session when the user connects. It is stored with the consent and signed into the token as `org_id`. Never from a tool argument.
4. **What stops another company's data from coming back?** Every KV key starts with `org:<orgId>:user:<userId>:` built from the verified token, and lists only use that prefix. `tenant-isolation.test.ts` proves it for another company and for another user in the same company. The split of stores matters here: D1 holds Better Auth's identity and company data (users, companies, memberships and roles, plus OAuth clients, consents, refresh tokens and signing keys); KV holds only the notes.
5. **Why check the role in D1 on every request?** So removal or demotion takes effect on the next call, not when the token expires. Two tests prove it. This is the line between authentication and authorization: authentication (the verified token) establishes who the user is; authorization checks, on every request, that they still have membership in the token's company and the role the tool needs (admin for `list_company_members`).
6. **Why `typ: at+jwt` and the exact audience?** So an ID token or a token for another API, even if signed by us, cannot call tools.
7. **What does PKCE protect?** A stolen authorization code is useless without the verifier, which only the real client has.
8. **Why is CIMD off?** No DNS pinning on Workers, so a malicious client-ID URL could be rebound to an internal address. DCR is used instead.
9. **One change I made to what Claude proposed:** Claude first proposed enabling CIMD with a hostname allowlist. I refused to treat that as equal to DNS pinning and kept CIMD off in production. I also required exact callback URLs instead of hostnames, and verified token type, issuer, the `/mcp` audience and expiry.
10. **What is the difference between SSO and EMA?** SSO changes how a person signs in. EMA lets the company's identity provider authorize the AI app for its staff with an ID-JAG, without a consent click.
11. **Walk me through what happens inside the Worker on one tool call.** The request hits `/mcp` and goes to `protectMcp` in `src/identity.ts` first. Better Auth's `requireMcpAuth` verifies the JWT's signature against our own signing key (the `jwks` table in D1, read in-process, not over HTTP), the issuer `…/api/auth`, the audience `…/mcp`, the expiry and the `azp` claim. Then my own code requires `typ: at+jwt`, a safe `sub` and the `org_id` claim, and reads the user's membership and role for that company from D1; no membership means HTTP 403. Only then does the handler call `createServer` with `{ userId, orgId, role }`. The handler comes from `createMcpHandler`, created once at module level, and it is stateless: nothing about the user is kept in Worker memory between requests, so every request is checked from scratch.
12. **How do you know it works, and what is not proven?** `npm test` runs 136 tests in the Workers runtime with the real D1 migration applied (section 4.1): the full OAuth flow (`auth-flow.test.ts`), forged, `alg: none`, expired and ID tokens rejected and PKCE and callback rules (`auth-security.test.ts`), and isolation and roles (`tenant-isolation.test.ts`). I also broke the code on purpose (mutation checks) to make sure the tests fail. Live, I checked the metadata and the 401, and ran the full tool sequence in Claude and ChatGPT (sections 4.3 to 4.5). It is deployed with `npm run deploy` (`wrangler deploy`) as its own Worker, `learn-mcp-step-04`, so the earlier steps stay live, and `BETTER_AUTH_SECRET` was set with `wrangler secret put`, never committed. Not proven: the issuer, `azp`, `typ` and `sub` checks have no independent test (section 9), and isolation was proven by the automated tests only, not with a second live account.
13. **Tell me about the archive you committed.** I accidentally committed and pushed a 98 MiB `step-04-auth.rar` in `34127bd`. Its file list includes `step-04-auth/.dev.vars`, so I treated my local secret as exposed. I removed the archive from Git tracking (with `git rm --cached`, committed as `c5f0d27`) and rotated the local `BETTER_AUTH_SECRET`. I did not rotate production, because a read-only check found that the local secret could not decrypt the live signing key, which is consistent with production using a separate secret. The archive is still in the history of `34127bd`; I chose not to rewrite history. Lesson: check the file list for large or binary files before every commit (section 10).

## 14. Reflection

- **What I learned:** with OAuth every request carries a verified user, company and role, so the company comes only from the token, never from tool input, and each user's notes are kept apart by keys built from that verified identity.
- **What was hard and how I got past it:** I accidentally committed and pushed a 98 MiB archive that contained my local `.dev.vars`. I treated the local secret as exposed, removed the archive from tracking, rotated the local `BETTER_AUTH_SECRET`, and checked read-only that it could not decrypt the live signing key, which is consistent with production using a separate secret (section 10).
- **What I will learn next on my own:** how to test isolation live with a second account in another company, because in this step the 403 and the isolation were proven only by the automated tests.
