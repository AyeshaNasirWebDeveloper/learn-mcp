// Step 14: the report OUTPUT schemas that both the server and the TaskStatus
// widget use. Only zod is imported here (no Workers or database types), so the
// browser bundle and tsconfig.widgets.json can load this file. One schema gives
// the tool's outputSchema, the TypeScript type and the widget's runtime check.
import { z } from "zod";

/** Every status a report row can have (the reports_status_valid CHECK, 0013). */
export const REPORT_STATUSES = [
  "running",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "failed",
  "expired",
  "cancelled",
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** What generate_sales_report returns to a client WITHOUT Tasks (a plain tool result). */
export const generateReportOutputSchema = z.object({
  run_id: z.string().nullable(),
  from_month: z.string(),
  to_month: z.string(),
  months: z.number().int(),
  status: z.enum([...REPORT_STATUSES, "needs_confirmation"]),
  orders_in_range: z.number().int().nullable(),
  task: z.literal(false),
});

export const cancelReportOutputSchema = z.object({
  run_id: z.string(),
  cancelled: z.boolean(),
  status: z.enum(REPORT_STATUSES),
});

const summarySchema = z.object({
  totals: z.object({ orders: z.number(), lines: z.number(), units: z.number(), revenue: z.number(), pages: z.number() }),
  monthly: z.array(
    z.object({ period: z.string(), year: z.number(), month: z.number(), orders: z.number(), units: z.number(), revenue: z.number() }),
  ),
  top_products: z.array(z.object({ product_id: z.number(), name: z.string(), units: z.number(), revenue: z.number() })),
  products_sold: z.number(),
  top_customers: z.array(z.object({ customer_id: z.number(), name: z.string(), orders: z.number(), revenue: z.number() })),
  customers_buying: z.number(),
});
export type ReportSummaryOut = z.infer<typeof summarySchema>;

/** Step 14: the MCP task status a report maps to (the same words tasks/get uses). */
export const TASK_STATUSES = ["working", "input_required", "completed", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const reportStatusOutputSchema = z.object({
  run_id: z.string(),
  /** The calendar year when the report is exactly one year, otherwise null. */
  year: z.number().int().nullable(),
  from_month: z.string(),
  to_month: z.string(),
  months: z.number().int(),
  status: z.enum(REPORT_STATUSES),
  task_status: z.enum(TASK_STATUSES),
  finished: z.boolean(),
  stage: z.string(),
  /** The Workflow engine's own view: queued, running, waiting, complete, errored, ... or unknown. */
  workflow_status: z.string(),
  pages_read: z.number().int(),
  orders_counted: z.number().int(),
  reason: z.string().nullable(),
  error: z.string().nullable(),
  requested_by_you: z.boolean(),
  approved_at: z.string().nullable(),
  published_at: z.string().nullable(),
  created_at: z.string(),
  /** Step 14: set while (or after) the report waited for the requester's confirmation of a long range. */
  confirmation: z
    .object({ orders_in_range: z.number().int(), months: z.number().int(), answered: z.boolean() })
    .nullable(),
  cancelled_at: z.string().nullable(),
  summary: summarySchema.nullable(),
});
export type ReportStatusOut = z.infer<typeof reportStatusOutputSchema>;
