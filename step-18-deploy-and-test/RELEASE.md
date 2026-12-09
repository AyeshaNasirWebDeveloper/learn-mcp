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

## Before a release

- [ ] Version: bump `version` in `package.json` (semver: breaking tool change = major) and add a line to the changelog below.
- [ ] Breaking tool change (renamed field, removed tool)? Keep the old field or tool for one release and say so in the changelog.
- [ ] CI is green on main: tests, typecheck, architecture check, retrieval eval.
- [ ] Staging deployed by CI, staging smoke test passed.
- [ ] Cross-tenant suite passed against the staging Neon branch.
- [ ] Eval gate passed (pass rate at or above the gate; report kept as a CI artifact).
- [ ] Any new Neon migration was applied to staging first, then to production, before the production deploy.
- [ ] The cross-client test plan (`TEST-PLAN.md`) passed on staging.
- [ ] Note the current production version id: `npm run deployments:production`.

## Release

1. Approve the `deploy-production` job in GitHub (Actions → the run → Review deployments).
2. CI deploys and runs the production smoke test.
3. **Gradual rollout (optional, for risky changes):** upload without deploying, then split traffic:
   ```
   npm run versions:upload:production
   npx wrangler versions deploy <new-version-id>@10% <old-version-id>@90% --env production
   ```
   Watch for an hour, then move to 100%.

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

- 1.0.0 (Step 18): staging and production environments, per-environment secrets, CI/CD with staging smoke, cross-tenant and eval gates, manual production approval.
