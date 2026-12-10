// Step 19: the dashboard's APPROVED parts and its intents, as Zod 4 schemas.
//
// Generative UI with "approved parts" (book lesson 20.10): the model chooses
// WHICH screen answers the user's request (an intent), and the server fills it
// from data it reads itself. The model never writes HTML and never sends panel
// specs: it only names intents. The server builds the spec, validates it with
// dashboardSchema below before returning it, and the widget validates it AGAIN
// with the same schema before drawing anything. A panel whose kind is not on
// the approved list (kpi, table, chart, form, report), or which carries any
// field these schemas do not name, is rejected on both sides.
//
// Only zod is imported here (no Workers or database types), so the browser
// bundle (widgets/dashboard) and tsconfig.widgets.json can load this file.
import { z } from "zod";

// ---------- intents ----------

/** The ten things a manager can ask the dashboard for. */
export const INTENT_NAMES = [
  "sales_overview",
  "sales_trend",
  "top_products",
  "top_customers",
  "period_comparison",
  "sales_forecast",
  "recent_orders",
  "my_draft_order",
  "import_status",
  "report_runs",
] as const;
export type IntentName = (typeof INTENT_NAMES)[number];

/** One line per intent, used in the tool description and in the text answer. */
export const INTENT_HELP: Record<IntentName, string> = {
  sales_overview: "how did we do in a period: revenue, orders, units and average order value cards plus revenue by month",
  sales_trend: "revenue by month as a column chart, with the numbers in a table",
  top_products: "best-selling products ranked by revenue (chart and table)",
  top_customers: "best customers ranked by revenue (chart and table)",
  period_comparison: "this period against the period of the same length just before it, with the change in percent",
  sales_forecast: "revenue by month plus a simple linear projection of the next three months, marked as an estimate",
  recent_orders: "the newest orders in the period (table) with their count and total",
  my_draft_order: "the user's own unsubmitted draft order (from their personal draft, not the database)",
  import_status: "the user's own recent bulk CSV imports and how many rows each imported or failed",
  report_runs: "the company's recent sales report runs (background jobs) with their status and totals",
};

/** Which store each intent reads, shown in the widget footer (book lesson 20.15). */
export const INTENT_SOURCE: Record<IntentName, "neon" | "durable_object" | "neon_queue_import" | "neon_workflow_report"> = {
  sales_overview: "neon",
  sales_trend: "neon",
  top_products: "neon",
  top_customers: "neon",
  period_comparison: "neon",
  sales_forecast: "neon",
  recent_orders: "neon",
  my_draft_order: "durable_object",
  import_status: "neon_queue_import",
  report_runs: "neon_workflow_report",
};

// ---------- the approved widget library ----------

/** The ONLY panel kinds a dashboard may contain. */
export const PANEL_KINDS = ["kpi", "table", "chart", "form", "report"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

const id = z.string().regex(/^[a-z0-9-]{1,40}$/);
const title = z.string().min(1).max(80);
const note = z.string().max(300);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** How a number is shown. Money is PKR (the company's currency in this bootcamp). */
export const VALUE_FORMATS = ["money", "count", "percent"] as const;
const valueFormat = z.enum(VALUE_FORMATS);

export const kpiPanelSchema = z.strictObject({
  kind: z.literal("kpi"),
  id,
  title,
  note: note.optional(),
  items: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(40),
        // null = no value (for example an average with no orders); never invented.
        value: z.number().finite().nullable(),
        format: valueFormat,
        // Change against a comparison period, in percent; null when it cannot be computed.
        delta_percent: z.number().finite().nullable().optional(),
        hint: z.string().max(80).optional(),
      }),
    )
    .min(1)
    .max(6),
});

const COLUMN_FORMATS = ["text", "money", "count", "date", "percent"] as const;
export const tablePanelSchema = z.strictObject({
  kind: z.literal("table"),
  id,
  title,
  note: note.optional(),
  columns: z
    .array(z.strictObject({ key: z.string().regex(/^[a-z_]{1,30}$/), label: z.string().min(1).max(40), format: z.enum(COLUMN_FORMATS) }))
    .min(1)
    .max(6),
  // Cells are plain values. Text cells are drawn as TEXT by React, never as HTML.
  rows: z.array(z.record(z.string(), z.union([z.string().max(200), z.number().finite(), z.null()]))).max(25),
  empty_text: z.string().max(120),
});

export const chartPanelSchema = z.strictObject({
  kind: z.literal("chart"),
  id,
  title,
  note: note.optional(),
  // column = a series in time order (months); bar = a ranking.
  chart: z.enum(["column", "bar"]),
  format: valueFormat,
  series: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(60),
        value: z.number().finite().min(0),
        // true for projected (forecast) values, drawn differently and labelled.
        estimate: z.boolean().optional(),
      }),
    )
    .max(24),
  empty_text: z.string().max(120),
});

/** The one form: change the period, which re-runs show_dashboard (read-only) for the same intents. */
export const formPanelSchema = z.strictObject({
  kind: z.literal("form"),
  id,
  title,
  note: note.optional(),
  form: z.literal("period"),
  from: isoDay,
  to: isoDay,
});

export const REPORT_PANEL_STATUSES = [
  "running",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "failed",
  "expired",
  "cancelled",
] as const;

export const reportPanelSchema = z.strictObject({
  kind: z.literal("report"),
  id,
  title,
  note: note.optional(),
  runs: z
    .array(
      z.strictObject({
        run_id: z.string().max(100),
        status: z.enum(REPORT_PANEL_STATUSES),
        period: z.string().max(40),
        orders: z.number().int().nullable(),
        revenue: z.number().finite().nullable(),
        created_at: z.string().max(40),
      }),
    )
    .max(5),
  empty_text: z.string().max(120),
});

/** A panel is EXACTLY one of the approved kinds; anything else fails to parse. */
export const panelSchema = z.discriminatedUnion("kind", [kpiPanelSchema, tablePanelSchema, chartPanelSchema, formPanelSchema, reportPanelSchema]);
export type Panel = z.infer<typeof panelSchema>;

export const MAX_INTENTS_PER_SCREEN = 3;

/** The whole screen: the tool's outputSchema AND what the widget checks before drawing. */
export const dashboardSchema = z.strictObject({
  intents: z.array(z.enum(INTENT_NAMES)).min(1).max(MAX_INTENTS_PER_SCREEN),
  from: isoDay,
  to: isoDay,
  currency: z.literal("PKR"),
  panels: z.array(panelSchema).min(1).max(16),
  // The dates the company's orders cover, when the chosen period had no sales; else null.
  data_range: z
    .strictObject({ first_order_date: z.string().nullable(), last_order_date: z.string().nullable(), orders: z.number().int() })
    .nullable(),
});
export type Dashboard = z.infer<typeof dashboardSchema>;
