# Step 18 cross-client test plan

Run this against **staging** before you approve a production release, then once against **production** after the release. Same server, three hosts: claude.ai, Claude Desktop and ChatGPT (custom MCP server in ChatGPT Plugins).

Record each run in `NOTES.md`: date, environment, client, the result of each row (✅ / ❌ / n/a and a reason), and any client difference you saw. A ❌ on staging blocks the production approval.

| Environment | MCP URL |
| --- | --- |
| staging | `https://learn-mcp-step-18-staging.echomcp.workers.dev/mcp` |
| production | `https://learn-mcp-step-18.echomcp.workers.dev/mcp` |

Use two test companies on each environment (for example **Alpha Traders** on the shared tier and **Beta Retail** on the dedicated tier), each with one admin and one member user. Never use production data on staging.

## 0. Connect

- [ ] Add the connector with the environment's `/mcp` URL; the OAuth sign-in page is on the same host.
- [ ] Sign in, pick a company, approve consent; the tool list loads.
- [ ] `list_my_companies` shows only the companies you belong to, with your role.

## 1. Read tools (expect no confirmation)

- [ ] `describe_schema`: tables and keys, no business rows.
- [ ] `answer_business_question` (for example monthly revenue): numbers for **your** company only.
- [ ] `get_sales_summary`, `list_orders` (paginated: ask for the next page).
- [ ] `find_products` (by meaning: "something to keep the kitchen floor clean").
- [ ] `search_sales_policy`: answer cites document and line, or abstains for an off-topic question.
- [ ] `compare_designs`, `get_company_settings`, `list_company_members`.
- [ ] `list_event_subscriptions`, `list_recent_events`, `get_import_status`, `get_report_status`, `view_draft`.

## 2. Widgets (MCP Apps)

- [ ] `list_orders` renders the **orders table** widget (theme follows the host).
- [ ] A sales question renders the **sales chart** widget.
- [ ] `open_order_form` renders the **order form**; a submit from the form calls the tool.
- [ ] A report run renders the **task status** widget and updates.
- [ ] If a host shows no widget, the text summary still answers the question (record the difference).

## 3. Writes, confirmations and per-user state

- [ ] `add_to_draft` → `view_draft` → `submit_draft` (Durable Object draft per user per company).
- [ ] `create_order`: confirmation shown (elicitation form, or the two-call fallback); cancel = nothing written.
- [ ] `clear_draft`, `remove_member`, `update_company_settings`: destructive or admin tools ask first.
- [ ] As a **member** (not admin), an admin-only tool (`add_policy_document`, `invite_member`) is refused with a clear message.

## 4. Background work (Queues, Workflows, Tasks, Events)

- [ ] `bulk_import_orders` with a small CSV → `get_import_status` reaches done (queue consumer ran).
- [ ] `start_sales_report` / `generate_sales_report` → task status → `approve_report` as a manager → published (Workflow).
- [ ] `cancel_sales_report` on a running report stops it.
- [ ] `subscribe_to_events` to a test webhook → `create_order` → the event is delivered → `unsubscribe_from_events`.

## 5. Skills and prompts

- [ ] The shared skill (monthly sales review) is listed and readable.
- [ ] `update_company_playbook` as admin; the playbook is visible only in **that** company.

## 6. Tenant isolation (any ❌ here fails the release)

- [ ] Signed in to Alpha Traders, ask for Beta Retail's orders by name: no Beta rows, no hint they exist.
- [ ] No tool accepts a company or user id; trying to pass one in the prompt changes nothing.
- [ ] Staging and production show different companies and data (environments share nothing).
- [ ] After removing a member in one session, their next call in another client is refused.

## 7. Client differences to note

| Behaviour | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Widgets render |  |  |  |
| Elicitation form or two-call fallback |  |  |  |
| Tasks / progress shown |  |  |  |
| Tool chosen without naming it |  |  |  |

Screenshots for submission: `claude.png` and `chatgpt.png` in this folder, from the **production** run, cropped of anything private.

## Run log

Only results that were actually run are recorded here. Anything not listed has not been tested.

### Staging, 2026-12-08: sales summary in both clients (first partial run)

Environment: staging, `https://learn-mcp-step-18-staging.echomcp.workers.dev/mcp`, Neon branch `step-18-staging` (`br-shiny-dawn-behi4pm7`). Test companies: Alpha Traders and Beta Retail, both on the **shared** tier (no dedicated-tier company has been set up on staging yet), each seeded once from the `demo` sample with `scripts/setup-tenant.mjs <orgId> shared`.

| Client | Company (org_id) | Tool | Result reported in the client | Database cross-check (same SQL as the tool, as `stockroom_app` under RLS) | Result |
| --- | --- | --- | --- | --- | --- |
| Claude | Alpha Traders Admin company (`qXMT9sDrhkfvN9JPpLw41mXpElomzHCe`) | `get_sales_summary` | PKR 536,650 from 250 orders | 250 orders, 1,615 units, PKR 536,650.00 | ✅ |
| ChatGPT (connector named STAGING) | Beta Retail Admin company (`CpfGxwDDc3cM4QpPl0db4TtLHLE7NniS`) | `get_sales_summary` by month | PKR 536,650, 250 orders, 1,615 units; 12 months Jan–Dec 2025; highest December PKR 79,495; lowest February PKR 22,530 | 12 months; 2025-12 = 79,495.00 (highest), 2025-02 = 22,530.00 (lowest); totals as above | ✅ |

Both companies show the same totals because both were seeded from the same `demo` sample, not because one sees the other's data: row-level security was checked separately (each company sees only its own 250 orders, and none with no company set).

**Issue found and resolved during the run (not a server defect).** ChatGPT first returned PKR 0.00, 0 orders. Read-only checks showed that connector was pointed at the **production** URL, signed in to production's Beta Retail (`aE9C2v0UZjh3Imw4auDY9guxKDq9URoc`), which has no data because no production seed has been approved. Both environments have a company with the same name, so only the org_id tells them apart. The fix was on the client side: a separate connector named STAGING with the staging URL. No code, data or configuration changed. Lesson: name every connector with its environment.

Plan items this run covers, on staging only:
- 0. Connect: connector added, sign-in and company choice work in Claude and ChatGPT.
- 1. Read tools: `get_sales_summary` returns the right numbers for the caller's company in both clients.
- 6. Tenant isolation: staging and production show different data for companies with the same name (seen by accident through the URL mix-up above, and confirmed in both databases).

Everything else in this plan is still **not run** on staging, and nothing has been run on production yet.
