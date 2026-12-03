// Step 13: Zod schemas for the report Workflow's params, its approval event and
// the three report tools. One schema per shape gives the TypeScript type, the
// runtime check and (for the tools) the JSON Schema the model sees.
import { z } from "zod";
import { SAFE_ID, TenantEnvelopeSchema } from "../tenant";
import { REPORT_STATUSES } from "./store";

/** The Workflow's name in wrangler.jsonc, and the approval event type (letters, digits, - and _ only). */
export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-13-sales-report";
export const APPROVAL_EVENT_TYPE = "manager-approval";
/** How long a finished report waits for a manager before it expires. */
export const APPROVAL_TIMEOUT = "24 hours";

/** A run id is the Workflow instance id: rpt-<uuid> (the instance-id rules allow letters, digits, - and _). */
export const RUN_ID = /^rpt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const runIdFor = (reportId: string): string => `rpt-${reportId}`;

const YEAR_MIN = 2000;
const YEAR_MAX = 2100;

/**
 * What a Workflow instance is started with: ONLY ids, never a decision. The
 * envelope is the step 7 tenant envelope built from the verified token; who
 * may do what is re-checked in the database by the Workflow itself.
 */
export const SalesReportParamsSchema = z.strictObject({
  v: z.literal(1),
  envelope: TenantEnvelopeSchema,
  reportId: z.uuid(),
  year: z.number().int().min(YEAR_MIN).max(YEAR_MAX),
});
export type SalesReportParams = z.infer<typeof SalesReportParamsSchema>;

/**
 * The approval event. approve_report puts the approver's id here, but the
 * Workflow never trusts it as proof: it re-reads that person's membership and
 * role right before publishing.
 */
export const ApprovalPayloadSchema = z.strictObject({
  approverId: z.string().regex(SAFE_ID),
  requestId: z.string().min(1).max(64),
  approvedAt: z.iso.datetime(),
});
export type ApprovalPayload = z.infer<typeof ApprovalPayloadSchema>;

// ---------- tools ----------

const runId = z
  .string()
  .regex(RUN_ID, "Use the run_id that start_sales_report returned (it looks like rpt-1b2c...).")
  .describe("The run_id that start_sales_report returned, e.g. rpt-0f8e2c4a-....");

export const startReportInputSchema = z.strictObject({
  year: z
    .number()
    .int()
    .min(YEAR_MIN)
    .max(YEAR_MAX)
    .describe("The calendar year to report on, January 1 to December 31, e.g. 2024."),
});

export const startReportOutputSchema = z.object({
  run_id: z.string(),
  year: z.number().int(),
  status: z.enum(REPORT_STATUSES),
});

export const reportRunInputSchema = z.strictObject({ run_id: runId });

const summarySchema = z.object({
  totals: z.object({ orders: z.number(), lines: z.number(), units: z.number(), revenue: z.number(), pages: z.number() }),
  monthly: z.array(z.object({ month: z.number(), orders: z.number(), units: z.number(), revenue: z.number() })),
  top_products: z.array(z.object({ product_id: z.number(), name: z.string(), units: z.number(), revenue: z.number() })),
  products_sold: z.number(),
  top_customers: z.array(z.object({ customer_id: z.number(), name: z.string(), orders: z.number(), revenue: z.number() })),
  customers_buying: z.number(),
});
export type ReportSummaryOut = z.infer<typeof summarySchema>;

export const reportStatusOutputSchema = z.object({
  run_id: z.string(),
  year: z.number().int(),
  status: z.enum(REPORT_STATUSES),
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
  summary: summarySchema.nullable(),
});

export const approveReportOutputSchema = z.object({
  run_id: z.string(),
  approval_sent: z.boolean(),
  status: z.enum(REPORT_STATUSES),
});
