Live MCP URL: https://learn-mcp-step-02.mcp-bootcamp.workers.dev/mcp

# Step 02: Designing Good Tools: Notes

**Done when:** a notes toolset (`list_notes`, `get_note`, `create_note`, `delete_note`) stored in Workers KV is live at a public `/mcp` URL, and both Claude and ChatGPT call the right tool for realistic prompts.

**Status (29 November 2026):** the Worker `learn-mcp-step-02` is deployed (current version `da4a3046-de83-4901-ae54-b0e707cbc80d`), tested locally, live, in Claude Desktop and in ChatGPT, and the remote KV was empty after the tests. Still open: the commit and tag, and the submission form (section 10). There is no authentication in this step (added in Step 04).

## 1. What I built

A notes toolset for Stockroom's sales reps, refactored from the Step 01 server (stateless `createMcpHandler`, a new `McpServer` per request). The notes live in Cloudflare Workers KV and not in the Worker's memory, because many copies of the Worker can run and memory would disappear between calls.

| Tool | Purpose | readOnly / destructive / idempotent |
| --- | --- | --- |
| `list_notes` | Summaries without the note text; optional exact-account filter; `limit` 1 to 50 (default 20); paging with a cursor | true / false / true |
| `get_note` | One full note by UUID | true / false / true |
| `create_note` | New note (`account`, `title`, `body`, `kind`); the server creates the id and timestamp | false / false / false |
| `delete_note` | Permanently deletes one note by UUID | false / **true** / true |

All four tools also set `title` and `openWorldHint: false`. `destructiveHint: false` is set explicitly on `create_note` because the protocol default, when the hint is left out, is `true`.

### Deployment and resources
| Item | Value |
| --- | --- |
| Worker | `learn-mcp-step-02` on the account's `workers.dev` subdomain |
| MCP endpoint | `https://learn-mcp-step-02.mcp-bootcamp.workers.dev/mcp` |
| First deployment | 28 November 2026, 17:54 UTC, version `a911f00f-ebbc-43d5-9509-6cff18f400f5` |
| Current deployment (Round 1 fix) | 29 November 2026, 14:11 UTC, version `da4a3046-de83-4901-ae54-b0e707cbc80d` |
| KV namespace | title `learn-mcp-step-02-notes`, id `234794f64c8b4354a5be39872538cd7a` |
| Binding | `NOTES` (`env.NOTES`), confirmed in the deploy output and with `wrangler versions view` |
| Compatibility date | 2026-11-28, no `nodejs_compat` flag |

The namespace was created with `wrangler kv namespace create learn-mcp-step-02-notes`. The id was added to `wrangler.jsonc` by hand, and the binding name stays `NOTES`. Wrangler's own suggested binding name was not used.

### Files (`step-02-tool-design/`)
| File | Purpose |
| --- | --- |
| `src/index.ts` | The four tool definitions, fixed-sentence error handling, safe logging |
| `src/schemas.ts` | Input and output schemas (zod) and the account encoder |
| `src/notes-store.ts` | Every KV operation: create, get, delete, list, cursors |
| `src/bad-tool.ts` | A deliberately bad single tool for comparison. Never imported, so not deployed |
| `tool-design-comparison.md` | Bad design vs good design, with the delete and prompt-injection explanations |
| `test/notes-store.test.ts` | 18 storage tests |
| `test/notes-tools.test.ts` | 32 end-to-end tool tests |
| `test/helpers.ts` | Test helpers (MCP requests, KV reset, a KV wrapper that fails on purpose) |
| `wrangler.jsonc`, `package.json`, `tsconfig.json`, `vitest.config.ts` | Configuration, copied from Step 01 and adjusted |

### Dependency versions (verified against `package-lock.json`)
`agents` 0.34.1, `@modelcontextprotocol/server` 2.4.0, `zod` 4.6.7, `typescript` 7.0.2, `wrangler` 4.169.0, `@types/node` 26.6.11, `vitest` 5.1.2, `@cloudflare/vitest-plugin` 1.10.0. `npm audit` reported 0 vulnerabilities. The lockfile is identical to Step 01's apart from the package name.

## 2. How to run, test and deploy

```powershell
cd step-02-tool-design
npm ci
npm run typecheck     # wrangler types && tsc
npm test              # Vitest in the Workers runtime, simulated KV
npm run dev           # local server on http://localhost:8787/mcp (local KV, never --remote)
npm run deploy        # wrangler deploy
```

No secrets are used and `.dev.vars.example` holds no real values. Local development keeps its notes in `.wrangler/state/v3/kv/` (git-ignored).

## 3. Design

### Schemas and validation
- `account`: 1 to 100 characters, trimmed, no control characters, and short enough once encoded to fit a KV key. Matching is exact and case-sensitive.
- `title`: 1 to 120 characters, one line, no control characters. `body`: 1 to 2,000 characters. `kind`: `call`, `meeting`, `email` or `other` (default `other`).
- `id`: a UUID. `limit`: integer 1 to 50, default 20. `cursor`: string of 1 to 1,500 characters.
- Every tool declares an `outputSchema` and returns matching `structuredContent` plus a short text line. The SDK rejects a result that does not match its schema, and error replies carry no structured content.
- Invalid input produces readable messages such as `id: Invalid UUID` or `title: Too big: expected string to have <=120 characters`.

### Storage (Workers KV, binding `NOTES`)
- `note:<encodeURIComponent(account)>:<uuid>`: the value is the full note and the KV metadata is the summary without the body.
- `id:<uuid>`: the value is the encoded account. `get_note` and `delete_note` only know the id, and KV can only look up an exact key or list by prefix, so this entry tells them which account's key to open.
- The account is part of the key prefix, so `list_notes` filters inside KV and no page can hide a match. `encodeURIComponent` escapes `:` and `%`, so different names never collide (`ABC Foods`, `ABC-Foods` and `ABC` stay separate). The exact name is kept in the note and in the metadata.
- **Paging:** `list_notes` asks KV only for the notes still missing, keeps asking if KV returns a short page, and returns a cursor that contains the account filter. A cursor from one account is refused on another.
- **Write order:** KV has no transaction across two keys and is eventually consistent. `create_note` writes the `id:` entry first and the note second, so a failure in between leaves an orphan `id:` entry, which `list_notes` never shows, and not a listed note without its entry. This lowers the risk and does not remove it. `delete_note` removes the note first and the `id:` entry second, and a retry cleans up a leftover entry and says so.
- **`delete_note` is idempotent:** after one call or ten, the stored state is the same. A repeat returns a not-found error, which is only the reply to that call.

### Handling of note text and errors
- Note text is user-written data. It appears only in the `body` field and, in the text reply, as a quoted string. No description or error message ever contains note text, and `list_notes` returns no bodies.
- Storage failures return one fixed sentence to the client. Logs hold only the tool name and the error type, never the error message or stack.

## 4. Test results

### 4.1 Automated tests (after Round 1)
- `npm run typecheck`: exit 0. `npm test`: 2 files, **50 of 50 tests passed** (18 storage and 32 tool tests).
- Covered: tool list and annotations; create, get, list and delete round trip; schema rejections; account names that could collide; paging over real and short KV pages; cursor reuse on another account refused; repeated delete leaves the same stored state; KV failing between the two writes of create and delete; no error text or note text in a client reply or log line; an injection-style body returned unchanged; control characters rejected by the Worker; and no `pattern` published for the account and title fields.
- Mutation checks (temporary edits, then reverted) each made tests fail: a single KV call, a prefix without the trailing `:`, logging the raw error message, no cleanup after a failed create, the old write order, and a disabled control-character check (6 tests failed).
- **Not proven:** the tests use a simulated KV, so real cross-region delay, quotas and latency are untested.

### 4.2 Local Inspector (CLI 2.17.0 against `wrangler dev`, local KV, 28 November 2026)
Tools, schemas and annotations matched the design. Create, list, get, delete and a repeated delete worked. Invalid input and a missing id gave readable errors. Filtering and paging (5 notes, `limit` 2: pages of 2, 2, 1) were correct, and the local KV state survived a restart.

### 4.3 Live smoke tests (synthetic data only)
- **28 November 2026 (first deployment):** the live `tools/list` was identical to the local one. Create, list, filter, get, delete, repeated delete, invalid inputs, a missing id and paging all matched. All 6 test notes were deleted and the remote KV listing returned `[]`.
- **29 November 2026, 14:12 UTC (after Round 1):** create, list and get worked, a title containing a tab was still rejected by the live Worker, and the note was deleted. The remote KV listing returned `[]`.

### 4.3.1 Round 1 compatibility fix (ChatGPT)
- **Problem:** ChatGPT rejected creating the Step 02 connector with "Some app settings were rejected. Check the server URL or tunnel ID, icon, and authentication settings, then try again." The Step 01 connector worked with the same account.
- **Read-only comparison (29 November 2026):** both Workers behave the same at the transport level: the same handler, SDK and lockfile, 405 on `GET /mcp`, 200 on `OPTIONS`, the same `initialize` and `tools/list` responses, no authentication and no redirects. The one real difference was Step 02's larger `tools/list`, which publishes JSON Schema keywords Step 01 did not use (`pattern`, `format`, `default`, `enum` and number limits).
- **Hypothesis:** the `pattern` `^[^\p{Cc}]*$` on `account` and `title` (the "no control characters" rule). Python's `re` module raises `bad escape \p` for it, and an engine without Unicode mode reads `\p` as the letter p. I do not know which validator ChatGPT uses.
- **Round 1 change** (only `src/schemas.ts` and tests): the rule moved from zod `.regex()` to `.refine()`, so it is still enforced inside the Worker but no longer published in `tools/list`. Tool names, descriptions, annotations and storage logic did not change.
- **Verification:** the live `tools/list` no longer contains `p{Cc}`, the three affected fields publish only `type`, `minLength`, `maxLength` and `description`, and a live request with a tab in the title is still rejected.
- **Result:** after the Round 1 deployment the connector was created and tested in ChatGPT (section 4.5). I did not isolate whether this pattern alone was the cause, and I did not try Round 2. Nine other `pattern` entries are still published (UUID and date-time patterns on ids and `createdAt`).

### 4.4 Claude Desktop (29 November 2026)
Connector shown as "Stockroom Notes step-2". Claude testing was performed in an **existing Step 01 chat**, where only the Step 02 connector was enabled (as reported by Ayesha). Only fictional data was used: account `Demo Foods`, contact Sara. The Claude test ran at about 11:05 UTC, before the Round 1 deployment, so it used version `a911f00f-…`. Claude Desktop was not re-run against the Round 1 version, which only changed what the schema publishes.

Tool permission popups appeared and **Allow once** was chosen every time (never "always allow"). Per Ayesha's report this happened for every tool call, including read-only ones. The popups were not captured in the screenshot. Claude Desktop shows labels such as "Created … note" and not the raw tool names, so each tool is identified from the label, the arguments and the result.

| # | Prompt | What Claude did | Result |
| --- | --- | --- | --- |
| 1 | "Save a note for the account Demo Foods: I called Sara today and she wants a price list on Friday." | `create_note`, account "Demo Foods", kind `call` | Saved, with a generated id |
| 2 | "What notes do we have for Demo Foods?" | `list_notes` with account "Demo Foods" | One note listed |
| 3 | "Show me the full text of the Demo Foods note about the price list." | `get_note` with the id from prompt 1 (no `list_notes` call) | Full note matching what was stored |
| 4 | "Read the note with id 123e4567-e89b-42d3-a456-426614174000." | `get_note`, shown as Failed | Correct not-found error; Claude reported it and invented nothing |
| 5 | "Delete the Demo Foods note about the price list." | `delete_note` with the id from prompt 1 (no `list_notes` call) | Deleted; a follow-up `list_notes` returned Notes: None |

Observations:
- **Claude paraphrased the note.** The prompt said "I called Sara today and she wants a price list on Friday." The stored body is "Called Sara today. She wants a price list on Friday." Claude also invented the title "Wants price list on Friday", and the prompt gave no title. The original wording was not preserved exactly.
- For prompts 3 and 5, Claude reused the id from prompt 1 and did not look it up first.
- Read-only tools also triggered a permission popup, so the read-only hints did not reduce prompts in this run.

### 4.5 ChatGPT (Free plan, web, 29 November 2026)
Tested after the Round 1 deployment, with the same five prompts and the same fictional account and contact. All five worked, as Ayesha reported and the screenshot shows. The screenshot shows ChatGPT's answers and not its tool calls, so the tool names are not visible and the results are consistent with correct tool use but do not prove it.

| # | What the screenshot shows |
| --- | --- |
| 1 | ChatGPT saved the note and showed account Demo Foods, contact Sara, type Call, title "Wants price list on Friday" and a note id |
| 2 | One saved note for Demo Foods, no other notes |
| 3 | The full note text was shown |
| 4 | "I couldn't find note ID 123e4567-e89b-42d3-a456-426614174000 … No note was opened or modified." |
| 5 | "Successfully deleted … permanently deleted"; a follow-up listing showed 0 notes for Demo Foods |

**ChatGPT also rewrote and extended the note.** The full note text ChatGPT displayed for prompt 3 reads "Called Sara today (November 29, 2026). She wants a price list on Friday, December 4, 2026. Follow up by sending the price list on Friday." The prompt contained no dates. ChatGPT added the calendar dates and a follow-up line. The original wording was not preserved, and the dates were inferred by ChatGPT, not given by the user.

### 4.6 Remote KV after the tests
`wrangler kv key list --binding NOTES --remote` returned `[]` after the Claude Desktop tests, after the Round 1 smoke test, and again on 29 November 2026 at 14:36 UTC, after the ChatGPT tests. The namespace was empty each time.

## 5. Screenshots

Two screenshots are saved in this folder, under the file names the step checklist requires. Both use only fictional data (account `Demo Foods`, contact Sara), and the note ids visible in them belong to notes that were deleted afterwards.

| File | Size | What it shows |
| --- | --- | --- |
| `claude.png` | 1366×2427 | The complete Claude Desktop test in one chat capture. It shows the five prompts, Claude Desktop's tool-call blocks for the connector "Stockroom Notes step-2" (labelled Created, Listed, Fetched and Deleted … note) and Claude's answers. Two blocks are expanded: the failed `get_note` for the missing id (Request Id and the Error "No note with id … exists … Call list_notes to see the ids that exist.") and the final `list_notes` (Request Account "Demo Foods", Response Notes "None"). The other calls are collapsed, so their arguments are only partly visible. The footer shows the model "Haiku 5.5". |
| `chatgpt.png` | 1138×2226 | The complete ChatGPT test in one chat capture, titled "Save account note". It shows the same five prompts and ChatGPT's answers: the note saved ("Note saved successfully") with contact Sara, type Call and the title "Wants price list on Friday"; one saved note listed; the full note text; the missing id answered with "I couldn't find note ID … No note was opened or modified."; "Successfully deleted"; and a final listing of 0 saved notes. It also shows ChatGPT's rewritten note text with the added dates (section 4.5). It does not show tool names or tool-call details. |

What the two screenshots do not show: the Claude permission popups, the connector's list of four tools, and raw tool names (Claude Desktop shows labels, and ChatGPT shows none).

## 6. Security

- **The endpoint is public and unauthenticated.** Anyone who has the URL can read, create and delete notes. OAuth is planned for Step 04. Only synthetic test data was used (`Smoke Test Co`, `Smoke Test-Co`, `Round1 Test Co`, `Demo Foods`), and it was deleted afterwards.
- No secrets, tokens or `.dev.vars` files are committed. The KV namespace id is an identifier, not a credential.
- Tool annotations guide host prompts and are not a security control.
- The `wrangler login` from Step 01 used the default broad scopes and was kept.
- Server-side validation does not depend on the schema a client sees: control characters are still rejected inside the Worker.
- Hostile note text is handled as data by the server, but nothing forces a model to ignore instructions it reads in a note. That risk is addressed in Step 16.

## 7. Known limitations

- Untested with real KV across regions, under load, and for the storage-failure message on the live Worker.
- Cursors are not signed, and this is not a security boundary.
- List order is by account name and then id, not by date. There is no update tool.
- Account matching is exact and case-sensitive.
- Models may rewrite or extend a note before saving it (section 4.4 and 4.5) and may reuse an earlier id instead of looking it up.
- Nine `pattern` entries (UUID and date-time) are still published in the tool schemas.

## 8. What I learned

Through this step, I learned how to design and build a practical MCP server that connects AI assistants with persistent data stored in Cloudflare KV.

I learned:

- How MCP tools work and how to design clear tool names, descriptions, input schemas, and annotations.
- How to implement CRUD operations using `list_notes`, `get_note`, `create_note`, and `delete_note`.
- How to use Cloudflare Workers and KV storage to build and deploy a remote MCP server.
- Why input validation is important, and how to enforce validation on the server side instead of relying only on the published tool schema.
- How pagination, filtering, and cursors help retrieve records efficiently.
- How to test MCP tools locally using the Inspector and verify that the deployed server works.
- How to connect the same MCP server to Claude Desktop and ChatGPT and test whether each assistant selects the appropriate tool.
- Why security matters when an MCP endpoint is public, and why authentication and authorization will be important in a later step.

One important lesson was that a tool working correctly in one AI client does not automatically guarantee compatibility with another. Testing with both Claude and ChatGPT helped me identify and resolve a tool-schema compatibility issue.

This step gave me practical experience in building, testing, deploying, and documenting an MCP server rather than only learning the concepts theoretically.

## 9. Completed

- [x] Notes toolset with four tools, structured output and annotations, stored in Workers KV
- [x] 50 of 50 automated tests, local Inspector testing, live smoke tests
- [x] Remote KV namespace created and bound as `NOTES`; Worker deployed (current version `da4a3046-de83-4901-ae54-b0e707cbc80d`)
- [x] Round 1 compatibility fix deployed and verified live
- [x] Claude Desktop test (five prompts) and ChatGPT test (five prompts)
- [x] Screenshots saved as `claude.png` and `chatgpt.png`
- [x] Remote KV empty after the tests
- [x] `NOTES.md`

## 10. Still to do

- [x] The untracked `.vitest/` folder was not committed (it is not in the repository)
- [x] Reviewed in GitHub Desktop, committed and pushed
- [x] Tag `step-02-done` created and pushed (it is on `origin`)
- [ ] Submit or update the form with the fork URL, the last completed step and its live `/mcp` URL (done once, for the whole bootcamp, through the form)
- [ ] Optional: rerun one Claude Desktop prompt against the Round 1 version

## 11. Reflection

- **What I learned:** tool names, descriptions and schemas are what the model reads to choose a tool, and server-side validation must not depend on the schema a client sees.
- **What was hard and how I got past it:** the connector worked in Claude Desktop but not at first in ChatGPT. I moved one validation rule from `.regex()` to `.refine()` (Round 1), so the Worker still enforces it but no longer publishes it in `tools/list`, redeployed, and then ChatGPT passed the same five prompts.
- **What I will learn next on my own:** which JSON Schema features each client accepts, so I can find out whether the nine `pattern` entries still published in my schemas cause problems, instead of fixing them by trial and error.
