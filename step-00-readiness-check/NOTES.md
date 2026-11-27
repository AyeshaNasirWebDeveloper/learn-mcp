# Step 00: Readiness Check Notes

Readiness self-assessment for the CCDV-F Bootcamp Part I, completed on 27 November 2026. Step 00 is not graded and has no live server URL.

## Environment

| Tool | Version | Requirement |
| --- | --- | --- |
| Node.js | v24.21.0 | 24 or later (met) |
| npm | 12.2.0 | Any recent version |
| Git | 2.43.0 | Installed (used by Claude to read changes) |
| Wrangler (via `npx`) | 4.169.0 | Prints a version |
| GitHub Desktop | Installed and signed in | Used for all commits, tags and pushes |

Repository setup:

- Local clone: `D:\learn-mcp`, branch `main`
- `origin`: `https://github.com/AyeshaNasirWebDeveloper/learn-mcp` (my fork)
- `upstream`: `https://github.com/panaversity/learn-mcp.git` (bootcamp repository)
- Fork synced with upstream before starting

## Readiness checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Pending: completed once the `step-00-done` commit, tag and push are done in GitHub Desktop | None required |
| 2. The terminal | Yes, first attempt | None required |
| 3. Reading TypeScript | Yes, first attempt | None required |
| 4. HTTP, JSON and APIs | Yes, first attempt | None required |
| 5. SQL basics | Yes, second attempt | Book 19.2 (tables, rows and keys) and 19.3 (reading SQL: joins, grouping and aggregation) |
| 6. Keeping secrets safe | Yes, first attempt | None required |
| 7. Working with Claude in a Claude project | Yes, first attempt | None required |

### Notes on individual checks

- **Check 2:** An environment variable set with `$env:` exists only in the PowerShell process that set it, so a new terminal window starts without it.
- **Check 5:** First attempt reached the correct result (`Karachi Foods | 500`) with incorrect reasoning about customer IDs. After the reading, I could explain that each order's `customer_id` references exactly one `customers.id`, that `WHERE` filters rows before `GROUP BY` aggregates them, and why Lahore Traders is excluded.
- **Check 7:** The `build-mcp-server` skill recommends a remote MCP server over Streamable HTTP for a server that Claude and ChatGPT reach over the internet. The bootcamp uses `createMcpHandler` rather than the `McpAgent` class shown in the skill's Cloudflare reference.

## Permissions and working boundaries

- An instruction such as "never commit or push" is not a technical restriction. Git and the saved Git credentials on this machine may allow a push (not tested), so the real boundary is the permission mode and my approval of each command.
- The agent's shell access is not limited to the repository folder, and it can read any file in the repository, including a future `.dev.vars`. Secrets need explicit protection (for example a deny-read rule) and must never be pasted into chat.
- I review the permission mode before each step, approve commands individually, and perform all commits, tags and pushes myself in GitHub Desktop.
