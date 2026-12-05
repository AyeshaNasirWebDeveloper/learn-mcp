// Step 14: the report logic shared by the plain tools (src/reports/tools.ts)
// and the MCP Tasks handlers (src/reports/tasks.ts). Both faces drive the SAME
// Workflow and the SAME reports row, so nothing here exists twice:
//
//   startReport    record the row, then create the Workflow instance
//   findReport     the run, looked up in the CALLER'S company (row-level
//                  security + org_id filter) BEFORE the engine is asked anything
//   engineStatus   the Workflow instance's own status, error NAME only
//   reportView     the status object get_report_status returns (and the result
//                  of a completed task)
//   taskStatusOf   the MCP task status a report maps to
//   cancelReport   mark cancelled (guarded), then terminate the instance
//
// The company and user always come from the verified token (ctx), never from
// an argument.
import { toSafeError, type TenantDb } from "../db";
import { tenantEnvelope, type TenantContext } from "../tenant";
import { monthsOf, type Period } from "./aggregate";
import {
  APPROVAL_EVENT_TYPE,
  CONFIRMATION_EVENT_TYPE,
  monthsBetween,
  runIdFor,
  yearOfPeriod,
  type ApprovalPayload,
  type ConfirmationPayload,
  type ReportStatusOut,
  type ReportSummaryOut,
  type SalesReportParams,
  type TaskStatus,
} from "./schemas";
import {
  FINISHED_REPORT_STATUSES,
  INSERT_REPORT_SQL,
  MARK_FAILED_SQL,
  OPEN_REPORT_FOR_PERIOD_SQL,
  REPORT_BY_RUN_SQL,
  markCancelled,
  type ReportStatus,
} from "./store";

/** The Workflow binding as the tools use it (env.SALES_REPORT_WORKFLOW in production; a fake in tests). */
export type ReportRuns = {
  create(id: string, params: SalesReportParams): Promise<void>;
  /** The engine's status of one instance, with an error NAME only (messages can carry details). */
  status(id: string): Promise<{ status: string; errorName: string | null }>;
  sendApproval(id: string, payload: ApprovalPayload): Promise<void>;
  /** Step 14: the requester's answer to the range confirmation (tasks/update). */
  sendConfirmation(id: string, payload: ConfirmationPayload): Promise<void>;
  /** Step 14: stops the instance for good (tasks/cancel, cancel_sales_report). */
  terminate(id: string): Promise<void>;
};

/** The real binding, wrapped in the small interface above. */
export function workflowRuns(binding: Workflow): ReportRuns {
  return {
    create: async (id, params) => {
      await binding.create({ id, params });
    },
    status: async (id) => {
      const s = await (await binding.get(id)).status();
      return { status: s.status, errorName: s.error?.name ?? null };
    },
    sendApproval: async (id, payload) => {
      await (await binding.get(id)).sendEvent({ type: APPROVAL_EVENT_TYPE, payload });
    },
    sendConfirmation: async (id, payload) => {
      await (await binding.get(id)).sendEvent({ type: CONFIRMATION_EVENT_TYPE, payload });
    },
    terminate: async (id) => {
      await (await binding.get(id)).terminate();
    },
  };
}

export const NOT_STARTED_REASON = "Failed: the report could not be started. Nothing was built; start a new report.";
export const cancelledByReason = (by: "requester" | "admin"): string =>
  by === "requester"
    ? "Cancelled by the person who started this report. Nothing more will be built or published."
    : "Cancelled by an admin of this company. Nothing more will be built or published.";

/** "2024-03-01".."2025-09-01" -> "2024-03".."2025-08" (inclusive months). */
export function monthsLabel(period: Period): { from_month: string; to_month: string; months: number } {
  const all = monthsOf(period);
  return { from_month: all[0], to_month: all[all.length - 1], months: all.length };
}

// ---------- start ----------

export type StartOutcome =
  | { kind: "started"; runId: string; createdAt: string }
  | { kind: "already_open"; runId: string; status: string }
  | { kind: "error"; message: string };

/**
 * Records the report and starts its Workflow instance. The row exists BEFORE
 * the instance, so the Workflow, get_report_status and tasks/get always find
 * it; the one-open-report-per-period index guards races. `preconfirmed` is
 * true only when the requester already confirmed a long range in the plain
 * tool fallback (clients without Tasks).
 */
export async function startReport(
  ctx: TenantContext,
  db: TenantDb,
  runs: ReportRuns,
  period: Period,
  preconfirmed: boolean,
  tool: string,
): Promise<StartOutcome> {
  const dbError = { kind: "error", message: "The report could not be started because the database returned an error. Nothing was started. Try again in a moment." } as const;
  try {
    const [[open]] = await db.read([{ text: OPEN_REPORT_FOR_PERIOD_SQL, params: [ctx.orgId, period.start, period.end] }]);
    if (open) return { kind: "already_open", runId: String(open.workflow_instance_id), status: String(open.status) };
  } catch (error) {
    console.error(`${tool}: could not check open reports`, { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
    return dbError;
  }

  const reportId = crypto.randomUUID();
  const runId = runIdFor(reportId);
  try {
    await db.write((q) => q(INSERT_REPORT_SQL, [ctx.orgId, reportId, runId, ctx.userId, yearOfPeriod(period), period.start, period.end]));
  } catch (error) {
    const code = toSafeError(error).code;
    if (code === "23505") {
      const [[open]] = await db.read([{ text: OPEN_REPORT_FOR_PERIOD_SQL, params: [ctx.orgId, period.start, period.end] }]).catch(() => [[undefined]]);
      if (open) return { kind: "already_open", runId: String(open.workflow_instance_id), status: String(open.status) };
    }
    console.error(`${tool}: could not record the report`, { requestId: ctx.requestId, code: code ?? "none" });
    return dbError;
  }

  try {
    // Params carry ONLY ids, the period and the preconfirmed flag: the step 7
    // tenant envelope comes from the verified token.
    await runs.create(runId, { v: 2, envelope: tenantEnvelope(ctx), reportId, period, preconfirmed });
  } catch (error) {
    console.error(`${tool}: could not create the Workflow instance`, {
      requestId: ctx.requestId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    // Close the row so the period is free again and the status is honest.
    await db.write((q) => q(MARK_FAILED_SQL, [ctx.orgId, runId, NOT_STARTED_REASON])).catch(() => {});
    return { kind: "error", message: "The report could not be started because the background job service returned an error. Nothing was built. Try again in a moment." };
  }
  return { kind: "started", runId, createdAt: new Date().toISOString() };
}

// ---------- read ----------

export type ReportRow = Record<string, unknown>;

/**
 * The run in the CALLER'S company, or undefined. Another company's run is
 * hidden by row-level security and the org_id filter, so it is
 * indistinguishable from a run that does not exist. Throws on a database error.
 */
export async function findReport(ctx: TenantContext, db: TenantDb, runId: string): Promise<ReportRow | undefined> {
  const [[row]] = await db.read([{ text: REPORT_BY_RUN_SQL, params: [ctx.orgId, runId] }]);
  return row;
}

export type EngineStatus = { status: string; errorName: string | null };

/** Asks the engine. Only ever called for a run already proven to be the caller's company's. */
export async function engineStatus(ctx: TenantContext, runs: ReportRuns, runId: string): Promise<EngineStatus> {
  try {
    return await runs.status(runId);
  } catch (error) {
    console.warn("report: engine status unavailable", { requestId: ctx.requestId, errorName: error instanceof Error ? error.name : typeof error });
    return { status: "unknown", errorName: null };
  }
}

const iso = (value: unknown): string | null => (value === null || value === undefined ? null : new Date(String(value)).toISOString());
const json = <T>(value: unknown): T | null => (value === null || value === undefined ? null : ((typeof value === "string" ? JSON.parse(value) : value) as T));

type MonthlyStored = { period?: string; year?: number; month: number; orders: number; units: number; revenue: number }[];
type Products = { top: ReportSummaryOut["top_products"]; products_sold: number };
type Customers = { top: ReportSummaryOut["top_customers"]; customers_buying: number };

export function periodOf(row: ReportRow): Period {
  return { start: String(row.period_start), end: String(row.period_end) };
}

/** The saved summaries, trimmed to what a model needs (top 5 each). */
function summaryFrom(row: ReportRow): ReportSummaryOut | null {
  const totals = json<ReportSummaryOut["totals"]>(row.totals);
  const monthly = json<MonthlyStored>(row.monthly_summary);
  const products = json<Products>(row.product_summary);
  const customers = json<Customers>(row.customer_summary);
  if (!totals || !monthly || !products || !customers) return null;
  // Step 13 rows (copied into this branch) stored months as 1-12 of `year`.
  const fallbackYear = Number(String(row.period_start).slice(0, 4));
  return {
    totals,
    monthly: monthly.map((m) => {
      const year = m.year ?? fallbackYear;
      return { period: m.period ?? `${year}-${String(m.month).padStart(2, "0")}`, year, month: m.month, orders: m.orders, units: m.units, revenue: m.revenue };
    }),
    top_products: products.top.slice(0, 5),
    products_sold: products.products_sold,
    top_customers: customers.top.slice(0, 5),
    customers_buying: customers.customers_buying,
  };
}

/**
 * The MCP task status of a report. The row is the source of truth; the
 * engine's own status only matters when the row could not record the ending
 * (an instance that errored or was terminated while the row says running).
 */
export function taskStatusOf(row: ReportRow, engine: EngineStatus): TaskStatus {
  const status = String(row.status) as ReportStatus;
  switch (status) {
    case "running":
    case "awaiting_confirmation":
      if (engine.status === "errored") return "failed";
      if (engine.status === "terminated") return "cancelled";
      // An answer was sent and the Workflow has not acted on it yet: working again.
      if (status === "awaiting_confirmation" && (row.confirm_answered_at ?? null) === null) return "input_required";
      return "working";
    // The report is BUILT: the task's job is done. Publishing is a separate,
    // admin-approved step (Step 13) that the task does not wait for.
    case "awaiting_approval":
    case "published":
      return "completed";
    case "refused":
    case "expired":
      // Built and then not published: still a finished report. Refused before
      // anything was built (requester removed at the start): nothing to show.
      return row.monthly_summary === null ? "cancelled" : "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

/** The full status object (get_report_status, and the result of a completed task). */
export function reportView(ctx: TenantContext, row: ReportRow, engine: EngineStatus): ReportStatusOut {
  const status = String(row.status) as ReportStatus;
  const period = periodOf(row);
  const label = monthsLabel(period);
  const confirmOrders = row.confirm_orders === null || row.confirm_orders === undefined ? null : Number(row.confirm_orders);
  return {
    run_id: String(row.workflow_instance_id),
    year: row.year === null || row.year === undefined ? null : Number(row.year),
    ...label,
    status,
    task_status: taskStatusOf(row, engine),
    finished: FINISHED_REPORT_STATUSES.has(status),
    stage: String(row.stage),
    workflow_status: engine.status,
    pages_read: Number(row.pages_read),
    orders_counted: Number(row.orders_counted),
    reason: row.refusal_reason === null || row.refusal_reason === undefined ? null : String(row.refusal_reason),
    // The engine's error NAME only; its message is never passed on.
    error: engine.status === "errored" ? `The background job stopped with an error (${engine.errorName ?? "unknown"}).` : null,
    requested_by_you: String(row.requested_by) === ctx.userId,
    approved_at: iso(row.approved_at),
    published_at: iso(row.published_at),
    created_at: iso(row.created_at) ?? "",
    confirmation: confirmOrders === null ? null : { orders_in_range: confirmOrders, months: label.months, answered: row.confirm_answered_at !== null && row.confirm_answered_at !== undefined },
    cancelled_at: iso(row.cancelled_at),
    summary: summaryFrom(row),
  };
}

const STATUS_HELP: Record<ReportStatus, string> = {
  running: "still being built; check again in a few seconds",
  awaiting_confirmation: "waiting for the person who started it to confirm a range longer than 12 months",
  awaiting_approval: "built and waiting for an admin of this company to approve it with approve_report",
  published: "approved and published",
  refused: "refused, not published",
  failed: "failed, not published",
  expired: "expired without approval, not published",
  cancelled: "cancelled, not built or published",
};

/** The text a model reads for a report (data from people shown as quoted JSON). */
export function reportText(view: ReportStatusOut): string {
  const range = view.year !== null ? `${view.year}` : `${view.from_month} to ${view.to_month} (${view.months} months)`;
  const lines = [`Sales report ${view.run_id} for ${range}: ${view.status} (${STATUS_HELP[view.status]}). Task status: ${view.task_status}. Stage: ${view.stage}. Workflow: ${view.workflow_status}.`];
  lines.push(`Progress: ${view.pages_read} page(s), ${view.orders_counted} order(s) read.`);
  if (view.confirmation) {
    lines.push(`Confirmation: ${view.confirmation.orders_in_range} orders over ${view.confirmation.months} months; ${view.confirmation.answered ? "answered" : "not answered yet"}.`);
  }
  if (view.reason) lines.push(view.reason);
  if (view.error) lines.push(view.error);
  const summary = view.summary;
  if (summary) {
    lines.push(`Totals: ${summary.totals.orders} orders, ${summary.totals.units} units, revenue ${summary.totals.revenue.toFixed(2)}.`);
    const months = summary.monthly.filter((m) => m.orders > 0).map((m) => `${m.period}: ${m.revenue.toFixed(2)} (${m.orders} orders)`);
    lines.push(`By month: ${months.length > 0 ? months.join("; ") : "no orders"}.`);
    lines.push(`Top products: ${summary.top_products.map((p) => `${JSON.stringify(p.name)} ${p.revenue.toFixed(2)}`).join("; ") || "none"}.`);
    lines.push(`Top customers: ${summary.top_customers.map((c) => `${JSON.stringify(c.name)} ${c.revenue.toFixed(2)}`).join("; ") || "none"}.`);
  }
  return lines.join("\n");
}

/** Progress in words from the row only (no invented percentages). */
export function progressMessage(row: ReportRow): string {
  const status = String(row.status) as ReportStatus;
  const pages = Number(row.pages_read);
  const orders = Number(row.orders_counted);
  if (status === "awaiting_confirmation") {
    return row.confirm_answered_at === null || row.confirm_answered_at === undefined
      ? `Waiting for your confirmation: ${Number(row.confirm_orders ?? 0)} orders over ${monthsBetween(String(row.period_start), String(row.period_end))} months.`
      : "Answer received; the report is resuming.";
  }
  if (status !== "running") return `Report is ${status}.`;
  switch (String(row.stage)) {
    case "queued":
      return "Queued: the report is starting.";
    case "reading_orders":
      return `Reading orders: ${pages} page(s) and ${orders} order(s) read so far.`;
    case "summaries_saved":
      return `All ${orders} orders read; saving the summaries.`;
    default:
      return `Working (stage ${String(row.stage)}).`;
  }
}

// ---------- cancel ----------

export type CancelOutcome =
  | { kind: "cancelled"; status: ReportStatus }
  | { kind: "not_open"; status: ReportStatus }
  | { kind: "error"; message: string };

/**
 * Cancels an open report the caller is allowed to cancel (checked by the
 * caller of this function). The row is marked cancelled FIRST, in one guarded
 * UPDATE, so every later Workflow write is a no-op even if terminating the
 * instance fails; then the instance is terminated.
 */
export async function cancelReport(
  ctx: TenantContext,
  db: TenantDb,
  runs: ReportRuns,
  runId: string,
  by: "requester" | "admin",
): Promise<CancelOutcome> {
  let status: ReportStatus | null;
  try {
    status = await db.write((q) => markCancelled(q, { orgId: ctx.orgId, instanceId: runId }, cancelledByReason(by), ctx.userId));
  } catch (error) {
    console.error("report cancel: database error", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
    return { kind: "error", message: "The report could not be cancelled because the database returned an error. Try again in a moment." };
  }
  if (status !== "cancelled") return { kind: "not_open", status: status ?? "failed" };
  try {
    await runs.terminate(runId);
  } catch (error) {
    // Already finished or not reachable: the row is cancelled, and every
    // Workflow write is guarded by status, so nothing more happens anyway.
    console.warn("report cancel: terminate failed (row already cancelled)", {
      requestId: ctx.requestId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  return { kind: "cancelled", status };
}
