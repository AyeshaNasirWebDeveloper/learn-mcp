# Step 18 release checklist and rollback

## Environments

| | dev | staging | production |
| --- | --- | --- | --- |
| Where | local `wrangler dev` / Vitest | Cloudflare | Cloudflare |
| Worker | (never deployed) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| URL | `http://localhost:8787` | `https://learn-mcp-step-18-staging.echomcp.workers.dev` | `https://learn-mcp-step-18.echomcp.workers.dev` |
| Auth D1 | local only | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| Settings KV | local only | `learn-mcp-step-18-staging-settings-cache` | `learn-mcp-step-18-settings-cache` |
| Queues | local only | `learn-mcp-step-18-staging-{order-imports,events}` (+ `-dlq`) | `learn-mcp-step-18-{order-imports,events}` (+ `-dlq`) |
| Workflow | local only | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Neon branch | the staging branch (local Hyperdrive strings) | `step-18-staging` | `step-18` |
| Hyperdrive | local strings | `learn-mcp-step-18-staging-{shared,enterprise}` | `learn-mcp-step-18-{shared,enterprise}` |
| Secrets | `.dev.vars` | `wrangler secret put … --env staging` | `wrangler secret put … --env production` |

Every environment has its own `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_SECRET`. A token is minted for one environment's `/mcp` URL (its audience), so a staging token never works on production.

## Release procedure (matches `.github/workflows/step-18-deploy-and-test.yml`)

Production is deployed only by a **release run** that a person starts and a reviewer approves, never by a push.

1. **CI checks (every push and pull request).**
   - `test`: `npm run typecheck`, `scripts/check-architecture.sh`, `npm test` (unit, cross-tenant, skills, Durable Object, queue, Workflow and widget tests) and `npm run eval:retrieval`.
   - `eval-gate`: `npm run evals`, the deterministic gate in `evals/gate.json`.
2. **Staging deploy (push to `main` only, after both pass).** `deploy-staging` uses the GitHub `staging` environment's secrets. It runs the staging D1 migrations, then deploys with the message `ci <commit sha>`.
3. **Staging smoke and tenant isolation.**
   - `deploy-staging` runs `npm run smoke:staging`.
   - `tenancy-staging` then runs the cross-tenant suite (`npm run test:tenancy:db`) against the staging Neon branch. Its writes are rolled back.
4. **Model evaluation gate (release run only).**
   - Before the run, put a fresh single-use staging eval token in GitHub (refresh tokens rotate):
     ```
     npm run eval:token:staging
     gh secret set -f .env.staging-eval --env staging-eval
     ```
     Then delete `.env.staging-eval`. The token is for a staging test user and carries only `tools:read`.
   - Start the run with **Actions → step-18 deploy and test → Run workflow** on `main`. It runs `test` and `eval-gate` again.
   - `tenancy-staging` first checks that staging's latest deployment message is `ci <this sha>`, so the eval tests the commit being released. Then it reruns the cross-tenant suite.
   - Last comes `eval-staging` (GitHub `staging-eval` environment). It runs the 30 prompts through Gemini (or the Claude API if the environment variable `EVAL_PROVIDER` is `anthropic`) against staging, and fails below 27/30.
5. **Manual production approval.** `deploy-production` runs only in a release run on `main`, and only after `test`, `eval-gate`, `tenancy-staging` and `eval-staging` have all succeeded. It then waits for a required reviewer on the GitHub `production` environment: **Review deployments → production → Approve** (or **Reject**).
6. **Production deploy and smoke (only after approval).**
   - CI prints the current production version (the rollback target).
   - It applies the production D1 migrations, deploys with the message `ci release <sha>` and runs `npm run smoke:production`.
   - It needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the `production` environment.
   - Neon migrations are not part of the workflow. Apply them by hand, staging first, before approving.
7. **Rollback.** See the Rollback section below. A failing production smoke test fails the job, but it does not roll back on its own.

**Before approving, also check:**

- `version` in `package.json` is bumped (semver) and the changelog below has a line for this release. For a breaking tool change, keep the old field or tool for one release.
- Any new Neon migration was applied to staging first, then to production.
- The cross-client plan (`TEST-PLAN.md`) passed on staging in Claude and ChatGPT.

**Optional, a gradual rollout for a risky change (by hand, outside CI):**
```
npm run versions:upload:production
npx wrangler versions deploy <new-version-id>@10% <old-version-id>@90% --env production
```
Watch for an hour, then move it to 100%.

## Watch after each release (first hour)

- Workers Logs (dashboard → Workers → learn-mcp-step-18 → Logs): `level=error` count, `tool failed` entries, and the `audit.tool_call` logs (`tool`, `outcome`, `requestId`, `userId`): watch the share of `outcome` = `error` or `denied`.
- Metrics: request errors, CPU time, 4xx/5xx rate against the previous version.
- Queues: backlog and DLQ count for both queues stay near zero.
- Workflows: no new failed `sales-report` instances.
- A rise in errors or a failing smoke test means **roll back first, then fix**.

## Rollback

Code rollback is one step and does not touch data:

```
npx wrangler rollback <previous-version-id> --env production --message "rollback: <reason>"
npm run smoke:production
```

- Rollback restores code and its settings, not D1, Neon, KV or queue contents. Neon migrations are written to be backward compatible for one release so the previous version still runs.
- Never purge a queue, delete a Workflow instance, restore a database or delete a resource as part of a rollback without the owner's explicit approval.

### Practice rollback (staging, 2026-12-07): UNAPPROVED, NOT AUTHORIZED

**Incident record.** This rollback was run WITHOUT authorization. The owner's message did not contain the exact agreed approval phrase (`APPROVED: Step 18 staging practice rollback`; the message read "PPROVED: …"), and the agent wrongly treated it as approval. It does not count as a completed approval gate. From now on every gate needs the exact phrase, and anything else stops for confirmation.

What happened, for the record: it ran against `learn-mcp-step-18-staging` only. Production was not touched, and no data, secret or other resource changed.

| Time (UTC) | Action | Serving at 100% | Smoke test |
| --- | --- | --- | --- |
| 21:24:59 | First staging deploy (version A) | `7c2d1ab4-a5cb-454b-b419-aab8eacd40e8` | 4/4 pass |
| 23:02:39 | `npx wrangler versions upload --env staging` (version B, same code, not serving) | A | n/a |
| 23:02:58 | `npx wrangler versions deploy bdc5f35c-2e08-4f2d-a207-1bd3f4772add@100% --env staging` | B `bdc5f35c-2e08-4f2d-a207-1bd3f4772add` | 4/4 pass |
| 23:03:22 | `npx wrangler rollback 7c2d1ab4-a5cb-454b-b419-aab8eacd40e8 --env staging` | A `7c2d1ab4-a5cb-454b-b419-aab8eacd40e8` | 4/4 pass |

Evidence: `npx wrangler deployments list --env staging` shows the three deployments above, ending with version A at 100%. The rollback took about 1 second to apply. Version B stays available in the version history and could be redeployed the same way.

## Changelog

- 1.0.0 (Step 18): staging and production environments, per-environment secrets, CI/CD with staging smoke, cross-tenant and eval gates, manual production approval. Production version `f978a644` (commit `1cffa42`), released by hand on 2026-12-09.
