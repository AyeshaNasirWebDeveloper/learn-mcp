// Step 13: every SQL statement of the sales report, in one file.
// Step 14: reports cover a period of whole months (period_start inclusive,
// period_end exclusive); two statuses were added (awaiting_confirmation and
// cancelled, migration 0013), and every statement that moves a report checks
// the status it leaves, so a cancelled report can never be moved again.
//
// All functions take a `Query` that runs inside ONE transaction opened by the
// tenant helper (db.ts forTenant), so app.tenant_id is already set and forced
// row-level security applies. They ALSO put the company in every WHERE clause
// ($1), the same two layers as every other tool.
//
// Every status change is a GUARDED update (WHERE status = <the status it
// leaves>). A Workflow step may run twice (a retry after the write committed
// but before the step's result was saved), and the second run then changes
// nothing: that is what makes each step idempotent.
//
// No Workers imports, so the Node-run Neon integration tests load this file
// directly (tests/reports/reports-db.integration.test.ts).
import type { Query } from "../db";
import { aggregatePage, nextCursor, PAGE_SIZE, type Cursor, type PagePartial, type PageRow, type Period, type ReportSummary } from "./aggregate";

import type { ReportStatus } from "./view-schemas";

export { REPORT_STATUSES, type ReportStatus } from "./view-schemas";
export const FINISHED_REPORT_STATUSES: ReadonlySet<ReportStatus> = new Set(["published", "refused", "failed", "expired", "cancelled"]);
/** Statuses in which a report is still "open" (one per company and period). */
export const OPEN_REPORT_STATUSES: ReadonlySet<ReportStatus> = new Set(["running", "awaiting_confirmation", "awaiting_approval"]);

/** What the Workflow is doing, shown by get_report_status. */
export type ReportStage =
  | "queued"
  | "waiting_for_confirmation"
  | "reading_orders"
  | "summaries_saved"
  | "waiting_for_approval"
  | "done";

// ---------- the tool side ----------

export const OPEN_REPORT_FOR_PERIOD_SQL = `
SELECT workflow_instance_id, status
FROM public.reports
WHERE org_id = $1 AND period_start = $2::date AND period_end = $3::date
  AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')
LIMIT 1`;

// The partial unique indexes reports_one_open_per_period (0013) and
// reports_one_open_per_year (0012) refuse a second open report for the same
// company and period (Postgres code 23505), even when two calls race past the
// check above. $5 (year) is NULL unless the period is exactly that calendar year.
export const INSERT_REPORT_SQL = `
INSERT INTO public.reports (org_id, report_id, workflow_instance_id, requested_by, year, period_start, period_end, status, stage)
VALUES ($1, $2::uuid, $3, $4, $5, $6::date, $7::date, 'running', 'queued')`;

/** Orders in the period: shown in the confirmation form, so the user knows the size. */
export const COUNT_ORDERS_SQL = `
SELECT count(*)::int AS orders
FROM public.orders
WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date`;

export const REPORT_BY_RUN_SQL = `
SELECT report_id::text AS report_id, workflow_instance_id, requested_by, year,
       to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end,
       status, stage, pages_read, orders_counted,
       monthly_summary, product_summary, customer_summary, totals,
       approved_by, approved_at, published_at, refusal_reason,
       confirm_orders, confirm_requested_at, confirm_answered_at, cancelled_by, cancelled_at,
       created_at, updated_at
FROM public.reports
WHERE org_id = $1 AND workflow_instance_id = $2`;

// ---------- the Workflow side ----------

// Upsert by the instance id: the tool normally inserted the row already, so
// this does nothing; a run started some other way (wrangler workflows trigger)
// gets its row here. Either way the next statement reads the row back.
export const INIT_REPORT_SQL = `
INSERT INTO public.reports (org_id, report_id, workflow_instance_id, requested_by, year, period_start, period_end, status, stage)
VALUES ($1, $2::uuid, $3, $4, $5, $6::date, $7::date, 'running', 'queued')
ON CONFLICT (workflow_instance_id) DO NOTHING`;

export const START_READING_SQL = `
UPDATE public.reports SET stage = 'reading_orders', updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'running' AND stage = 'queued'`;

// Keyset pagination over ORDERS (not lines), so all lines of one order are on
// the same page and an order is never split or counted twice. ($4, $5) is the
// last (order_date, order_id) of the previous page.
export const ORDERS_PAGE_SQL = `
WITH page AS (
  SELECT o.order_id, o.order_date, o.customer_id
  FROM public.orders AS o
  WHERE o.org_id = $1
    AND o.order_date >= $2::date AND o.order_date < $3::date
    AND (o.order_date, o.order_id) > ($4::date, $5::text)
  ORDER BY o.order_date, o.order_id
  LIMIT $6
)
SELECT p.order_id, p.order_date, p.customer_id, c.name AS customer_name,
       i.product_id, pr.name AS product_name, i.quantity, i.unit_price
FROM page AS p
JOIN public.customers AS c ON c.org_id = $1 AND c.customer_id = p.customer_id
LEFT JOIN public.order_items AS i ON i.org_id = $1 AND i.order_id = p.order_id
LEFT JOIN public.products AS pr ON pr.org_id = $1 AND pr.product_id = i.product_id
ORDER BY p.order_date, p.order_id, i.product_id`;

// Progress only. GREATEST makes a repeated page step harmless.
export const PAGE_PROGRESS_SQL = `
UPDATE public.reports
SET pages_read = GREATEST(pages_read, $3), orders_counted = GREATEST(orders_counted, $4), updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'running'`;

export const SAVE_SUMMARIES_SQL = `
UPDATE public.reports
SET monthly_summary = $3::jsonb, product_summary = $4::jsonb, customer_summary = $5::jsonb, totals = $6::jsonb,
    orders_counted = $7, stage = 'summaries_saved', updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'running'`;

export const MARK_AWAITING_SQL = `
UPDATE public.reports SET status = 'awaiting_approval', stage = 'waiting_for_approval', updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'running' AND monthly_summary IS NOT NULL`;

// Publishing happens at most once: only an awaiting report can be published.
export const PUBLISH_SQL = `
UPDATE public.reports
SET status = 'published', stage = 'done', approved_by = $3, approved_at = $4::timestamptz, published_at = now(), updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'awaiting_approval'`;

export const MARK_REFUSED_SQL = `
UPDATE public.reports
SET status = 'refused', stage = 'done', refusal_reason = $3, approved_by = coalesce(approved_by, $4), updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`;

// Step 14: a range longer than 12 months waits for the requester's answer.
// Only a report that has not read any page yet can start waiting.
export const MARK_AWAITING_CONFIRMATION_SQL = `
UPDATE public.reports
SET status = 'awaiting_confirmation', stage = 'waiting_for_confirmation', confirm_orders = $3,
    confirm_requested_at = coalesce(confirm_requested_at, now()), updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'running' AND pages_read = 0`;

// The answer arrived (tasks/update). Set ONCE: a second answer finds it set
// and is ignored, as the Tasks spec asks for responses that are no longer outstanding.
export const MARK_CONFIRMATION_ANSWERED_SQL = `
UPDATE public.reports SET confirm_answered_at = now(), updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'awaiting_confirmation' AND confirm_answered_at IS NULL
RETURNING workflow_instance_id`;

// tasks/update could not deliver the answer to the Workflow: the question is outstanding again.
export const CLEAR_CONFIRMATION_ANSWERED_SQL = `
UPDATE public.reports SET confirm_answered_at = NULL, updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'awaiting_confirmation'`;

// The requester confirmed: back to running, reading from the first page.
export const RESUME_AFTER_CONFIRMATION_SQL = `
UPDATE public.reports SET status = 'running', stage = 'reading_orders', updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'awaiting_confirmation'`;

// Cancelled by the requester or an admin (tasks/cancel, cancel_sales_report),
// or by the Workflow itself (declined, requester removed, no answer in time).
// Only an open report can be cancelled; a published one never.
export const MARK_CANCELLED_SQL = `
UPDATE public.reports
SET status = 'cancelled', stage = 'done', refusal_reason = $3, cancelled_by = $4, cancelled_at = now(), updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`;

export const MARK_EXPIRED_SQL = `
UPDATE public.reports SET status = 'expired', stage = 'done', refusal_reason = $3, updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status = 'awaiting_approval'`;

export const MARK_FAILED_SQL = `
UPDATE public.reports SET status = 'failed', stage = 'done', refusal_reason = $3, updated_at = now()
WHERE org_id = $1 AND workflow_instance_id = $2 AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`;

export const CURRENT_STATUS_SQL = `
SELECT status, requested_by, year, report_id::text AS report_id,
       to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end
FROM public.reports
WHERE org_id = $1 AND workflow_instance_id = $2`;

// ---------- functions ----------

export type RunRef = { orgId: string; instanceId: string };

/** The run's current status, or null when there is no such run in this company. */
export async function currentStatus(query: Query, run: RunRef): Promise<ReportStatus | null> {
  const [row] = await query(CURRENT_STATUS_SQL, [run.orgId, run.instanceId]);
  return row ? (String(row.status) as ReportStatus) : null;
}

export type InitOutcome =
  | { kind: "ok"; status: ReportStatus }
  /** The row exists but was started by someone else or for another period: forged params. */
  | { kind: "mismatch" };

/** Step "init-report": make sure the row exists and belongs to these params. */
export async function initReport(
  query: Query,
  input: RunRef & { reportId: string; requestedBy: string; year: number | null; period: Period },
): Promise<InitOutcome> {
  await query(INIT_REPORT_SQL, [input.orgId, input.reportId, input.instanceId, input.requestedBy, input.year, input.period.start, input.period.end]);
  const [row] = await query(CURRENT_STATUS_SQL, [input.orgId, input.instanceId]);
  // Not found = the instance id belongs to another company's row (row-level
  // security hides it): ON CONFLICT did nothing and we cannot see it.
  if (!row) return { kind: "mismatch" };
  const rowYear = row.year === null || row.year === undefined ? null : Number(row.year);
  if (
    String(row.requested_by) !== input.requestedBy ||
    rowYear !== input.year ||
    String(row.period_start) !== input.period.start ||
    String(row.period_end) !== input.period.end ||
    String(row.report_id) !== input.reportId
  ) {
    return { kind: "mismatch" };
  }
  await query(START_READING_SQL, [input.orgId, input.instanceId]);
  return { kind: "ok", status: String(row.status) as ReportStatus };
}

/**
 * Step 14: the report's status after a page. A report cancelled while pages
 * were being read stops at the next page (the read itself never writes).
 */
export type PageResult = { partial: PagePartial; orders: number; next: Cursor | null; status: ReportStatus | null };

/** Step "read-orders-page-N": one page of the period's orders, reduced to a partial. */
export async function readOrdersPage(
  query: Query,
  input: RunRef & { period: Period; cursor: Cursor; page: number; ordersBefore: number; pageSize?: number },
): Promise<PageResult> {
  const pageSize = input.pageSize ?? PAGE_SIZE;
  const rows = (await query(ORDERS_PAGE_SQL, [
    input.orgId,
    input.period.start,
    input.period.end,
    input.cursor.date,
    input.cursor.orderId,
    pageSize,
  ])) as PageRow[];
  const partial = aggregatePage(rows);
  await query(PAGE_PROGRESS_SQL, [input.orgId, input.instanceId, input.page, input.ordersBefore + partial.orders]);
  return { partial, orders: partial.orders, next: nextCursor(rows, partial.orders, pageSize), status: await currentStatus(query, input) };
}

/** Step "save-report": the summaries, written once (a repeat writes the same values). */
export async function saveSummaries(query: Query, run: RunRef, summary: ReportSummary): Promise<ReportStatus | null> {
  await query(SAVE_SUMMARIES_SQL, [
    run.orgId,
    run.instanceId,
    JSON.stringify(summary.monthly),
    JSON.stringify(summary.products),
    JSON.stringify(summary.customers),
    JSON.stringify(summary.totals),
    summary.totals.orders,
  ]);
  return currentStatus(query, run);
}

/** A guarded status change; returns the status AFTER it (unchanged when the guard did not match). */
export async function transition(query: Query, sql: string, run: RunRef, extra: unknown[] = []): Promise<ReportStatus | null> {
  await query(sql, [run.orgId, run.instanceId, ...extra]);
  return currentStatus(query, run);
}

export const markAwaitingApproval = (q: Query, run: RunRef) => transition(q, MARK_AWAITING_SQL, run);
export const publishReport = (q: Query, run: RunRef, approverId: string, approvedAt: string) =>
  transition(q, PUBLISH_SQL, run, [approverId, approvedAt]);
export const markRefused = (q: Query, run: RunRef, reason: string, approverId: string | null = null) =>
  transition(q, MARK_REFUSED_SQL, run, [reason.slice(0, 300), approverId]);
export const markExpired = (q: Query, run: RunRef, reason: string) => transition(q, MARK_EXPIRED_SQL, run, [reason.slice(0, 300)]);
export const markFailed = (q: Query, run: RunRef, reason: string) => transition(q, MARK_FAILED_SQL, run, [reason.slice(0, 300)]);

// ---------- Step 14: confirmation and cancellation ----------

/** Orders in the period (for the confirmation form). */
export async function countOrders(query: Query, orgId: string, period: Period): Promise<number> {
  const [row] = await query(COUNT_ORDERS_SQL, [orgId, period.start, period.end]);
  return Number(row?.orders ?? 0);
}

export const markAwaitingConfirmation = (q: Query, run: RunRef, orders: number) =>
  transition(q, MARK_AWAITING_CONFIRMATION_SQL, run, [orders]);
export const resumeAfterConfirmation = (q: Query, run: RunRef) => transition(q, RESUME_AFTER_CONFIRMATION_SQL, run);
/** Returns the status after the attempt (unchanged when the report was no longer open). */
export const markCancelled = (q: Query, run: RunRef, reason: string, cancelledBy: string | null) =>
  transition(q, MARK_CANCELLED_SQL, run, [reason.slice(0, 300), cancelledBy]);

/** True when THIS call recorded the answer; false when one was already recorded or the report is not waiting. */
export async function markConfirmationAnswered(query: Query, run: RunRef): Promise<boolean> {
  const rows = await query(MARK_CONFIRMATION_ANSWERED_SQL, [run.orgId, run.instanceId]);
  return rows.length === 1;
}
