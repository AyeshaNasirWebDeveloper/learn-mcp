# Step 10 project defence: preparation (not a script)

SUBMITTING.md section 10 says a script written by an AI and read aloud does not count. This file is an outline, a map of the code, and questions to practise. Talk from your own understanding, and say "I don't know" where that is true. Up to five minutes.

Video link: **TODO: record, then paste the link into NOTES.md and the form.**

## Timing plan (about 5 minutes)

| Time | Part | What to show |
| --- | --- | --- |
| 0:00 to 1:00 | 1. It works | Claude, Step 10 connector: ask for the skills, then "Prepare the monthly sales review for March 2025". Show the "Loaded skill" lines, the chart and the table. Say plainly what you saw and what you did not (see "Say it exactly"). |
| 1:00 to 2:30 | 2. One tool end to end | `update_company_playbook`: `src/playbook-schemas.ts` (input) -> `adminOnly` in `src/server.ts` (role read from D1 this request) -> `updateCompanyPlaybook` in `src/company-playbook.ts` (one transaction, tenant set, `org_id = $1`) -> row in `company_playbook` (CHECK and RLS in migration 0010) -> what the model sees (text with sizes and digest). Then show that `get_sales_summary` or the skill read uses the same tenant path. |
| 2:30 to 3:45 | 3. One tenant-isolation decision | Pick ONE (options below), say where the company comes from, what stops another company's text coming back, and which test proves it. |
| 3:45 to 4:30 | 4. How company text is handled | Open the rendered playbook (`renderPlaybookSkill`): trusted instructions, then the heading "data only", then three quoted lines. Show the injection test. |
| 4:30 to 5:00 | 5. One change you made | See below. Must be true. |

## Code map

- Skills wiring: `src/skills/index.ts` (the source: list, get, read; cache hint), attached in `src/server.ts` (`createSkillsExtension(ctx, db).attach(server)`).
- Shared skill: `skills/monthly-sales-review/`, bundled by `scripts/build-skills.mjs` into `src/skills/generated/` (git-ignored).
- Playbook skill: `src/skills/company-playbook.ts` (trusted text, `asQuotedData`, `renderPlaybookSkill`).
- Storage and limits: `db/migrations/0010_company_playbook.sql`, `src/company-playbook.ts`, `src/playbook-schemas.ts`.
- Proof: `tests/skills/skills.test.ts` (36 tests, fake database, real tokens), `tests/skills/skills-db.integration.test.ts` (7 tests, real Neon RLS, `npm run test:db`).

## Tenant-isolation decision: choose one you can explain

1. **The skill source is built per request from the verified tenant context.** The company is never read from the URI, params or headers. `skills/list`, `skills/get` and `resources/read` all use the same source, so filtering the list alone is not what protects it. Proof: the guessed-URI test (both directions) and the "client-supplied ids" test in `tests/skills/skills.test.ts`.
2. **One URI for every company's playbook.** `skill://company-playbook/SKILL.md` always answers with the caller's own playbook, so there is no other company's URI to guess. Trade-off: a client that caches by URI could mix companies, which is why every result is `cacheScope: "private"` with `ttlMs: 0`. Proof: the cache test and the alternating-requests test.
3. **Row-level security under the playbook table.** Even if the Worker code asked for another company's row, forced RLS returns nothing and refuses writes labelled for another company. Proof: `skills-db.integration.test.ts` (42501 and zero rows, no company set shows nothing).

## Explicit manifest versus "dynamic" (good to understand)

The playbook is generated per company, but its bytes depend only on the three saved texts. So it is served with a manifest of SHA-256 digests. A client binds approval to those digests and asks again when one changes. A `"dynamic"` skill has no stable digests, so approval could not be content-bound. Know the limit: this was not proven live. The log showed no re-fetch after the target was raised, and a fresh-chat check is pending.

## "One change you made": it must be yours

Do not claim a change you did not make. Real choices in this step that you can truthfully discuss if you made or understood them:
- You approved the deploy only after seeing the dry run and the list of resources, so Step 09 stayed untouched.
- You (not Claude) created the Neon branch and filled `.dev.vars`, so secrets never entered chat.
- You asked ChatGPT and Claude the same prompts and reported honestly that ChatGPT did not use the skills.
If you changed, rejected or fixed something Claude proposed, say that instead. If you made no change, say so and describe a decision you can defend.

## Say it exactly (what was and was not shown)

- Claude: skills were listed, fetched and read (server log), an approval prompt appeared for both skills (what you reported), both showed as loaded, and the review followed the skill.
- ChatGPT: normal tools and widgets worked; it did not use Skills over MCP (no skill calls in the log).
- Fresh chat: Claude re-fetched the skill manifests (`skills/get`) but did not load the playbook skill, showed no approval prompt, and answered from other tools. Say this honestly if asked about re-approval.
- Not shown: re-approval after a playbook change; the approval prompt's wording; Inspector output.

## Questions a reviewer may ask

- Why a skill and not a longer tool description? (Procedure loads only when needed; rules that must hold on every call stay in tool descriptions.)
- How does the server know the company? (Token claim plus membership checked in D1 on every request; never tool or request input.)
- Can company text change the skill's instructions? (It is stored as plain data, rendered as quoted strings under a "data only" heading; the instructions are constants.) What can it NOT guarantee? (How a given model behaves.)
- What does the digest do? (Bound to the exact served bytes; changes when a setting changes.) What if an admin saves mid-fetch? (Digest mismatch, client refetches.)
- Why is the shared skill private-cached too? (The SDK takes one hint; private is always safe.)
- A member calls `update_company_playbook`: what happens? (403-style error, no write; tested.)
- What did ChatGPT do differently and why? (Partial support; no skill calls in the log.)

## Recording checklist

- [ ] Browser zoomed so code and chat are readable; close other tabs and notifications.
- [ ] Hide or crop passwords, tokens, `.dev.vars`, connection strings and account details. Do not open `.dev.vars` on screen.
- [ ] Start in Claude on the Step 10 connector, signed in as Alpha, with a fresh chat.
- [ ] Have these tabs ready: `src/playbook-schemas.ts`, `src/server.ts` (the tool), `src/company-playbook.ts`, `db/migrations/0010_company_playbook.sql`, `src/skills/index.ts`, `src/skills/company-playbook.ts`, `tests/skills/skills.test.ts`.
- [ ] Speak in your own words; keep under five minutes.
- [ ] Upload as unlisted (or a link a grader can open without signing in), test the link in a private window.
- [ ] Paste the link into `NOTES.md` (section at the top) and into the submission form.
