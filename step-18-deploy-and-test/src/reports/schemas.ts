// Step 13: Zod schemas for the report Workflow's params, its approval event and
// the three report tools.
// Step 14: params v2 carry a PERIOD of whole months (1 to 36) instead of only a
// year; a second event (the requester's range confirmation, sent by
// tasks/update or never); and the generate_sales_report and
// cancel_sales_report tools. One schema per shape gives the TypeScript type, the
// runtime check and (for the tools) the JSON Schema the model sees.
import { z } from "zod";
import { confirmationTokenField } from "../confirmations";
import { SAFE_ID, TenantEnvelopeSchema } from "../tenant";
import { REPORT_STATUSES } from "./view-schemas";

// The output schemas a widget also reads live in view-schemas.ts (no Workers
// imports, so the browser bundle and its typecheck can use them).
export {
  TASK_STATUSES,
  cancelReportOutputSchema,
  generateReportOutputSchema,
  reportStatusOutputSchema,
  type ReportStatusOut,
  type ReportSummaryOut,
  type TaskStatus,
} from "./view-schemas";

/** The Workflow's name in wrangler.jsonc, and the approval event type (letters, digits, - and _ only). */
export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-18-sales-report";
export const APPROVAL_EVENT_TYPE = "manager-approval";
/** How long a finished report waits for a manager before it expires. */
export const APPROVAL_TIMEOUT = "24 hours";
/** Step 14: the requester's answer to "this range is longer than a year, build it?". */
export const CONFIRMATION_EVENT_TYPE = "range-confirmation";
/**
 * The Workflow waits for the answer in rounds of this length. After each round
 * without an answer it re-checks (in D1) that the requester is still a member,
 * so a person removed while the task waits is cancelled within one round.
 */
export const CONFIRMATION_ROUND = "5 minutes";
/** Rounds before an unanswered confirmation cancels the report: 24 x 5 minutes = 2 hours. */
export const CONFIRMATION_ROUNDS = 24;
/** A period longer than this many months needs the requester's confirmation. */
export const CONFIRM_ABOVE_MONTHS = 12;
/** The longest period one report may cover. */
export const MAX_PERIOD_MONTHS = 36;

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
const MONTH_START = /^(20\d\d|2100)-(0[1-9]|1[0-2])-01$/;
/** Number of whole months from start (inclusive) to end (exclusive), both "YYYY-MM-01". */
export function monthsBetween(start: string, end: string): number {
  const [ys, ms] = start.split("-").map(Number);
  const [ye, me] = end.split("-").map(Number);
  return ye * 12 + me - (ys * 12 + ms);
}

export const PeriodSchema = z
  .strictObject({ start: z.string().regex(MONTH_START), end: z.string().regex(MONTH_START) })
  .refine((p) => monthsBetween(p.start, p.end) >= 1 && monthsBetween(p.start, p.end) <= MAX_PERIOD_MONTHS, {
    message: `A period covers 1 to ${MAX_PERIOD_MONTHS} whole months.`,
  });

/** The calendar year a period is exactly, or null. Stored in reports.year (0013). */
export function yearOfPeriod(period: { start: string; end: string }): number | null {
  const year = Number(period.start.slice(0, 4));
  return period.start === `${year}-01-01` && period.end === `${year + 1}-01-01` ? year : null;
}

export const SalesReportParamsSchema = z
  .strictObject({
    v: z.literal(2),
    envelope: TenantEnvelopeSchema,
    reportId: z.uuid(),
    period: PeriodSchema,
    /**
     * true only when the requester already confirmed a long range in the
     * plain-tool fallback (generate_sales_report with confirm_large_range,
     * for clients without Tasks). Set by our tool, never by the model directly.
     */
    preconfirmed: z.boolean(),
  })
  .refine((p) => p.period.end <= `${YEAR_MAX + 1}-01-01` && p.period.start >= `${YEAR_MIN}-01-01`, { message: "Period out of range." });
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

/**
 * Step 14: the requester's answer to the range confirmation. tasks/update
 * builds it from the verified caller (never from the client's words beyond the
 * accept/decline choice), and the Workflow re-checks in D1 that the responder
 * IS the requester and still a member before it acts on it.
 */
export const ConfirmationPayloadSchema = z.strictObject({
  responderId: z.string().regex(SAFE_ID),
  requestId: z.string().min(1).max(64),
  decision: z.enum(["confirm", "decline"]),
  answeredAt: z.iso.datetime(),
});
export type ConfirmationPayload = z.infer<typeof ConfirmationPayloadSchema>;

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

/** cancel_sales_report: the run to cancel, plus the optional two-call fallback token. */
export const cancelReportInputSchema = z.strictObject({ run_id: runId, confirmation_token: confirmationTokenField });

const MONTH = /^(20\d\d|2100)-(0[1-9]|1[0-2])$/;
const month = (what: string) =>
  z.string().regex(MONTH, `Use a month as YYYY-MM, e.g. 2024-07.`).describe(`The ${what} month of the report, as YYYY-MM (inclusive).`);

/** Step 14: generate_sales_report. A range of whole months, from_month to to_month inclusive. */
export const generateReportInputSchema = z
  .strictObject({
    from_month: month("first"),
    to_month: month("last"),
    confirm_large_range: z
      .boolean()
      .optional()
      .describe(
        `Only for clients WITHOUT the MCP Tasks extension: set true ONLY after the user has explicitly confirmed a range longer than ${CONFIRM_ABOVE_MONTHS} months. Clients with Tasks get a confirmation form instead, and this field is ignored.`,
      ),
  })
  .refine((v) => v.from_month <= v.to_month, { message: "to_month must be the same as or after from_month.", path: ["to_month"] })
  .refine((v) => monthsBetween(`${v.from_month}-01`, `${v.to_month}-01`) + 1 <= MAX_PERIOD_MONTHS, {
    message: `A report covers at most ${MAX_PERIOD_MONTHS} months.`,
    path: ["to_month"],
  });

/** "2024-03".."2025-08" (inclusive months) -> { start: "2024-03-01", end: "2025-09-01" }. */
export function periodFromMonths(fromMonth: string, toMonth: string): { start: string; end: string } {
  const [y, m] = toMonth.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  return { start: `${fromMonth}-01`, end: `${next}-01` };
}




export const approveReportOutputSchema = z.object({
  run_id: z.string(),
  approval_sent: z.boolean(),
  status: z.enum(REPORT_STATUSES),
});
