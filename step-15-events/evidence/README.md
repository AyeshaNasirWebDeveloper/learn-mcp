# Step 15: Evidence

Screenshot evidence for the Step 15 two-company Events test.

## Layout

- `claude-alpha/`: screenshots from Claude, signed in as Alpha Traders Admin (shared tier).
- `chatgpt-beta/`: screenshots from ChatGPT, signed in as Beta Retail Admin (dedicated tier).
- `claude.png` and `chatgpt.png`: final submission screenshots, copies of the best-fit evidence from the client folders.

## Evidence by claim

- Tenant routing — `tenant-routing.png`: Alpha shared -> `neondb`; Beta dedicated -> `HYPERDRIVE_ENTERPRISE` -> `stockroom_enterprise`; D1 mapping and Worker routing verified.
- Cross-tenant isolation — `cross-tenant-isolation-1.png`, `cross-tenant-isolation-2.png`: cross-tenant probes returned empty in both directions.
- Database verification — `database-order-event-verification.png`: all three real orders, their order items, matching event IDs, `payload.order_id`, timestamps and published status.
- Final test summary — `final-test-summary-1.png`, `final-test-summary-2.PNG`: verified tests, live Claude/ChatGPT results and limitations.
- Claude / Alpha — `claude-alpha/*.PNG`: authentication, initialization, available tools, company context, list orders, order creation and event verification; final submission copy `claude.png`.
- ChatGPT / Beta — `chatgpt-beta/*.PNG`: authentication, initialization, available tools, company context, events verification, list orders, order creation; final submission copy `chatgpt.png`.

## Naming note

The suggested zero-padded names in the Step 15 final report are suggestions. The files currently in this folder keep their actual names; no renaming is required.

## Submission screenshots

- `step-15-events/claude.png`: final submission screenshot for Claude (copy of the best-fit Claude evidence).
- `step-15-events/chatgpt.png`: final submission screenshot for ChatGPT (copy of the best-fit ChatGPT evidence).

Keep screenshots small, crop out anything private, and keep the originals alongside the copies.