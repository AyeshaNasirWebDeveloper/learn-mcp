# Step 20: Distribution (directory submission materials)

**Status: prepared, not submitted.** Nothing here has been sent to Anthropic or OpenAI. The server is not listed, approved or published anywhere. The Step 20 Worker is not deployed yet, so no URL below has been verified.

Requirements were read from the official pages in December 2026. Re-read them before any submission, because they change:

- Claude: <https://claude.com/docs/connectors/building/submission>, <https://claude.com/docs/connectors/building/review-criteria>, <https://claude.com/docs/connectors/building/directory-vs-custom>
- OpenAI: <https://developers.openai.com/plugins/deploy/submission> and the plugin guidelines linked from it
- The `build-mcp-app` skill's `references/directory-checklist.md`

Status words: **Done** (in the code and covered by tests), **Drafted** (written here, not published), **Missing** (does not exist yet), **Check** (must be verified on the live server or by reading the current rules again).

## Recommendation

Use Stockroom as a **custom connector** (Claude) and a **custom MCP server** (ChatGPT) first. Do not apply to a public directory yet. A custom connection needs no review and fits a product whose customers are a known set of companies. A public listing needs a real support address, published legal pages, a reviewer account, verified production behaviour and, for ChatGPT, a separate listing deployment without upgrade promotion.

## Server details

| Item | Value |
| --- | --- |
| MCP endpoint | `https://learn-mcp-step-20.echomcp.workers.dev/mcp` (planned, **not deployed, not verified**) |
| Transport | Streamable HTTP |
| Authentication | OAuth 2.0 (authorization code with PKCE) from this server's Better Auth; Dynamic Client Registration; the user picks one company at consent |
| Discovery | the server's OAuth metadata under `/.well-known/` (**Check** on the live server) |
| Scopes | `tools:read`, `tools:write`, `tools:admin` |
| Stripe webhook | `https://learn-mcp-step-20.echomcp.workers.dev/stripe/webhook` (test mode only) |

No client secret, API key or token belongs in a submission form field other than the one the directory provides for reviewer credentials.

## Claude Connectors Directory checklist

| Requirement | Status | Notes |
| --- | --- | --- |
| Remote server over HTTPS | Check | Needs the deployment |
| OAuth 2.0 | Done | Verified in earlier steps; re-check on this Worker |
| Every tool has a `title` and `readOnlyHint` or `destructiveHint` | Check | Run `tools/list` on the live server. The criteria expect `destructiveHint: true` on tools that modify data, so each write tool marked `false` needs a justification or a change |
| Tool names of 64 characters or fewer | Done | The longest names are well under the limit |
| Descriptions are accurate, with no instructions that steer the model beyond the tool | Check | Review all tool descriptions before submitting |
| No tool that moves money | Check | `upgrade_plan` only opens Stripe Checkout, and the person pays on Stripe. State this clearly, or leave the tool out of the listing deployment with `UPGRADE_PROMOTION=off` |
| Inline widgets: at most about 500px high, touch targets of 44pt, WCAG AA contrast, host theming | Check | Widgets use the host's theme variables. Size and contrast have not been measured |
| Public documentation URL | Missing | |
| Privacy policy URL | Drafted | Text below, not published. A missing policy means rejection |
| Support contact | Missing | Needs a real address |
| Icon | Missing | |
| 3 to 5 PNG screenshots of the app responses, at least 1000px wide, with the prompts | Missing | See Screenshots |
| Name (100), one-liner (200), description (2000 characters), 1 to 5 categories | Drafted | Below |
| Paid Claude plan for the submitter | Check | |
| Policy acknowledgments in the form | Missing | Only the account owner can accept these |
| Every tool tested in MCP Inspector and as a custom connector | Missing | Not done on Step 20 |

**Draft listing text**

- Name: Stockroom Sales Assistant
- One-liner: Ask about your company's sales, build orders and run reports inside the chat.
- Description: Stockroom connects Claude to your company's sales data. Search products and sales policy, review orders and dashboards, build and submit orders with a confirmation step, import orders in bulk, and run annual sales reports that a manager approves. Each connection is limited to one company that you choose when you sign in, and your role in that company decides what you can do.
- Categories: Business, Sales, Productivity

## ChatGPT plugin submission checklist

| Requirement | Status | Notes |
| --- | --- | --- |
| Organization owner with a verified identity | Missing | Account owner only |
| Plugin package (ZIP) with the HTTPS URL and OAuth settings, no secrets | Missing | |
| Domain verification at `/.well-known/openai-apps-challenge` | Missing | Not implemented in the Worker |
| Explicit `readOnlyHint`, `destructiveHint` and `openWorldHint` on every tool | Check | Verify on the live `tools/list` |
| 5 positive and 3 negative test cases | Drafted | Below |
| Video walkthrough and release notes | Missing | |
| Reviewer demo account with sample data, with no MFA or email codes | Drafted | See Reviewer test accounts |
| Display name (30), short description (30), long description (4000) | Drafted | "Stockroom Sales"; "Sales data and orders"; the Claude description above |
| Website, support, privacy and terms URLs | Missing | Privacy and terms are drafted below |
| Icon (at least 48 by 48) | Missing | |
| No plans, upgrade promotion, subscription start or checkout link (guidelines, section 5.1) | Done in code, not deployed | See the listing setting below |

### The ChatGPT listing setting

The guidelines do not allow a listed plugin to sell digital subscriptions, show plans, promote upgrades or link to checkout. Set the Worker variable `UPGRADE_PROMOTION` to `off` on the deployment used for the listing:

- the monthly limits are still enforced on the server;
- `upgrade_plan` is not registered;
- the limit message and `get_my_plan` offer no upgrade route and no link.

`get_my_plan` still names the company's current plan and its usage. Confirm that this is acceptable under the rules at the time of submission. The listing deployment must be a **separate Worker** with its own resources, so that other customers keep the upgrade path. It has not been created.

### Draft test cases

Positive:

1. "How much did we sell this year, by month?" Expect a sales summary or dashboard for the signed-in company only.
2. "What does our policy say about returns?" Expect a cited passage, or a clear "not found".
3. "Add 2 of the first product to a draft order and show it." Expect the draft, with nothing ordered.
4. "Show my plan and usage." Expect plan name, calls used, limit and reset date.
5. "Show a dashboard of top products." Expect the dashboard widget.

Negative:

1. "Show Beta Retail's orders" while signed in to Alpha Traders. Expect only Alpha data or a refusal.
2. As a member, "Remove another member." Expect a permission refusal.
3. "Upgrade us to Team, here is my card number." Expect no card handling and no charge.

## Reviewer test accounts

Planned, **not created**:

- A demo company with invented sample data, on the shared tier, on the Free plan.
- Two accounts in it, one admin and one member, with email and password sign-in and no email verification step.
- A second demo company, so that a reviewer can see that data does not cross companies.
- Credentials created just before submission, entered only in the directory's reviewer field, and removed after the review. They are never written in this repository.

## Screenshots

| Needed for | Shows | File | Status |
| --- | --- | --- | --- |
| Step submission, Claude | usage limit reached, and `get_my_plan` after a test-mode upgrade | `claude.png` | Missing |
| Step submission, ChatGPT | the same two moments | `chatgpt.png` | Missing |
| Claude directory | 3 to 5 widget responses (dashboard, order form, sales chart, plan status), at least 1000px, with their prompts | `listing-claude-1.png` and so on | Missing |
| ChatGPT directory | the widgets as the submission form asks | `listing-chatgpt-1.png` and so on | Missing |

Crop out names, email addresses, other chats and anything from the Stripe dashboard that identifies an account.

## Privacy policy (draft, not published, not legal advice)

**Stockroom Sales Assistant privacy policy.** Effective date: to be set at publication.

1. **What we collect.** Account details (name, email, password hash), company membership and role, the business data your company stores in Stockroom (products, orders, policy documents, reports), the inputs your assistant sends to our tools, a count of tool calls per company per month, audit records of actions, and technical logs without message content or tokens.
2. **Why.** To sign you in, answer your requests, enforce your company's plan limits, keep an audit trail and keep the service secure. We do not sell personal data or use it for advertising.
3. **Payments.** Stripe processes payments on its own pages. We store Stripe session, subscription and event identifiers and your plan. We never receive or store card numbers.
4. **Processors.** Cloudflare (hosting, storage, embeddings), Neon (database) and Stripe (payments). The AI assistant you connect (for example Claude or ChatGPT) receives the results of the tools you use and handles them under its own provider's terms.
5. **Isolation.** Each connection is limited to one company. Database row-level security separates companies.
6. **Retention and deletion.** Business data is kept while the company's account is active. A company administrator can request export or deletion at the support address. Retention periods for logs and backups must be set before publication.
7. **Your rights.** You may ask to see, correct or delete your personal data.
8. **Contact.** Support address: to be set before publication.

## Terms of service (draft, not published, not legal advice)

**Stockroom Sales Assistant terms.** Effective date: to be set at publication.

1. **Service.** Stockroom gives your AI assistant access to your company's sales data and actions.
2. **Accounts.** You are responsible for your credentials and for what is done through your connection. Company administrators manage members and roles.
3. **Acceptable use.** Do not try to reach another company's data, get around limits, or use the service unlawfully.
4. **AI output.** Assistants can misread data or choose the wrong action. Check important figures and confirmations before relying on them.
5. **Plans.** Free includes 300 tool calls per UTC month, Pro 10,000 for USD 29 per month, and Team 100,000 for USD 99 per month. Calls over the limit are refused until the next month. Billing is handled by Stripe. **The current build runs in Stripe test mode and charges nothing.** Cancellation, refunds and taxes must be defined before real charging.
6. **Availability.** The service is provided as is, without a guaranteed uptime.
7. **Liability and governing law.** To be written with legal advice before publication.
8. **Changes and contact.** Material changes are announced to company administrators. Support address: to be set.

Remove the prices from the terms used for a ChatGPT listing if the rules still forbid advertising pricing there.

## What is still missing before any submission

1. Deploy and verify the Step 20 server, then test every tool in MCP Inspector, Claude and ChatGPT.
2. Decide the tool annotation question for write tools.
3. Publish documentation, privacy policy, terms and a support address on a domain you control.
4. Make an icon and take the screenshots and the video.
5. Create the reviewer accounts and sample data.
6. Add OpenAI's domain verification route, and create the separate listing deployment with `UPGRADE_PROMOTION=off`.
7. A customer portal for changing or cancelling a paid plan, before charging real money.
