// Step 19: turns rows the server read into dashboard panels.
//
// Pure functions: no database, no Workers APIs. The tool (tool.ts) reads the
// rows for the verified caller's company and passes them here; tests call
// these directly. Every number on a panel is either a value the database
// returned or a simple sum, average, percent change or linear projection of
// such values computed HERE (aggregation is server-side only, so the widget
// and the model never add rows up themselves). Nothing is invented: a value
// that cannot be computed is null, and a projection is marked as an estimate.
import type { Draft } from "../user-state";
import type { IntentName, Panel } from "./spec";

/** One group from the summary SQL (order-tools summarySql): revenue is exact decimal text. */
export type GroupRow = { key: string; id: number | null; orders: number; units: number; revenue: string };
export type Totals = { orders: number; units: number; revenue: string };
export type OrderRow = { order_id: string; order_date: string; customer_name: string; lines: number; total: string };
export type ImportRow = {
  import_id: string;
  status: string;
  total_rows: number;
  succeeded_rows: number;
  failed_rows: number;
  refused_rows: number;
  created_at: string;
};
export type ReportRow = {
  run_id: string;
  status: string;
  period_start: string;
  period_end: string;
  orders: number | null;
  revenue: string | null;
  created_at: string;
};

/** Everything the builders may need; the tool loads only what the chosen intents use. */
export type Loaded = {
  from: string;
  to: string;
  previousFrom: string;
  totals?: Totals;
  previousTotals?: Totals;
  months?: GroupRow[];
  products?: GroupRow[];
  customers?: GroupRow[];
  orders?: OrderRow[];
  draft?: Draft | null;
  imports?: ImportRow[];
  reports?: ReportRow[];
};

const amount = (text: string | null | undefined): number => {
  const n = Number(text);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

/** Percent change from `before` to `after`, one decimal; null when there is no base. */
export function percentChange(before: number, after: number): number | null {
  if (!Number.isFinite(before) || !Number.isFinite(after) || before === 0) return null;
  return Math.round(((after - before) / before) * 1000) / 10;
}

/** Average order value, or null when there are no orders (never divide by zero). */
export function averageOrderValue(t: Totals): number | null {
  return t.orders > 0 ? Math.round((amount(t.revenue) / t.orders) * 100) / 100 : null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2025-03" -> "Mar 2025". */
export function monthLabel(key: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(key);
  const name = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && name ? `${name} ${m[1]}` : key;
}

/** The month after "YYYY-MM". */
export function nextMonth(key: string): string {
  const [y, m] = key.split("-").map(Number);
  const date = new Date(Date.UTC(y, m, 1)); // month index m = the NEXT month
  return date.toISOString().slice(0, 7);
}

export const FORECAST_MONTHS = 3;
export const FORECAST_BASIS = 6;

/**
 * A simple least-squares straight line through the last (up to) six months'
 * revenue, extended FORECAST_MONTHS months. Fewer than three months of data
 * gives no forecast at all (a line through two points is not a trend).
 * Negative projections are shown as 0. Clearly an estimate, not a promise.
 */
export function linearForecast(months: GroupRow[]): { key: string; value: number }[] {
  const basis = months.slice(-FORECAST_BASIS);
  if (basis.length < 3) return [];
  const ys = basis.map((m) => amount(m.revenue));
  const n = ys.length;
  const meanX = (n - 1) / 2;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  ys.forEach((y, x) => {
    num += (x - meanX) * (y - meanY);
    den += (x - meanX) ** 2;
  });
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;
  const out: { key: string; value: number }[] = [];
  let key = basis[basis.length - 1].key;
  for (let i = 0; i < FORECAST_MONTHS; i++) {
    key = nextMonth(key);
    const value = Math.max(0, Math.round((intercept + slope * (n + i)) * 100) / 100);
    out.push({ key, value });
  }
  return out;
}

const EMPTY_SALES = "No sales in this period.";

function totalsKpi(id: string, title: string, t: Totals, previous?: Totals): Panel {
  const delta = (now: number, before: number | undefined) => (previous === undefined || before === undefined ? undefined : percentChange(before, now));
  return {
    kind: "kpi",
    id,
    title,
    items: [
      { label: "Revenue", value: amount(t.revenue), format: "money", ...(previous ? { delta_percent: delta(amount(t.revenue), amount(previous.revenue)) } : {}) },
      { label: "Orders", value: t.orders, format: "count", ...(previous ? { delta_percent: delta(t.orders, previous.orders) } : {}) },
      { label: "Units", value: t.units, format: "count", ...(previous ? { delta_percent: delta(t.units, previous.units) } : {}) },
      {
        label: "Average order",
        value: averageOrderValue(t),
        format: "money",
        ...(previous ? { delta_percent: (() => { const a = averageOrderValue(t); const b = averageOrderValue(previous); return a === null || b === null ? null : percentChange(b, a); })() } : {}),
      },
    ],
  };
}

function monthChart(id: string, title: string, months: GroupRow[]): Panel {
  return {
    kind: "chart",
    id,
    title,
    chart: "column",
    format: "money",
    series: months.map((m) => ({ label: monthLabel(m.key), value: amount(m.revenue) })),
    empty_text: EMPTY_SALES,
  };
}

function rankingPanels(prefix: string, noun: string, rows: GroupRow[], totals: Totals | undefined): Panel[] {
  const shownRevenue = rows.reduce((sum, r) => sum + Math.round(amount(r.revenue) * 100), 0) / 100;
  const total = totals ? amount(totals.revenue) : 0;
  const share = total > 0 ? Math.round((shownRevenue / total) * 1000) / 10 : null;
  return [
    {
      kind: "chart",
      id: `${prefix}-chart`,
      title: `Top ${rows.length} ${noun} by revenue`,
      chart: "bar",
      format: "money",
      series: rows.map((r) => ({ label: r.key.slice(0, 60), value: amount(r.revenue) })),
      empty_text: EMPTY_SALES,
    },
    {
      kind: "table",
      id: `${prefix}-table`,
      title: `${noun[0].toUpperCase()}${noun.slice(1)} ranked by revenue`,
      // share = shown revenue as a percent of the period's total (server-computed).
      ...(share !== null ? { note: `These ${rows.length} make up ${share}% of the period's revenue.` } : {}),
      columns: [
        { key: "name", label: noun === "products" ? "Product" : "Customer", format: "text" },
        { key: "orders", label: "Orders", format: "count" },
        { key: "units", label: "Units", format: "count" },
        { key: "revenue", label: "Revenue", format: "money" },
      ],
      rows: rows.map((r) => ({ name: r.key.slice(0, 200), orders: r.orders, units: r.units, revenue: amount(r.revenue) })),
      empty_text: EMPTY_SALES,
    },
  ];
}

/** The panels for ONE intent. The order of intents is the order on screen. */
export function panelsFor(intent: IntentName, d: Loaded): Panel[] {
  switch (intent) {
    case "sales_overview":
      return [totalsKpi("overview-kpi", "Sales overview", d.totals!), monthChart("overview-chart", "Revenue by month", d.months ?? [])];
    case "sales_trend":
      return [
        monthChart("trend-chart", "Revenue trend by month", d.months ?? []),
        {
          kind: "table",
          id: "trend-table",
          title: "Monthly numbers",
          columns: [
            { key: "month", label: "Month", format: "text" },
            { key: "orders", label: "Orders", format: "count" },
            { key: "units", label: "Units", format: "count" },
            { key: "revenue", label: "Revenue", format: "money" },
          ],
          rows: (d.months ?? []).map((m) => ({ month: monthLabel(m.key), orders: m.orders, units: m.units, revenue: amount(m.revenue) })),
          empty_text: EMPTY_SALES,
        },
      ];
    case "top_products":
      return rankingPanels("products", "products", d.products ?? [], d.totals);
    case "top_customers":
      return rankingPanels("customers", "customers", d.customers ?? [], d.totals);
    case "period_comparison": {
      const now = d.totals!;
      const before = d.previousTotals!;
      return [
        {
          ...totalsKpi("compare-kpi", "This period compared with the period before", now, before),
          note: `${d.from} up to ${d.to}, compared with ${d.previousFrom} up to ${d.from} (same length: whole months when the period is whole months). Change in percent; "—" when the earlier period had nothing to compare with.`,
        } as Panel,
        {
          kind: "chart",
          id: "compare-chart",
          title: "Revenue: earlier period vs this period",
          chart: "bar",
          format: "money",
          series: [
            { label: `${d.previousFrom} to ${d.from}`, value: amount(before.revenue) },
            { label: `${d.from} to ${d.to}`, value: amount(now.revenue) },
          ],
          empty_text: EMPTY_SALES,
        },
      ];
    }
    case "sales_forecast": {
      const months = d.months ?? [];
      const projected = linearForecast(months);
      return [
        {
          kind: "chart",
          id: "forecast-chart",
          title: "Revenue by month, with a 3-month projection",
          note:
            projected.length === 0
              ? "Not enough months of sales in this period to project a trend (at least 3 are needed)."
              : `Projection: a straight-line trend through the last ${Math.min(months.length, FORECAST_BASIS)} months. It is an ESTIMATE from past sales only, not a promise.`,
          chart: "column",
          format: "money",
          series: [
            ...months.map((m) => ({ label: monthLabel(m.key), value: amount(m.revenue) })),
            ...projected.map((p) => ({ label: monthLabel(p.key), value: p.value, estimate: true })),
          ],
          empty_text: EMPTY_SALES,
        },
        {
          kind: "kpi",
          id: "forecast-kpi",
          title: "Projection (estimate)",
          items:
            projected.length === 0
              ? [{ label: "Next month", value: null, format: "money", hint: "not enough data" }]
              : projected.map((p) => ({ label: monthLabel(p.key), value: p.value, format: "money" as const, hint: "estimate" })),
        },
      ];
    }
    case "recent_orders": {
      const orders = d.orders ?? [];
      return [
        {
          kind: "table",
          id: "orders-table",
          title: "Newest orders in the period",
          columns: [
            { key: "order_id", label: "Order", format: "text" },
            { key: "order_date", label: "Date", format: "date" },
            { key: "customer", label: "Customer", format: "text" },
            { key: "lines", label: "Lines", format: "count" },
            { key: "total", label: "Total", format: "money" },
          ],
          rows: orders.map((o) => ({ order_id: o.order_id, order_date: o.order_date, customer: o.customer_name.slice(0, 200), lines: o.lines, total: amount(o.total) })),
          empty_text: "No orders in this period.",
        },
        {
          kind: "kpi",
          id: "orders-kpi",
          title: "Orders in the period",
          items: [
            { label: "Orders", value: d.totals?.orders ?? 0, format: "count" },
            { label: "Revenue", value: amount(d.totals?.revenue), format: "money" },
          ],
        },
      ];
    }
    case "my_draft_order": {
      const draft = d.draft ?? null;
      const lines = draft?.lines ?? [];
      return [
        {
          kind: "kpi",
          id: "draft-kpi",
          title: "My draft order",
          note: draft
            ? `Customer: ${draft.customer ? draft.customer.name.slice(0, 120) : "not chosen yet"}. Not an order yet: nothing is saved until you ask to submit the draft.`
            : "You have no draft order. Ask to start one (for example \"start an order for customer 7\").",
          items: [
            { label: "Products", value: lines.length, format: "count" },
            { label: "Units", value: lines.reduce((s, l) => s + l.quantity, 0), format: "count" },
          ],
        },
        {
          kind: "table",
          id: "draft-table",
          title: "Draft lines",
          columns: [
            { key: "product_id", label: "Product id", format: "count" },
            { key: "product", label: "Product", format: "text" },
            { key: "quantity", label: "Quantity", format: "count" },
          ],
          rows: lines.map((l) => ({ product_id: l.product_id, product: l.product_name.slice(0, 200), quantity: l.quantity })),
          empty_text: "The draft has no products yet.",
        },
      ];
    }
    case "import_status": {
      const imports = d.imports ?? [];
      const running = imports.filter((i) => i.status === "queued" || i.status === "processing").length;
      return [
        {
          kind: "kpi",
          id: "imports-kpi",
          title: "My recent imports",
          items: [
            { label: "Imports shown", value: imports.length, format: "count" },
            { label: "Still running", value: running, format: "count" },
            { label: "Rows imported", value: imports.reduce((s, i) => s + i.succeeded_rows, 0), format: "count" },
            { label: "Rows failed or refused", value: imports.reduce((s, i) => s + i.failed_rows + i.refused_rows, 0), format: "count" },
          ],
        },
        {
          kind: "table",
          id: "imports-table",
          title: "Imports you started (newest first)",
          columns: [
            { key: "import_id", label: "Import", format: "text" },
            { key: "status", label: "Status", format: "text" },
            { key: "total_rows", label: "Rows", format: "count" },
            { key: "succeeded_rows", label: "Imported", format: "count" },
            { key: "problem_rows", label: "Failed/refused", format: "count" },
            { key: "created_at", label: "Started", format: "date" },
          ],
          rows: imports.map((i) => ({
            import_id: i.import_id,
            status: i.status,
            total_rows: i.total_rows,
            succeeded_rows: i.succeeded_rows,
            problem_rows: i.failed_rows + i.refused_rows,
            created_at: i.created_at.slice(0, 10),
          })),
          empty_text: "You have not started any imports in this company.",
        },
      ];
    }
    case "report_runs":
      return [
        {
          kind: "report",
          id: "reports",
          title: "Recent sales report runs",
          note: "Each run is a background job. Ask for a run's status by its id for details, or to approve one (admins only).",
          runs: (d.reports ?? []).map((r) => ({
            run_id: r.run_id.slice(0, 100),
            status: r.status as never,
            period: `${r.period_start} to ${r.period_end}`,
            orders: r.orders,
            revenue: r.revenue === null ? null : amount(r.revenue),
            created_at: r.created_at.slice(0, 19),
          })),
          empty_text: "No sales reports have been started in this company.",
        },
      ];
  }
}

/** The one period form shown under every screen that depends on dates. */
export const DATED_INTENTS: ReadonlySet<IntentName> = new Set([
  "sales_overview",
  "sales_trend",
  "top_products",
  "top_customers",
  "period_comparison",
  "sales_forecast",
  "recent_orders",
]);

export function periodForm(from: string, to: string): Panel {
  return { kind: "form", id: "period-form", title: "Change the period", form: "period", from, to };
}

/** One short text line per panel, for clients without widgets and for the model. */
export function panelText(panel: Panel): string {
  const q = (s: string) => JSON.stringify(s);
  switch (panel.kind) {
    case "kpi":
      return `${panel.title}: ${panel.items
        .map((i) => `${i.label} ${i.value === null ? "n/a" : i.format === "money" ? `PKR ${i.value.toFixed(2)}` : i.value}${i.delta_percent === undefined ? "" : ` (${i.delta_percent === null ? "no comparison" : `${i.delta_percent > 0 ? "+" : ""}${i.delta_percent}%`})`}${i.hint ? ` [${i.hint}]` : ""}`)
        .join("; ")}${panel.note ? `. ${panel.note}` : ""}`;
    case "chart":
      return `${panel.title}: ${panel.series.length === 0 ? panel.empty_text : panel.series.map((s) => `${q(s.label)} ${s.value.toFixed(2)}${s.estimate ? " (estimate)" : ""}`).join("; ")}`;
    case "table":
      return `${panel.title}: ${panel.rows.length === 0 ? panel.empty_text : panel.rows.map((r) => panel.columns.map((c) => (typeof r[c.key] === "string" ? q(String(r[c.key])) : String(r[c.key] ?? ""))).join(" | ")).join("; ")}`;
    case "report":
      return `${panel.title}: ${panel.runs.length === 0 ? panel.empty_text : panel.runs.map((r) => `${r.run_id} ${r.status} ${r.period}${r.revenue === null ? "" : ` revenue ${r.revenue.toFixed(2)}`}`).join("; ")}`;
    case "form":
      return `(A form lets the user change the period: ${panel.from} up to ${panel.to}.)`;
  }
}
