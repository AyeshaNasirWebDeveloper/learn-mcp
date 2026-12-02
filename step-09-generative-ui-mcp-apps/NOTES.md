Deployed MCP URL: https://learn-mcp-step-09.mcp-bootcamp.workers.dev/mcp

# Step 09 — Generative UI with MCP Apps

> Status: implementation, tests, deployment and live checks in Claude and
> ChatGPT are complete. Step 09 is not a defence milestone.

## 1. What I built

The Step 08 multi-tenant sales server, now able to show **real React screens
inside the chat** in Claude and ChatGPT, using only the standard MCP Apps
APIs (`@modelcontextprotocol/ext-apps` 2.0.4). Nothing is specific to one
client (no `window.openai`).

| Widget | Opened by | What it does |
| --- | --- | --- |
| **OrdersTable** | `list_orders` | Table of the signed-in company's orders (id, date, customer, lines, total). "Load more" pages through `list_orders`. Selecting a row tells the model which order is in view. |
| **SalesChart** | `get_sales_summary` | Bar chart of sales by month (columns) or by product / customer (ranked bars), with totals. The Month / Product / Customer buttons call the tool again. A "Show the numbers" table gives the exact values. |
| **OrderForm** | `open_order_form` (new) | Customer, product and quantity fields with validation and an estimated total. Nothing is created until the user presses **Create order**, which calls the existing `create_order` tool. |

`open_order_form` is a new **read-only** tool. It returns the company's
customers and products (at most 100 of each) and what to preselect from the
user's words (an exact or single partial name match; an ambiguous name
preselects nothing). Opening a form therefore never writes data.

### Reused from Step 08 (copied, renamed, not rebuilt)

Better Auth and OAuth, the company picker, the tenant context and router,
`forTenant` with row-level security, Hyperdrive, pgvector retrieval
(`search_sales_policy`, `find_products`, `add_policy_document`), all company,
order and sales tools, migrations, seed data and all earlier tests.

## 2. MCP Apps architecture

1. **Resource.** Each widget is a self-contained HTML page registered as a
   `ui://stockroom/<name>.html` resource with MIME type
   `text/html;profile=mcp-app` (`registerAppResource`, `src/ui/widgets.ts`).
2. **Tool link.** `list_orders`, `get_sales_summary` and `open_order_form` are
   registered with `registerAppTool` and carry `_meta.ui.resourceUri` (the
   helper also writes the older `ui/resourceUri` key). `create_order`,
   `find_products` and the policy tools have no widget.
3. **Tool results are data.** Handlers return a short text summary plus
   `structuredContent`, never HTML. A client without MCP Apps support shows the
   text, so every tool still works there.
4. **Extension declaration.** The server declares
   `capabilities.extensions["io.modelcontextprotocol/ui"]`. The 2026-07-28
   spec says a client uses an extension only if both sides declare it.
5. **In the iframe.** The standard `App` class connects over `postMessage`.
   Handlers are set before `connect()`: `ontoolinput`, `ontoolresult`,
   `ontoolcancelled`, `onhostcontextchanged`. The host's theme and CSS
   variables are applied; the widget has its own light and dark fallbacks.
6. **Widget to host.** `app.updateModelContext` (silent note to the model:
   which order was selected, which order was created). Optional: a host that
   lacks it is ignored.
7. **Widget to server.** `app.callServerTool`: `list_orders` (Load more),
   `get_sales_summary` (switch grouping), `create_order` (submit). These are
   ordinary `tools/call` requests back through `/mcp` with the user's own
   token, so they get the same sign-in, membership and tenant checks as any
   call.
8. **Descriptions steer the model.** Each tool's description says when to use
   it and when not to (orders vs sales summaries vs creating orders vs product
   search vs policy search). `create_order` tells the model to call
   `open_order_form` instead, so the user checks and submits.

## 3. React build and bundling

`npm run build:widgets` (`scripts/build-widgets.mjs`) uses **esbuild**, which
Wrangler already uses for the Worker, so there is one bundler and no extra
plugin. For each widget it bundles `widgets/<name>/main.tsx` with React 19.3.1,
react-dom and the ext-apps `App` class into one minified IIFE, inlines the
script and `widgets/shared/styles.css` into one HTML page, and writes
`src/ui/generated/widget-html.ts` (git-ignored), which the Worker serves.
`dev`, `test`, `typecheck` and `deploy` run the build first.

- Sizes: orders-table 637.1 KiB, sales-chart 639.2 KiB, order-form 641.0 KiB
  (about 185 KB gzipped each). Worker upload: 5,933.66 KiB, 1,257.29 KiB gzip.
- The floor is the libraries (ext-apps' own MCP client and Zod, plus React).
  The build stubs Zod's ~260 KB of language packs (English only) and fails if a
  widget exceeds 800,000 bytes or any network import survives.
- No CDN, no external script, style, font or image. No `csp` block is declared,
  because nothing external is needed.
- Zod runs with `jitless` so it never probes `new Function` (the host CSP
  forbids eval).

## 4. Security and tenant isolation

- **Widgets cannot reach data directly.** They run in the host's sandboxed
  iframe, have no network of their own, and get data only from tool results.
  There is no `window.open`; no widget uses outbound links.
- **No company or user id anywhere.** None of the tools accepts one, and the
  widgets never send one. The existing token check still refuses any argument
  naming a company or user (`-32602`), including nested ones.
- **The widget pages are identical for every company** and contain no data.
- **Rendering.** All strings are rendered as React text, never as HTML; a
  customer name containing `<img onerror>` is shown literally (tested).
- **Validation twice.** The widget validates customer, product and quantity;
  the server's Zod schemas validate again. The widget parses every result with
  the server's own output schema, so a wrong shape becomes a readable message.
- **Writes need an explicit click.** `open_order_form` is read-only;
  `create_order` runs only on Create order. A synchronous guard allows one
  submission at a time, and after success the form is locked until "Start
  another order".
- **Tests** (see section 6) cover: no token gives 401, a company or user id in
  a widget's call gives `-32602`, every query's `$1` is the token's company,
  and the widget resources are identical for companies A and B.

## 5. Infrastructure (Step 09 only; Steps 07 and 08 untouched)

| Resource | Name / id |
| --- | --- |
| Worker | `learn-mcp-step-09` (version `03a6317d-a3a2-441b-92f3-c4e1e777108c`) |
| D1 (auth + tenant registry) | `learn-mcp-step-09-auth`, `1a8f5bdb-3b66-4261-9d41-d0e118b8de8f` (EEUR) |
| KV (settings cache) | `learn-mcp-step-09-settings`, `0a64d023c41b491ebbfdac9b427ee4b0` |
| Neon branch | `step-09`, `br-blue-fire-bea8l9q8`, parent `step-08` (created by me in the console) |
| Hyperdrive, shared | `learn-mcp-step-09-shared`, `1afa1517a1644a17941b5336eb9909a8` (caching off) |
| Hyperdrive, dedicated | `learn-mcp-step-09-enterprise`, `ab8e6cd76d2e4df39f9a3430c09bd7e2` (caching off) |
| Workers AI | `AI` binding (embeddings), unchanged from Step 08 |
| Secrets | new `BETTER_AUTH_SECRET` (piped into `wrangler secret put`, never displayed); new `stockroom_app` password |

The branch carried over both tenant databases and all 9 migrations from
Step 08; no new migration was needed. The two test companies signed up again,
because Step 09 has its own auth database: **Alpha Traders Admin** (shared
tier, Claude) and **Beta Retail Admin** (dedicated tier, ChatGPT), each set up
with `npm run tenant:setup` (15 customers, 21 products, 250 orders) and
`npm run embed`. Environment variables: see `.dev.vars.example` (placeholders
only).

## 6. Tests actually run

| Command | Result |
| --- | --- |
| `npm run typecheck` (Worker and widgets) | 0 errors |
| `npm test` | 12 files, **205 passed** (Workers runtime, fake databases) + widgets: 4 files, **32 passed** (happy-dom) |
| `npm run eval:retrieval` | 10/10 answerable in top 3, 2/2 abstentions (test embedder) |
| `npm run test:db` (real Neon, step-09 branch) | 5 files, **44 passed** |
| `npm run db:app-password` smoke tests | 64 passed, 0 failed |
| `wrangler deploy --dry-run` | 5,933.66 KiB / 1,257.29 KiB gzip |

New tests: `test/mcp-apps.test.ts` (15: extension declared; three resources
listed and read; MIME type; self-contained pages; every tool-to-widget link
resolves; text fallback; `open_order_form` read-only with company-scoped
queries; no token gives 401; a company or user id gives `-32602`) and
`test/widgets/*` (32: loading, empty, invalid-payload and error states; Load
more; regroup; validation; calling `create_order` with only `customer_id` and
`items`; failed order; thrown host error; duplicate-click guard; Enter key;
theme and style variables).

Two changes to Step 08 tests, no assertion weakened: the cross-tenant test
"there are no resources" now checks that the **only** resources are the three
code-only `ui://` pages (identical for both companies, no company data, no
database call) and still refuses guessed URIs naming another company; and
the Workers test timeout is 20 s because the first request of a file (which
also creates Better Auth's keys) once took 6.9 s.

`test:db` and the smoke tests ran before the final redeploy that added the
extension declaration; that change touches no database code.

**Real-browser check.** `npm run preview:widgets` loads the built widgets in an
`<iframe sandbox="allow-scripts">` with a block-everything CSP, using the real
host-side `AppBridge` and mock data. It found two real bugs, now fixed: a
sandbox without `allow-forms` blocks form submission (the button is now a plain
button that submits itself), and Zod's eval probe was reported as a CSP
violation (fixed with `jitless`). After the fixes no widget error or CSP
violation was reported.

## 7. Live results

### Claude (Alpha, shared tier)

- "Show me my five most recent orders": OrdersTable rendered.
- "Show me a monthly sales chart for 2025": SalesChart rendered (dark mode).
- "Create an order for two units of Milk Powder": the form opened with nothing
  created; "Milk Powder" is not in the sample catalog, so no product was
  preselected. After I chose a customer and pressed Create order, order
  `WEB-20261202-753D2008` was created (Shalimar Foods, Fresh Milk 1L × 2,
  PKR 460.00).

### ChatGPT (Beta, dedicated tier)

- **First two attempts: no widgets.** ChatGPT drew its own table and chart from
  the text results and never called `open_order_form`. I do not know the exact
  cause. The connector had not been refreshed after the tool metadata changed
  (OpenAI's docs say to press Refresh) and the first attempts were made before
  the server declared the extension; I changed both, so I cannot say which one
  mattered.
- **After Refresh and `@`-mentioning the plugin: all three widgets rendered.**
  The server log shows ChatGPT's sequence (`openai-mcp/1.0.0`, all HTTP 200):

  | Prompt | Requests |
  | --- | --- |
  | Create an order for two units of Fresh Milk 1L | `tools/call open_order_form`, `resources/read ui://stockroom/order-form.html`, then (my click) `tools/call create_order` |
  | Show me my five most recent orders | `tools/call list_orders`, `resources/read ui://stockroom/orders-table.html`; later `list_orders` again (Load more) |
  | Show me a monthly sales chart for 2025 | `tools/call get_sales_summary`, `resources/read ui://stockroom/sales-chart.html` |

  Order `WEB-20261202-C3382620` (Mehran Retail, Fresh Milk 1L × 2, PKR 460.00)
  was created only after I pressed Create order, and then appeared first in the
  table.

### Tenant isolation, as observed

Beta's table in ChatGPT shows its own order and none of Alpha's
(`WEB-20261202-753D2008` is absent).

**Reverse check in Claude (Alpha): completed.** In Claude, signed in as Alpha,
querying for Beta's order `WEB-20261202-C3382620` returned no matching order,
and Alpha's own order `WEB-20261202-753D2008` was visible. I did not check the
order's line-item details in this test. The automated tests cover isolation
with fakes and `test:db` covers it on the real databases.

A read-only query on the real step-09 databases, as the connector role
`stockroom_app` with the company set per transaction (row-level security
applies), gave: Alpha sees Beta's order `WEB-20261202-C3382620` in 0 rows (in
the shared and in the dedicated database); Beta sees its own order in 1 row;
Beta sees Alpha's order `WEB-20261202-753D2008` in 0 rows (in both
databases); Alpha sees its own order in 1 row. This is a database-level
check, not a check through the Claude client.

### Screenshots

`claude.png` (table, chart and the order-created form in Claude) and
`chatgpt.png` (the order-created form, table and chart in ChatGPT) are in this
folder.

## 8. Known limitations and client differences

- ChatGPT needed a connector **Refresh** (and `@`-mentioning the plugin) before
  it opened our widgets; Claude needed neither. OpenAI's docs do not say which
  ChatGPT mode renders widgets, and I did not test other modes.
- Besides our widget, ChatGPT also writes its own table or chart text under it,
  and Claude adds a text summary. The model's text under the form can say "no
  order has been created yet" after the user has submitted, because the model
  cannot see the click (the widget sends a silent note, which only helps the
  next turn).
- Light mode, and the error states, were checked only in the local preview and
  unit tests, not in the live clients (dark mode was seen in both).
- The orders table has no status column: the orders schema has no status.
- The form lists at most the first 100 customers and products; it creates
  one-line orders (the tool supports up to 20 lines).
- The widget pages are about 640 KiB each (the ext-apps and React libraries).
- "Milk Powder" is not in the sample catalog (closest: Fresh Milk 1L).

## 9. CI

`.github/workflows/step-09-mcp-apps.yml` (needs no secrets): `npm ci`, widget
build, typecheck, retrieval eval, `npm test`. `test:db` needs Neon credentials
and is run locally.

## 10. My understanding (defence notes)

- A widget is a `ui://` resource plus a tool pointer; the tool returns data,
  and the host decides whether to draw it.
- A widget's `callServerTool` is just another authenticated tool call: that is
  why it cannot cross tenants.
- Opening a form and creating the order are two different calls on purpose.

## 11. Reflection

1. What I learned: I learned how MCP Apps connect UI resources with MCP tools to display interactive React widgets directly inside AI chat applications, while keeping data access secure through server-side authentication and tenant isolation.
2. What was hard and how I got past it: The biggest challenge was getting the widgets to render correctly in ChatGPT after they were already working in Claude. I investigated the connector configuration, updated the extension declaration, refreshed the connector, and used server logs to verify the actual requests and widget rendering.
3. What I will learn next on my own: I want to explore more advanced MCP Apps features, improve cross-client compatibility, and learn how to build more interactive AI applications with secure tool execution and real-time data updates.
