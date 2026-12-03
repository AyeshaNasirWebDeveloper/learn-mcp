// Step 13: the three report tools.
//
//   start_sales_report  records the report in Neon, starts a Workflow instance
//                       and answers AT ONCE with its run_id. It never waits.
//   get_report_status   reads the report row (caller's company only), THEN asks
//                       the Workflow engine for the instance's status.
//   approve_report      admin only: sends the approval event the Workflow is
//                       waiting for. The Workflow re-checks the approver's role
//                       in the database before it publishes.
//
// The company and user come only from the verified token (ctx). The run id is
// looked up in the reports table, under row-level security, BEFORE the engine
// is asked anything, so a run id of another company is "not found" here and
// can never be inspected or approved through these tools.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { toSafeError, type TenantDb } from "../db";
import { tenantEnvelope, type TenantContext } from "../tenant";
import {
  APPROVAL_EVENT_TYPE,
  APPROVAL_TIMEOUT,
  approveReportOutputSchema,
  reportRunInputSchema,
  reportStatusOutputSchema,
  runIdFor,
  startReportInputSchema,
  startReportOutputSchema,
  type ApprovalPayload,
  type ReportSummaryOut,
  type SalesReportParams,
} from "./schemas";
import {
  FINISHED_REPORT_STATUSES,
  INSERT_REPORT_SQL,
  MARK_FAILED_SQL,
  OPEN_REPORT_FOR_YEAR_SQL,
  REPORT_BY_RUN_SQL,
  type ReportStatus,
} from "./store";

/** The Workflow binding as the tools use it (env.SALES_REPORT_WORKFLOW in production; a fake in tests). */
export type ReportRuns = {
  create(id: string, params: SalesReportParams): Promise<void>;
  /** The engine's status of one instance, with an error NAME only (messages can carry details). */
  status(id: string): Promise<{ status: string; errorName: string | null }>;
  sendApproval(id: string, payload: ApprovalPayload): Promise<void>;
};

export type WriteLimitCheck = (ctx: TenantContext, tool: string) => Promise<CallToolResult | null>;

export const NOT_STARTED_REASON = "Failed: the report could not be started. Nothing was built; start a new report.";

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
  };
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

const iso = (value: unknown): string | null => (value === null || value === undefined ? null : new Date(String(value)).toISOString());
const json = <T>(value: unknown): T | null => (value === null || value === undefined ? null : ((typeof value === "string" ? JSON.parse(value) : value) as T));
const notFound = (runId: string) =>
  toolError(`No sales report with run_id ${runId} was found in this company. Use the run_id that start_sales_report returned.`);

type Monthly = ReportSummaryOut["monthly"];
type Products = { top: ReportSummaryOut["top_products"]; products_sold: number };
type Customers = { top: ReportSummaryOut["top_customers"]; customers_buying: number };

/** The saved summaries, trimmed to what a model needs (top 5 each). */
function summaryFrom(row: Record<string, unknown>): ReportSummaryOut | null {
  const totals = json<ReportSummaryOut["totals"]>(row.totals);
  const monthly = json<Monthly>(row.monthly_summary);
  const products = json<Products>(row.product_summary);
  const customers = json<Customers>(row.customer_summary);
  if (!totals || !monthly || !products || !customers) return null;
  return {
    totals,
    monthly,
    top_products: products.top.slice(0, 5),
    products_sold: products.products_sold,
    top_customers: customers.top.slice(0, 5),
    customers_buying: customers.customers_buying,
  };
}

const STATUS_HELP: Record<ReportStatus, string> = {
  running: "still being built; check again in a few seconds",
  awaiting_approval: "built and waiting for an admin of this company to approve it with approve_report",
  published: "approved and published",
  refused: "refused, not published",
  failed: "failed, not published",
  expired: "expired without approval, not published",
};

export function registerReportTools(
  server: McpServer,
  ctx: TenantContext,
  db: TenantDb,
  runs: ReportRuns,
  checkWriteLimit: WriteLimitCheck,
): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building YOUR company's year-end sales report for one calendar year, in the background. It returns a run_id at once; the report reads every order of that year, totals sales by month, product and customer, then waits for an admin of your company to approve it before it is published. Call get_report_status with the run_id to follow it. Only one report per year can be in progress at a time; if one is already running or waiting, you get its run_id instead. Any member of the company can start one.",
      inputSchema: startReportInputSchema,
      outputSchema: startReportOutputSchema,
      annotations: { title: "Start a year-end sales report", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const limited = await checkWriteLimit(ctx, "start_sales_report");
      if (limited) return limited;
      const alreadyOpen = (runId: string, status: string) =>
        toolError(`A ${year} sales report is already in progress in this company (run_id ${runId}, status ${status}). Call get_report_status with that run_id instead of starting another.`);
      try {
        const [[open]] = await db.read([{ text: OPEN_REPORT_FOR_YEAR_SQL, params: [ctx.orgId, year] }]);
        if (open) return alreadyOpen(String(open.workflow_instance_id), String(open.status));
      } catch (error) {
        console.error("start_sales_report: could not check open reports", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
        return toolError("The report could not be started because the database returned an error. Nothing was started. Try again in a moment.");
      }

      const reportId = crypto.randomUUID();
      const runId = runIdFor(reportId);
      // The row exists BEFORE the instance, so the Workflow (and get_report_status)
      // always finds it, and the one-open-report-per-year index guards races.
      try {
        await db.write((q) => q(INSERT_REPORT_SQL, [ctx.orgId, reportId, runId, ctx.userId, year]));
      } catch (error) {
        const code = toSafeError(error).code;
        if (code === "23505") {
          const [[open]] = await db.read([{ text: OPEN_REPORT_FOR_YEAR_SQL, params: [ctx.orgId, year] }]).catch(() => [[undefined]]);
          if (open) return alreadyOpen(String(open.workflow_instance_id), String(open.status));
        }
        console.error("start_sales_report: could not record the report", { requestId: ctx.requestId, code: code ?? "none" });
        return toolError("The report could not be started because the database returned an error. Nothing was started. Try again in a moment.");
      }

      try {
        // Params carry ONLY ids: the step 7 tenant envelope, the report id and the year.
        await runs.create(runId, { v: 1, envelope: tenantEnvelope(ctx), reportId, year });
      } catch (error) {
        console.error("start_sales_report: could not create the Workflow instance", {
          requestId: ctx.requestId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
        // Close the row so the year is free again and the status is honest.
        await db.write((q) => q(MARK_FAILED_SQL, [ctx.orgId, runId, NOT_STARTED_REASON])).catch(() => {});
        return toolError("The report could not be started because the background job service returned an error. Nothing was built. Try again in a moment.");
      }
      return {
        content: [
          {
            type: "text",
            text: `Sales report for ${year} started. run_id ${runId}. It is being built in the background; call get_report_status with this run_id to follow it. When it is ready, an admin of this company approves it with approve_report.`,
          },
        ],
        structuredContent: { run_id: runId, year, status: "running" as const },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Check one of YOUR company's sales reports by its run_id (from start_sales_report): status (running, awaiting_approval, published, refused, failed or expired), whether it is finished, the current stage, progress (pages and orders read), the reason when it was refused, expired or failed, and the summary (totals, sales by month, top products and customers) once it is built. Call again every few seconds while it is running. Reports of other companies cannot be seen.",
      inputSchema: reportRunInputSchema,
      outputSchema: reportStatusOutputSchema,
      annotations: { title: "Get sales report status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      let row: Record<string, unknown> | undefined;
      try {
        [[row]] = await db.read([{ text: REPORT_BY_RUN_SQL, params: [ctx.orgId, run_id] }]);
      } catch (error) {
        console.error("get_report_status failed", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
        return toolError("The report status could not be read because the database returned an error. Try again in a moment.");
      }
      // The same sentence whether the run does not exist or belongs to another
      // company (row-level security hides it). The engine is never asked.
      if (!row) return notFound(run_id);

      // Only now, for a run proven to be this company's, ask the engine.
      let workflowStatus = "unknown";
      let engineError: string | null = null;
      try {
        const s = await runs.status(run_id);
        workflowStatus = s.status;
        engineError = s.errorName;
      } catch (error) {
        console.warn("get_report_status: engine status unavailable", { requestId: ctx.requestId, errorName: error instanceof Error ? error.name : typeof error });
      }

      const status = String(row.status) as ReportStatus;
      const summary = summaryFrom(row);
      const result = {
        run_id,
        year: Number(row.year),
        status,
        finished: FINISHED_REPORT_STATUSES.has(status),
        stage: String(row.stage),
        workflow_status: workflowStatus,
        pages_read: Number(row.pages_read),
        orders_counted: Number(row.orders_counted),
        reason: row.refusal_reason === null || row.refusal_reason === undefined ? null : String(row.refusal_reason),
        // The engine's error NAME only; its message is never passed on.
        error: workflowStatus === "errored" ? `The background job stopped with an error (${engineError ?? "unknown"}).` : null,
        requested_by_you: String(row.requested_by) === ctx.userId,
        approved_at: iso(row.approved_at),
        published_at: iso(row.published_at),
        created_at: iso(row.created_at) ?? "",
        summary,
      };
      const lines = [`Sales report ${run_id} for ${result.year}: ${status} (${STATUS_HELP[status]}). Stage: ${result.stage}. Workflow: ${workflowStatus}.`];
      lines.push(`Progress: ${result.pages_read} page(s), ${result.orders_counted} order(s) read.`);
      if (result.reason) lines.push(result.reason);
      if (result.error) lines.push(result.error);
      if (summary) {
        lines.push(`Totals: ${summary.totals.orders} orders, ${summary.totals.units} units, revenue ${summary.totals.revenue.toFixed(2)}.`);
        const months = summary.monthly.filter((m) => m.orders > 0).map((m) => `${m.month}: ${m.revenue.toFixed(2)} (${m.orders} orders)`);
        lines.push(`By month: ${months.length > 0 ? months.join("; ") : "no orders"}.`);
        // Product and customer names were typed by people: shown as quoted data.
        lines.push(`Top products: ${summary.top_products.map((p) => `${JSON.stringify(p.name)} ${p.revenue.toFixed(2)}`).join("; ") || "none"}.`);
        lines.push(`Top customers: ${summary.top_customers.map((c) => `${JSON.stringify(c.name)} ${c.revenue.toFixed(2)}`).join("; ") || "none"}.`);
      }
      return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: result };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report for publishing",
      description: `Admin only. Approve one of YOUR company's sales reports (by run_id) that is awaiting_approval, so it is published. Before publishing, the server checks again that you are still an admin of this company and that the person who started the report is still a member; if not, the report is refused, not published. Check the summary with get_report_status first, and only approve when the user has asked you to. Reports waiting longer than ${APPROVAL_TIMEOUT} expire. Members who are not admins get a permission error.`,
      inputSchema: reportRunInputSchema,
      outputSchema: approveReportOutputSchema,
      annotations: { title: "Approve a sales report for publishing", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      const limited = await checkWriteLimit(ctx, "approve_report");
      if (limited) return limited;
      let row: Record<string, unknown> | undefined;
      try {
        [[row]] = await db.read([{ text: REPORT_BY_RUN_SQL, params: [ctx.orgId, run_id] }]);
      } catch (error) {
        console.error("approve_report: could not read the report", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
        return toolError("The report could not be read because the database returned an error. Nothing was approved. Try again in a moment.");
      }
      // Another company's run is "not found" for everyone, admins included.
      if (!row) return notFound(run_id);
      // The role was read from D1 for THIS request; the Workflow reads it again before publishing.
      if (ctx.role !== "admin") {
        return toolError("Forbidden (403): approve_report is only for company admins, and your role is member. Ask an admin of your company to approve this report.");
      }
      const status = String(row.status) as ReportStatus;
      switch (status) {
        case "running":
          return toolError(`Report ${run_id} is still being built (stage ${String(row.stage)}). Wait until get_report_status shows awaiting_approval, then approve it.`);
        case "published":
          return toolError(`Report ${run_id} is already published; there is nothing to approve.`);
        case "refused":
        case "failed":
        case "expired":
          return toolError(`Report ${run_id} is ${status} and can no longer be approved. ${row.refusal_reason ? String(row.refusal_reason) : ""} Start a new report with start_sales_report.`.trim());
        case "awaiting_approval":
          break;
      }
      try {
        await runs.sendApproval(run_id, { approverId: ctx.userId, requestId: ctx.requestId, approvedAt: new Date().toISOString() });
      } catch (error) {
        console.error("approve_report: could not send the approval event", { requestId: ctx.requestId, errorName: error instanceof Error ? error.name : typeof error });
        return toolError(`The approval for ${run_id} could not be delivered to the background job. Check get_report_status; if it still shows awaiting_approval, try again in a moment.`);
      }
      return {
        content: [
          {
            type: "text",
            text: `Approval sent for report ${run_id}. The server is checking that you are still an admin and the requester is still a member, then publishing. Call get_report_status with this run_id in a few seconds to confirm it is published.`,
          },
        ],
        structuredContent: { run_id, approval_sent: true, status: "awaiting_approval" as const },
      };
    },
  );
}
