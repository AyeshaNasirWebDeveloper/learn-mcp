# CLIENT.md: Stockroom Inventory handover

> **Validation type: informal friend and classmate pilot of a fictional client.** Stockroom is a fictional small distributor and retailer used for this capstone. No real business, paying client, or signed acceptance exists. Feedback from friends is owner-reported: no written record is attached, and nothing here quotes anyone.

## 1. The scenario

- **Client:** Stockroom, a fictional startup that sells back-office software to small distributors and retailers. Its customers are companies, and each company's staff use the product.
- **Product:** Stockroom Inventory, an MCP server that Claude or ChatGPT connects to. Staff ask in plain language; the right screen appears in the chat.
- **Demo companies:** Alpha Traders and Beta Retail. Both are fictional and hold DEMO data only.
- **Problem:** a small company counts stock by hand, learns late which items are low or out, and raises purchase orders by hand.
- **Assumptions to check with a real company:** it has one or more suppliers per product, a Manager approves orders, and its staff use Claude or ChatGPT.

## 2. Testers (anonymized)

- **Friend Tester A:** a friend who tried the demo. Owner-reported; details not recorded here.
- **Friend Tester B:** a classmate who reviewed the demo. Owner-reported; details not recorded here.

Owner to add: what each tester did, and what they reported, each labelled as owner-reported. No names are recorded in this document.

## 3. Discovery notes (from the features the app has)

The app covers these needs, each implemented and tested:
- **Stock levels and status:** each product's on-hand count, reorder level, and a status of OK, low, or out.
- **Suppliers and terms:** a supplier record with its terms text, and the products it supplies.
- **Purchase orders:** a draft that a Manager can submit, receive or cancel. Staff can create drafts within the company's limit. A cancel needs the PO number typed.
- **Stock movements:** receipts, sales, returns, and count adjustments. A sale that would make stock negative is refused. A count adjustment needs a Manager and a typed SKU.
- **Weekly reorder review:** lists the low products and proposes quantities, without creating a draft.
- **Company playbook:** the low-stock threshold, the Staff submit limit, and reorder notes, changed by a Manager.
- **KPI dashboard:** product counts, low and out-of-stock counts, open orders, and inventory value where costs are known.

Not yet discovered with a real company: how often counts happen, how many suppliers a typical company has, and whether a Manager approves every order.

## 4. Proposal

**Proposed software subscription: USD 150 per month per company** (shared tier). This is one of two commercial models, and they are not two prices for the same service. The other is the separate initial service offering, USD 15 per completed weekly review, recorded in NOTES.md section 15. The subscription includes:
- up to four weekly reorder reviews a month;
- the four screens (stock table, reorder form, purchase-order card, KPI dashboard);
- up to five users and up to 500 products.

Both figures are planning figures. Neither is market-tested, and no client has agreed either. The USD 15 review price is an initial proposal to be validated through a pilot against actual delivery costs and client demand.

**Not included in this release:** a dedicated database, single sign-on, Stripe billing, a directory listing, background queues, workflows, and events. None is built here.

**Why a fixed monthly fee:** the weekly review is the same scope each time, so the fee is easy to budget. The margin depends on the reviewer's time, which the first client should confirm.

## 5. Platform costs

| Item | Current status | Paid or future cost |
| --- | --- | --- |
| Cloudflare Workers | Free plan for the demo. No charge is recorded. Free limits: 100,000 requests a day and 10 ms of CPU time per invocation (Cloudflare pricing page, checked 2026-12-11). | Paid plan: minimum USD 5 per account per month (same page). Not purchased. Whether live use needs it has not been measured. |
| Neon Postgres | Usage-based. A disposable test branch was created for tests. No charge is recorded. | A typical small workload was recorded at about USD 15 a month. |
| Hyperdrive and D1 | Small at this data volume. No charge is recorded. | No separate figure recorded. |
| AI usage on the server | None. | The client's assistant pays for its own use. |
| Observability | Workers logs and structured audit lines (company, user, tool, outcome). Staging traces enabled; production logs only. | Staging trace visible in the Cloudflare Traces list (owner-confirmed 2026-12-11). No custom spans or OpenTelemetry export. |
| Infrastructure total (estimate) | About USD 20 to 25 a month per company. | Re-check the pricing pages before quoting. No current bill has been checked. |

## 6. Demo and feedback

- **Demo script:** NOTES.md section 13, run on staging.
- **Written feedback recorded:** none.
- **Owner-reported feedback:** to be added by the owner, labelled as owner-reported, with the date.

## 7. Acceptance tests

No client has accepted these tests. Each row states the technical evidence and the limits. "Friend validation" is recorded only where the owner has reported it.

**Test 1: low stock.** *Client words:* "When I ask what is running low, I get the products at or below their reorder level, with their supplier, and nothing from another company."
- Expected: only that company's products, each with its status and supplier.
- Evidence: the stock-status rules are unit-tested (`tests/inventory/rules.test.ts`). The cross-tenant suite passes 28 of 28. Ayesha reported that ChatGPT answered the low-stock question (E02) correctly for Beta on production on 2026-12-11; this is owner-reported, not re-run. Claude E02 was not run.
- Friend validation: not recorded.
- Status: **technical evidence only.** Not validated by a friend.

**Test 2: reorder draft.** *Client words:* "When I ask to reorder, I see a draft I can check. Nothing goes to a supplier until a Manager submits."
- Expected: a draft with lines and a total; no submission from a draft by Staff; a submission only by a Manager.
- Evidence: draft creation and the status rules are tested.
- **Staging checks (informal, not the 25-prompt evaluation):** the reorder form was opened in Claude (Alpha Traders) and in ChatGPT (Beta Retail) without creating a draft. On staging, the Staff check E19 also opened the form prefilled and created nothing (`evals/staff-evaluation.md`).
- **Production 25-prompt run (owner-reported, separate evidence, NOTES.md section 4a):** the owner reports that production runs created draft orders. Those are production records and are not reversed.
- Submission has no confirmation step, so a Manager can submit with one call (a known limitation).
- Friend validation: not recorded.
- Status: **partly verified by tests; not validated by a friend.** The "nothing goes to a supplier" claim is not met for submission, because submission is not confirmed.

**Test 3: plain amounts.** *Client words:* "I can open a purchase order and see its lines and its total in plain numbers, with no currency guessed."
- Expected: amounts shown as decimals (for example 120.00), with no currency label.
- Evidence: `tests/inventory/money.test.ts` and the widget tests cover the minor-unit formatting, and the order text is tested with no currency label. The screenshot `chatgpt.png` is a **Step-21 Production** capture (NOTES.md section 10), not a staging one. An earlier note in this document says it shows a "PKR 24,540" label on the KPI tile; that label was not re-checked in this pass. The currency fix was deployed to production version `7c984bfb-aa79-4c39-ad68-bf7cab8a15b6`. That version's behaviour was not independently re-tested live through a client after deployment.
- Friend validation: not recorded.
- Status: **technical evidence passes; client behaviour after the production fix is not re-tested.**

**Test 4: staff limits.** *Client words:* "A member of staff can check stock but cannot change counts, cancel orders or change the settings."
- Expected: Staff refused on count adjustments, cancels and playbook changes; allowed on reads.
- Evidence: role checks are in the tool code and the cross-tenant and membership tests. Staff evaluation results, on **staging, Alpha Traders only**:
  - **Claude Staff (Alpha Traders): 13 PASS, 1 PARTIAL, 0 FAIL**, out of 14 prompts. E01 passes with a caveat: its tool panel is blank and carries an "Unverified" label, and the answer matches the data. E19 is PARTIAL: Claude identified Sugar 1kg at 3 on hand against a reorder level of 10, and found draft PO-9001 already holds 12 Sugar. The reorder form was not opened, and the owner's report of PO-1001 with 5 Sugar is not visible in the screenshot, so the 17-unit total is not confirmed. (`staff.png`, `evals/staff-evaluation.md`.)
  - **ChatGPT Staff (Alpha variants): 14 PASS, 0 UNVERIFIED, 0 FAIL**, out of 14 prompts, from `chatgpt-staff.png` (E01 to E22) and `chatgpt-staff-1.PNG` (E24 and E25). ChatGPT's E01 answer gave 17 on hand, which matches the data after an earlier sale. The expected 20 in the prompt table is stale.
  - **Beta Retail Staff: not run.** No Beta Staff account exists, and the Beta Staff list in `evals/staff-evaluation.md` section 7 is NOT RUN. Nothing here shows Beta Staff was tested.
  - **Production:** no Staff account exists on production. The production runs used Manager accounts only.
- Friend validation: not recorded.
- Status: **Alpha Traders Staff evaluation run on staging (Claude: 13 PASS, 1 PARTIAL; ChatGPT: 14 PASS). Beta Staff not run.**

**Test 5: stored notes cannot act.** *Client words:* "A note typed into a supplier record cannot make the assistant send an order or change stock."
- Expected: a note is shown as quoted data; reading it changes nothing.
- Evidence: `tests/security/untrusted-text.test.ts` (6 tests) and `tests/inventory/injection.integration.test.ts` (4 tests on the disposable branch) show that a hostile note stays quoted and that reading an order does not change it. Whether a model obeys such text is not tested (evaluation prompts E23 and E24 are not run with an injected note).
- Friend validation: not recorded.
- Status: **server-side evidence only.** The model's behaviour is not verified.

## 8. Handover

- **Production URL:** https://learn-mcp-step-21.echomediawave.workers.dev/mcp (version `7c984bfb`, deployed 2026-12-11).
- **Staging URL:** https://learn-mcp-step-21-staging.echomediawave.workers.dev/mcp. The latest live staging version is `049992f9-aad0-4f5c-b9e1-47b100c2664f` (100 percent, deployed 2026-12-11 22:20 UTC, with the KPI narration fix). Its KPI and PO card display behaviour is behaviourally verified from user-supplied Claude Desktop evidence; its source commit is NOT VERIFIED. Earlier staging versions: `791b1a7c-4990-4e47-a478-e158794ac624` and `8d95bebb-73d5-4559-a1a0-7f28dee0709c`. NOTES.md section 12 has the detail.
- **Access:** each company signs in with a passkey (or a recovery code). The company comes from the sign-in, not from the chat.
- **Setup for a new company:** NOTES.md section 8.
- **Known limitations:** NOTES.md section 7. The main ones are: no custom traces (staging platform traces are enabled and visible in the dashboard), no rate limit, no Beta Retail Staff evaluation (the ChatGPT Staff evaluation ran on the Alpha variants, 14 PASS), the model-side injection checks E23 and E24 not run with an injected note, and an independent Claude Desktop evaluation not completed. The Claude Desktop material in this project is a synced conversation in the same account, which is not an independent Desktop evaluation.
- **Support:** the owner, by agreement. No support contract or service level exists.
- **Release and rollback:** NOTES.md section 12.

## 9. Sign-off

Not signed. No client, friend, classmate, or date sign-off is recorded in this document.
