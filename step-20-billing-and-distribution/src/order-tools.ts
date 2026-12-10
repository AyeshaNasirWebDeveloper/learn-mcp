// Step 06 order tools: list_orders (paged), get_sales_summary and create_order.
//
// - The company is identity.orgId from the verified token. It is passed to
//   forTenant (which sets app.tenant_id for row-level security) AND written as
//   $1 in every query, so a missing WHERE clause would still be caught by RLS,
//   and RLS being off would still be caught by the WHERE clause.
// - "Not found" is the same sentence whether the row does not exist or belongs
//   to another company (RLS hides other companies' rows, so the query cannot
//   tell the difference either).
// - Any database failure becomes a fixed, safe message (toSafeError).
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { WIDGETS, widgetMeta } from "./ui/widgets";
import { requireToolScopes } from "./tool-scopes";
import { toSafeError, type Query, type TenantDb } from "./db";
import type { TenantContext } from "./tenant";
import { insertOrderCreatedEvent, maybeInsertThresholdEvent } from "./events/service";
import { UNTRUSTED_DATA_NOTE } from "./untrusted-data";
import { DATA_RANGE_SQL, emptyRangeNote } from "./questions";
import { auditToolCall } from "./audit";
import {
  createOrderInputSchema,
  createOrderOutputSchema,
  listOrdersInputSchema,
  listOrdersOutputSchema,
  salesSummaryInputSchema,
  salesSummaryOutputSchema,
} from "./order-schemas";

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** A recoverable problem found inside a write transaction: rolls it back, then becomes a tool error. */
class UserFacingError extends Error {}

async function guardedDb(identity: TenantContext, tool: string, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    const result = await run();
    auditToolCall(identity, tool, result.isError ? "error" : "ok");
    return result;
  } catch (error) {
    if (error instanceof UserFacingError) { auditToolCall(identity, tool, "error"); return toolError(error.message); }
    const safe = toSafeError(error);
    // Only the tool name and the Postgres error code are logged, never rows.
    console.error("order tool failed", { tool, code: safe.code ?? "none" });
    auditToolCall(identity, tool, "error");
    return toolError(`${safe.message} Try again in a moment.`);
  }
}

// ---------- cursor (keyset pagination) ----------

type Cursor = { d: string; i: string };

export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Returns the cursor, or null when it is not one we issued (never trusted as SQL). */
export function decodeCursor(text: string): Cursor | null {
  try {
    const json = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const value = JSON.parse(json) as Partial<Cursor>;
    if (typeof value.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.d)) return null;
    if (typeof value.i !== "string" || value.i.length === 0 || value.i.length > 100) return null;
    return { d: value.d, i: value.i };
  } catch {
    return null;
  }
}

// ---------- fixed SQL ----------

export const LIST_ORDERS_SQL = `
SELECT o.order_id,
       o.order_date,
       o.customer_id,
       c.name AS customer_name,
       (SELECT count(*) FROM public.order_items AS li
         WHERE li.org_id = o.org_id AND li.order_id = o.order_id)::int AS lines,
       (SELECT coalesce(sum(li.quantity * li.unit_price), 0) FROM public.order_items AS li
         WHERE li.org_id = o.org_id AND li.order_id = o.order_id)::numeric(14,2)::text AS total
FROM public.orders AS o
JOIN public.customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date < $3::date)
  AND ($4::bigint IS NULL OR o.customer_id = $4::bigint)
  AND ($5::bigint IS NULL OR EXISTS (
        SELECT 1 FROM public.order_items AS f
         WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $5::bigint))
  AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
ORDER BY o.order_date DESC, o.order_id DESC
LIMIT $8`;

// `id` is the product or customer id, so the model can pass it to create_order
// or list_orders (months have no id).
// Ranking must use the NUMERIC sum: the `revenue` column is text (for exact
// decimals in JSON), and sorting text would put "9790.00" above "58860.00".
const BY_REVENUE = "sum(i.quantity * i.unit_price) DESC, key";
const SUMMARY_KEY = {
  month: { key: "to_char(date_trunc('month', o.order_date), 'YYYY-MM')", id: "NULL::bigint", join: "", order: "key" },
  // Step 18: calendar quarters, for example 2025-Q3.
  quarter: { key: `to_char(o.order_date, 'YYYY-"Q"Q')`, id: "NULL::bigint", join: "", order: "key" },
  product: {
    key: "p.name",
    id: "p.product_id",
    join: "JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id",
    order: BY_REVENUE,
  },
  // Step 18: revenue per category, ranked by the server (composite joins).
  category: {
    key: "cat.name",
    id: "cat.category_id",
    join: `JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN public.categories AS cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id`,
    order: BY_REVENUE,
  },
  customer: {
    key: "c.name",
    id: "c.customer_id",
    join: "JOIN public.customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id",
    order: BY_REVENUE,
  },
} as const;

/** The fixed summary query for one grouping (no input reaches the SQL text). */
export function summarySql(groupBy: keyof typeof SUMMARY_KEY): string {
  const g = SUMMARY_KEY[groupBy];
  return `
SELECT ${g.key} AS key,
       ${g.id} AS id,
       count(DISTINCT o.order_id)::int AS orders,
       sum(i.quantity)::int AS units,
       sum(i.quantity * i.unit_price)::numeric(14,2)::text AS revenue
FROM public.orders AS o
JOIN public.order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
${g.join}
WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
GROUP BY 1, 2
ORDER BY ${g.order}
LIMIT $4`;
}

export const SUMMARY_TOTALS_SQL = `
SELECT count(DISTINCT o.order_id)::int AS orders,
       coalesce(sum(i.quantity), 0)::int AS units,
       coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS revenue
FROM public.orders AS o
JOIN public.order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`;

/** Money text ("123.45") to integer cents, so sums are exact. */
const toCents = (value: string): number => Math.round(Number(value) * 100);
const fromCents = (cents: number): string => (cents / 100).toFixed(2);

export type ShownSummary = {
  groups: number;
  units: number;
  revenue: string;
  share_of_total_revenue_percent: number | null;
  most_units: { key: string; units: number } | null;
};

/**
 * Step 18 fix: what the rows SHOWN add up to, computed here so the model never
 * sums them itself (a manual eval caught a model mis-adding a top 10 and naming
 * the wrong best seller by units). Orders are not summed: one order can hold
 * several products, so orders do not add up across product or category rows.
 */
export function summarizeShown(rows: { key: string; units: number; revenue: string }[], totalRevenue: string): ShownSummary {
  const cents = rows.reduce((sum, row) => sum + toCents(row.revenue), 0);
  const total = toCents(totalRevenue);
  const most = rows.reduce<{ key: string; units: number } | null>(
    (best, row) => (best === null || row.units > best.units ? { key: row.key, units: row.units } : best),
    null,
  );
  return {
    groups: rows.length,
    units: rows.reduce((sum, row) => sum + row.units, 0),
    revenue: fromCents(cents),
    share_of_total_revenue_percent: total > 0 ? Math.round((cents / total) * 1000) / 10 : null,
    most_units: most,
  };
}

export const FIND_CUSTOMER_SQL = `SELECT customer_id, name FROM public.customers WHERE org_id = $1 AND customer_id = $2::bigint`;
export const FIND_PRODUCTS_SQL = `SELECT product_id, name, unit_price::text AS unit_price FROM public.products WHERE org_id = $1 AND product_id = ANY($2::bigint[])`;
export const INSERT_ORDER_SQL = `INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3::bigint, $4::date)`;
// The price is copied from the catalog INSIDE the same transaction (step 5 design:
// order_items.unit_price is the price at the time of sale).
export const INSERT_LINE_SQL = `
INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT $1, $2, p.product_id, $4::int, p.unit_price
FROM public.products AS p
WHERE p.org_id = $1 AND p.product_id = $3::bigint`;
export const ORDER_TOTAL_SQL = `SELECT coalesce(sum(quantity * unit_price), 0)::numeric(14,2)::text AS total FROM public.order_items WHERE org_id = $1 AND order_id = $2`;

// newOrderId lives in order-id.ts (Step 11) so the UserState Durable Object can
// reserve an id without importing the tools; re-exported for existing imports.
export { newOrderId } from "./order-id";
import { newOrderId } from "./order-id";

const quote = (value: unknown): string => JSON.stringify(String(value));

// Step 11: used by submit_draft to finish a submit that may already be saved.
export const FIND_ORDER_SQL = `SELECT o.order_id, o.order_date, o.customer_id, c.name AS customer_name
FROM public.orders AS o
JOIN public.customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = $1 AND o.order_id = $2`;
export const ORDER_LINES_SQL = `SELECT i.product_id, p.name AS product_name, i.quantity, i.unit_price::text AS unit_price
FROM public.order_items AS i
JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
WHERE i.org_id = $1 AND i.order_id = $2
ORDER BY i.product_id`;

export type SavedOrder = {
  order_id: string;
  order_date: string;
  customer_id: number;
  customer_name: string;
  lines: { product_id: number; product_name: string; quantity: number; unit_price: string }[];
  total: string;
};

/** Sends the ids of events written to the outbox to the events queue (best effort, after commit). */
export type PublishEvents = (eventIds: string[]) => Promise<void>;

export type SaveOrderOptions = {
  orderId: string;
  orderDate: string;
  resume: boolean;
  /** The company's configured monthly sales threshold, if a threshold event may be emitted. */
  threshold?: number;
  /** Called after the order transaction commits, with the event ids it wrote. */
  publish?: PublishEvents;
};

/** A recoverable problem found before anything was written (the transaction rolls back). */
export { UserFacingError };

/**
 * The create_order logic, shared by create_order and (Step 11) submit_draft.
 * Saves one order and all its lines in ONE write transaction for the caller's
 * company, or nothing.
 *
 * With resume: true (submit_draft), the order id was reserved earlier. If an
 * order with that id already exists, an earlier submit saved it (and then
 * failed before clearing the draft), so it is returned as it is and nothing
 * new is written: a retry can never create a second order.
 */
export async function saveOrder(
  db: TenantDb,
  identity: TenantContext,
  input: { customer_id: number; items: { product_id: number; quantity: number }[] },
  options: SaveOrderOptions,
): Promise<{ created: boolean; order: SavedOrder; eventIds: string[] }> {
  const { customer_id, items } = input;
  const { orderId, orderDate: date } = options;
  const result = await db.write(async (query: Query) => {
    if (options.resume) {
      const [existing] = await query(FIND_ORDER_SQL, [identity.orgId, orderId]);
      if (existing) {
        const lines = await query(ORDER_LINES_SQL, [identity.orgId, orderId]);
        const [{ total }] = await query(ORDER_TOTAL_SQL, [identity.orgId, orderId]);
        return {
          created: false,
          order: {
            order_id: String(existing.order_id),
            order_date: String(existing.order_date),
            customer_id: Number(existing.customer_id),
            customer_name: String(existing.customer_name),
            lines: lines.map((l) => ({ product_id: Number(l.product_id), product_name: String(l.product_name), quantity: Number(l.quantity), unit_price: String(l.unit_price) })),
            total: String(total),
          },
          eventIds: [] as string[],
        };
      }
    }
    const [customer] = await query(FIND_CUSTOMER_SQL, [identity.orgId, customer_id]);
    if (!customer) {
      // Same sentence for "does not exist" and "belongs to another company".
      throw new UserFacingError(`No customer with id ${customer_id} was found. Check the id with list_orders and try again.`);
    }
    const ids = items.map((item) => item.product_id);
    const products = await query(FIND_PRODUCTS_SQL, [identity.orgId, ids]);
    const found = new Map(products.map((p) => [Number(p.product_id), p]));
    const missing = ids.filter((pid) => !found.has(pid));
    if (missing.length > 0) {
      throw new UserFacingError(`No product with id ${missing.join(", ")} was found. Check the ids with get_sales_summary (group_by product) and try again.`);
    }
    await query(INSERT_ORDER_SQL, [identity.orgId, orderId, customer_id, date]);
    for (const item of items) {
      await query(INSERT_LINE_SQL, [identity.orgId, orderId, item.product_id, item.quantity]);
    }
    const [{ total }] = await query(ORDER_TOTAL_SQL, [identity.orgId, orderId]);

    // Step 16: the transactional outbox. The event is written in THIS
    // transaction, so a rollback leaves no event and a commit keeps one even if
    // the queue is down. The threshold event is written here too, once per
    // month, using the company's own threshold.
    const eventIds = [
      await insertOrderCreatedEvent(query, identity.orgId, {
        order_id: orderId,
        order_date: date,
        customer_id,
        customer_name: String(customer.name),
        total: String(total),
      }),
    ];
    if (options.threshold !== undefined) {
      const thresholdEventId = await maybeInsertThresholdEvent(query, identity.orgId, date, options.threshold);
      if (thresholdEventId !== null) eventIds.push(thresholdEventId);
    }

    return {
      created: true,
      order: {
        order_id: orderId,
        order_date: date,
        customer_id,
        customer_name: String(customer.name),
        lines: items.map((item) => {
          const p = found.get(item.product_id) ?? {};
          return { product_id: item.product_id, product_name: String(p.name), quantity: item.quantity, unit_price: String(p.unit_price) };
        }),
        total: String(total),
      },
      eventIds,
    };
  });

  // Publishing happens AFTER the commit, so a slow or failed send can never
  // block or roll back the order. If it fails, the event stays pending in the
  // outbox and the fallback tool still returns it.
  if (result.eventIds.length > 0 && options.publish) {
    try {
      await options.publish(result.eventIds);
    } catch (error) {
      console.error("event publish after commit failed; the outbox keeps the event", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return result;
}

// ---------- tools ----------

/**
 * Step 11: the per-user write limit (checkWriteLimit in user-state-client.ts),
 * passed in by server.ts. Passed in rather than imported so this module keeps
 * no Workers-only import and the Node-run database tests can still load it.
 */
export type WriteLimitCheck = (ctx: TenantContext, tool: string) => Promise<CallToolResult | null>;

export function registerOrderTools(
  server: McpServer,
  identity: TenantContext,
  db: TenantDb,
  checkWriteLimit: WriteLimitCheck,
  publish: PublishEvents,
  getSalesThreshold: () => Promise<number>,
): void {
  // Step 09: registerAppTool is server.registerTool plus the MCP Apps link
  // (_meta.ui.resourceUri, and the older "ui/resourceUri" key for older hosts).
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Use this to list, browse or review individual ORDERS (for example \"show my recent orders\", \"orders for this month\", \"orders for customer 7\"). Shows YOUR company's orders, newest first, as an interactive table where the client supports it (otherwise as text): order id, date, customer, number of lines and total (PKR). Optional filters: date range (from inclusive, to exclusive), customer_id, product_id, and limit (e.g. 5 for \"my five most recent orders\"). Pass next_cursor from the previous answer (with the same filters) to get the next page; next_cursor is null on the last page. Not for totals, trends or rankings (use show_dashboard; for one breakdown chart by a single grouping, use get_sales_summary) and not for creating orders (use open_order_form). Part of the monthly-sales-review skill's procedure where the client supports skills; this tool works on its own without it.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
      annotations: { title: "List orders", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.ordersTable),
    },
    ({ from, to, customer_id, product_id, limit, cursor }) =>
      guardedDb(identity, "list_orders", async () => {
        const after = cursor === undefined ? null : decodeCursor(cursor);
        if (cursor !== undefined && after === null) {
          return toolError("That cursor is not valid. Call list_orders again without a cursor to start from the first page.");
        }
        const [rows] = await db.read([
          {
            text: LIST_ORDERS_SQL,
            params: [identity.orgId, from ?? null, to ?? null, customer_id ?? null, product_id ?? null, after?.d ?? null, after?.i ?? null, limit + 1],
          },
        ]);
        const page = rows.slice(0, limit).map((row) => ({
          order_id: String(row.order_id),
          order_date: String(row.order_date),
          customer_id: Number(row.customer_id),
          customer_name: String(row.customer_name),
          lines: Number(row.lines),
          total: String(row.total),
        }));
        const last = page[page.length - 1];
        const next_cursor = rows.length > limit && last ? encodeCursor({ d: last.order_date, i: last.order_id }) : null;
        const lines = page.map((o) => `- ${o.order_id} | ${o.order_date} | ${quote(o.customer_name)} (#${o.customer_id}) | ${o.lines} line(s) | ${o.total}`);
        const text =
          page.length === 0
            ? "No orders match."
            : `${page.length} order(s):\n${lines.join("\n")}${next_cursor ? `\nMore orders: call list_orders again with the same filters and cursor "${next_cursor}".` : "\nThis is the last page."}${UNTRUSTED_DATA_NOTE}`;
        return { content: [{ type: "text", text }], structuredContent: { orders: page, next_cursor } };
      }),
  ).update({ scopeChallenge: requireToolScopes("list_orders") });

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Use this for ONE breakdown chart of sales by a single grouping, when the user asks for that chart or table itself (for example \"chart 2025 revenue by product category\", \"a table of monthly sales for 2025 by quarter\", \"revenue per customer as a chart\"). Do NOT use it for best-selling or top products, top or best customers, which products made the most revenue, headline numbers, overviews, trends, comparisons with an earlier period or forecasts: call show_dashboard for those, because it is the main sales screen. Totals YOUR company's sales by month, quarter, product, category or customer for a date range (from inclusive, to exclusive, at most 366 days; default all of 2025): orders, units and revenue (PKR) per group, plus overall totals and what the shown groups add up to (quote those server-computed sums and the most-units group; never add the rows up yourself), shown as an interactive chart where the client supports it (otherwise as text). Products, categories and customers are ranked by revenue; months and quarters are in date order. Dates are absolute: work out \"this year\" or \"last quarter\" from today's date. If the range has no sales, the result says which dates the company's data covers: tell the user, then offer that period. Not for listing individual orders (use list_orders). For a complete monthly review (several calls plus a written summary), the monthly-sales-review skill gives the whole procedure where the client supports skills; this tool works on its own without it.",
      inputSchema: salesSummaryInputSchema,
      outputSchema: salesSummaryOutputSchema,
      annotations: { title: "Sales summary", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.salesChart),
    },
    ({ group_by, from, to, limit }) =>
      guardedDb(identity, "get_sales_summary", async () => {
        const [groups, totalsRows] = await db.read([
          { text: summarySql(group_by), params: [identity.orgId, from, to, limit] },
          { text: SUMMARY_TOTALS_SQL, params: [identity.orgId, from, to] },
        ]);
        const rows = groups.map((row) => ({
          key: String(row.key),
          id: row.id === null || row.id === undefined ? null : Number(row.id),
          orders: Number(row.orders),
          units: Number(row.units),
          revenue: String(row.revenue),
        }));
        const t = totalsRows[0] ?? {};
        const totals = { orders: Number(t.orders ?? 0), units: Number(t.units ?? 0), revenue: String(t.revenue ?? "0.00") };
        const shown = summarizeShown(rows, totals.revenue);
        // Step 18: an empty range gets the dates the data does cover (one more read, only then).
        let data_range: { first_order_date: string | null; last_order_date: string | null; orders: number } | null = null;
        if (totals.orders === 0) {
          const [spanRows] = await db.read([{ text: DATA_RANGE_SQL, params: [identity.orgId] }]);
          const span = spanRows[0] ?? {};
          data_range = {
            first_order_date: span.first_order_date == null ? null : String(span.first_order_date),
            last_order_date: span.last_order_date == null ? null : String(span.last_order_date),
            orders: Number(span.orders ?? 0),
          };
        }
        const additive = group_by === "month" || group_by === "quarter" || group_by === "customer";
        const shownLine =
          rows.length === 0
            ? ""
            : `\nThe ${shown.groups} ${group_by} row(s) shown add up to ${shown.units} unit(s) and ${shown.revenue}` +
              (shown.share_of_total_revenue_percent === null ? "" : ` (${shown.share_of_total_revenue_percent}% of total revenue)`) +
              (additive ? "" : "; orders are not added up, because one order can contain several products") +
              "." +
              (shown.most_units ? ` Most units among the rows shown: ${quote(shown.most_units.key)} (${shown.most_units.units}).` : "");
        const emptyLine = data_range === null ? "" : `\n${emptyRangeNote(data_range)}`;
        const text = `Sales by ${group_by}, ${from} up to ${to}:\n${
          rows.length === 0 ? "(no sales)" : rows.map((r) => `- ${quote(r.key)}${r.id === null ? "" : ` (${group_by} id ${r.id})`}: ${r.orders} order(s), ${r.units} unit(s), ${r.revenue}`).join("\n")
        }\nTotal: ${totals.orders} order(s), ${totals.units} unit(s), ${totals.revenue}${shownLine}${emptyLine}${UNTRUSTED_DATA_NOTE}`;
        return { content: [{ type: "text", text }], structuredContent: { group_by, from, to, rows, totals, shown, data_range } };
      }),
  ).update({ scopeChallenge: requireToolScopes("get_sales_summary") });

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new order for YOUR company: one customer (customer_id) and 1-20 lines of product_id and quantity. Each line's price is copied from the product's current catalog price. The order and all its lines are saved together in one transaction, or nothing is saved. Each call creates a NEW order, so do not repeat a call that succeeded. When the user asks to create or place an order, call open_order_form instead, so they can check and submit it themselves; the form calls this tool when they press Create order. Call create_order directly only when no form can be shown and the user has confirmed the customer, products and quantities.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      annotations: { title: "Create an order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      scopeChallenge: requireToolScopes("create_order"),
    },
    ({ customer_id, order_date, items }) =>
      guardedDb(identity, "create_order", async () => {
        // Step 11: the per-user write limit is checked before anything else.
        const limited = await checkWriteLimit(identity, "create_order");
        if (limited) return limited;
        const date = order_date ?? new Date().toISOString().slice(0, 10);
        const threshold = await getSalesThreshold().catch(() => undefined);
        const { order: result } = await saveOrder(db, identity, { customer_id, items }, { orderId: newOrderId(date), orderDate: date, resume: false, threshold, publish });
        const text = `Created order ${result.order_id} on ${result.order_date} for ${quote(result.customer_name)} (#${result.customer_id}):\n${result.lines
          .map((l) => `- ${quote(l.product_name)} x ${l.quantity} at ${l.unit_price}`)
          .join("\n")}\nTotal: ${result.total}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      }),
  );
}
