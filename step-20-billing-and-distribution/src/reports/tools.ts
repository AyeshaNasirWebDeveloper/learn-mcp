// Step 13: the report tools, kept as the FALLBACK for clients without the MCP
// Tasks extension. Step 14 adds generate_sales_report (the task-based tool,
// which also works as a plain tool) and cancel_sales_report.
//
//   start_sales_report   (Step 13) one calendar year; returns a run_id at once.
//   generate_sales_report (Step 14) a range of whole months. A client that
//                        declares the Tasks extension gets a TASK handle
//                        (resultType "task", taskId = the run id) and follows it
//                        with tasks/get; any other client gets a plain result
//                        with the run_id to follow with get_report_status.
//   get_report_status    reads the report row (caller's company only), THEN
//                        asks the Workflow engine for the instance's status.
//   approve_report       admin only: sends the approval event the Workflow is
//                        waiting for (it re-checks the role before publishing).
//   cancel_sales_report  the requester or an admin cancels an open report:
//                        the row is marked cancelled, the instance terminated.
//
// All of them run on the same Workflow and the same row, through
// src/reports/service.ts. The company and user come only from the verified
// token (ctx). A run id of another company is "not found" everywhere, and the
// engine is never asked about it.
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { toSafeError, type TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import { WIDGETS, widgetMeta } from "../ui/widgets";
import { yearPeriod } from "./aggregate";
import {
  APPROVAL_TIMEOUT,
  CONFIRM_ABOVE_MONTHS,
  approveReportOutputSchema,
  cancelReportInputSchema,
  cancelReportOutputSchema,
  generateReportInputSchema,
  monthsBetween,
  periodFromMonths,
  reportRunInputSchema,
  reportStatusOutputSchema,
  startReportInputSchema,
  startReportOutputSchema,
} from "./schemas";
import {
  cancelReport,
  engineStatus,
  findReport,
  reportText,
  reportView,
  startReport,
  type ReportRuns,
} from "./service";
import { COUNT_ORDERS_SQL, type ReportStatus } from "./store";
import { clientDeclaresTasks, createTaskResult } from "./tasks";
import { requireToolScopes } from "../tool-scopes";
import { requireConfirmation } from "../confirmations";
import { auditToolCall, classifyToolError } from "../audit";

export type { ReportRuns } from "./service";
export { NOT_STARTED_REASON, workflowRuns } from "./service";

export type WriteLimitCheck = (ctx: TenantContext, tool: string) => Promise<CallToolResult | null>;

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

const notFound = (runId: string) =>
  toolError(`No sales report with run_id ${runId} was found in this company. Use the run_id that start_sales_report or generate_sales_report returned.`);

export function registerReportTools(
  server: McpServer,
  ctx: TenantContext,
  db: TenantDb,
  runs: ReportRuns,
  checkWriteLimit: WriteLimitCheck,
): void {
  const t = (r: CallToolResult) => (r.content?.find((c) => c.type === "text") as { text?: string } | undefined)?.text ?? "";
  const audited = async (tool: string, run: () => Promise<CallToolResult>): Promise<CallToolResult> => {
    const r = await run();
    auditToolCall(ctx, tool, r.isError ? classifyToolError(t(r)) : "ok");
    return r;
  };
  const alreadyOpen = (what: string, runId: string, status: string) =>
    toolError(`A sales report for ${what} is already in progress in this company (run_id ${runId}, status ${status}). Call get_report_status with that run_id instead of starting another.`);

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building YOUR company's year-end sales report for one calendar year, in the background. It returns a run_id at once; the report reads every order of that year, totals sales by month, product and customer, then waits for an admin of your company to approve it before it is published. Call get_report_status with the run_id to follow it. Only one report per year can be in progress at a time; if one is already running or waiting, you get its run_id instead. Any member of the company can start one. For a range of months, use generate_sales_report.",
      inputSchema: startReportInputSchema,
      outputSchema: startReportOutputSchema,
      annotations: { title: "Start a year-end sales report", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      scopeChallenge: requireToolScopes("start_sales_report"),
    },
    async ({ year }) => {
      const limited = await checkWriteLimit(ctx, "start_sales_report");
      if (limited) return limited;
      const outcome = await startReport(ctx, db, runs, yearPeriod(year), false, "start_sales_report");
      if (outcome.kind === "error") return toolError(outcome.message);
      if (outcome.kind === "already_open") return alreadyOpen(String(year), outcome.runId, outcome.status);
      return {
        content: [
          {
            type: "text",
            text: `Sales report for ${year} started. run_id ${outcome.runId}. It is being built in the background; call get_report_status with this run_id to follow it. When it is ready, an admin of this company approves it with approve_report.`,
          },
        ],
        structuredContent: { run_id: outcome.runId, year, status: "running" as const },
      };
    },
  );

  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description: `Build YOUR company's sales report for a range of whole months (from_month to to_month, inclusive, at most 36 months): sales by month, top products and top customers. It runs in the background. Clients that support MCP Tasks get a task to follow (progress, then the finished report); a range longer than ${CONFIRM_ABOVE_MONTHS} months first asks the user to confirm in a form. Other clients get a run_id at once: follow it with get_report_status, and cancel it with cancel_sales_report. For a range longer than ${CONFIRM_ABOVE_MONTHS} months those clients first get the number of orders; ask the user, and only after they confirm call again with confirm_large_range: true. After it is built, an admin approves it for publishing with approve_report.`,
      inputSchema: generateReportInputSchema,
      // No outputSchema: for a Tasks client the result is a task handle, not a tool result.
      annotations: { title: "Generate a sales report", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.taskStatus),
      scopeChallenge: requireToolScopes("generate_sales_report"),
    },
    async ({ from_month, to_month, confirm_large_range }, extra: ServerContext) => {
      const limited = await checkWriteLimit(ctx, "generate_sales_report");
      if (limited) return limited;
      const period = periodFromMonths(from_month, to_month);
      const months = monthsBetween(period.start, period.end);
      const asTask = clientDeclaresTasks(extra);
      const large = months > CONFIRM_ABOVE_MONTHS;

      // Plain-tool fallback for a long range: tell the size, start nothing,
      // and let the model ask the user (the two-call pattern).
      if (!asTask && large && confirm_large_range !== true) {
        let orders: number;
        try {
          const [[row]] = await db.read([{ text: COUNT_ORDERS_SQL, params: [ctx.orgId, period.start, period.end] }]);
          orders = Number(row?.orders ?? 0);
        } catch (error) {
          console.error("generate_sales_report: could not count orders", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
          return toolError("The size of the report could not be checked because the database returned an error. Nothing was started. Try again in a moment.");
        }
        return {
          content: [
            {
              type: "text",
              text: `Nothing was started yet. ${from_month} to ${to_month} is ${months} months (more than ${CONFIRM_ABOVE_MONTHS}) and holds ${orders} orders. Ask the user whether to build a report this large. Only if they confirm, call generate_sales_report again with the same months and confirm_large_range: true.`,
            },
          ],
          structuredContent: { run_id: null, from_month, to_month, months, status: "needs_confirmation" as const, orders_in_range: orders, task: false as const },
        };
      }

      const outcome = await startReport(ctx, db, runs, period, !asTask && large && confirm_large_range === true, "generate_sales_report");
      if (outcome.kind === "error") return toolError(outcome.message);
      if (outcome.kind === "already_open") return alreadyOpen(`${from_month} to ${to_month}`, outcome.runId, outcome.status);

      if (asTask) {
        // The MCP Tasks answer: a task handle, at once. Its id IS the Workflow
        // instance id, and the row already exists, so tasks/get resolves it.
        return createTaskResult({
          taskId: outcome.runId,
          status: "working",
          statusMessage: "Queued: the report is starting.",
          createdAt: outcome.createdAt,
          lastUpdatedAt: outcome.createdAt,
        });
      }
      return {
        content: [
          {
            type: "text",
            text: `Sales report for ${from_month} to ${to_month} (${months} months) started. run_id ${outcome.runId}. It is being built in the background; call get_report_status with this run_id to follow it, or cancel_sales_report to stop it.`,
          },
        ],
        structuredContent: { run_id: outcome.runId, from_month, to_month, months, status: "running" as const, orders_in_range: null, task: false as const },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Check one of YOUR company's sales reports by its run_id (from start_sales_report or generate_sales_report): status (running, awaiting_confirmation, awaiting_approval, published, refused, failed, expired or cancelled), the matching MCP task status, whether it is finished, the current stage, progress (pages and orders read), the reason when it was refused, expired, failed or cancelled, and the summary (totals, sales by month, top products and customers) once it is built. Call again every few seconds while it is running. Reports of other companies cannot be seen.",
      inputSchema: reportRunInputSchema,
      outputSchema: reportStatusOutputSchema,
      annotations: { title: "Get sales report status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.taskStatus),
      scopeChallenge: requireToolScopes("get_report_status"),
    },
    async ({ run_id }) => {
      let row: Record<string, unknown> | undefined;
      try {
        row = await findReport(ctx, db, run_id);
      } catch (error) {
        console.error("get_report_status failed", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
        return toolError("The report status could not be read because the database returned an error. Try again in a moment.");
      }
      // The same sentence whether the run does not exist or belongs to another
      // company (row-level security hides it). The engine is never asked.
      if (!row) return notFound(run_id);
      // Only now, for a run proven to be this company's, ask the engine.
      const view = reportView(ctx, row, await engineStatus(ctx, runs, run_id));
      return { content: [{ type: "text", text: reportText(view) }], structuredContent: view };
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
      scopeChallenge: requireToolScopes("approve_report"),
    },
    async ({ run_id }) => {
      const limited = await checkWriteLimit(ctx, "approve_report");
      if (limited) return limited;
      let row: Record<string, unknown> | undefined;
      try {
        row = await findReport(ctx, db, run_id);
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
        case "awaiting_confirmation":
          return toolError(`Report ${run_id} is waiting for the person who started it to confirm its size; it has not been built yet, so there is nothing to approve.`);
        case "published":
          return toolError(`Report ${run_id} is already published; there is nothing to approve.`);
        case "refused":
        case "failed":
        case "expired":
        case "cancelled":
          return toolError(`Report ${run_id} is ${status} and can no longer be approved. ${row.refusal_reason ? String(row.refusal_reason) : ""} Start a new report.`.trim());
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

  server.registerTool(
    "cancel_sales_report",
    {
      title: "Cancel a sales report",
      description:
        "Cancel one of YOUR company's sales reports (by run_id) that is still open: running, waiting for confirmation or waiting for approval. Only the person who started it or a company admin can cancel it. The background job is stopped and the report is never published. A published or already finished report cannot be cancelled. Only cancel when the user asks.",
      inputSchema: cancelReportInputSchema,
      outputSchema: cancelReportOutputSchema,
      annotations: { title: "Cancel a sales report", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("cancel_sales_report"),
    },
    async (args, mcpCtx) => {
      const { run_id } = args;
      const gate = await requireConfirmation(mcpCtx, ctx, {
        tool: "cancel_sales_report",
        summary: `This cancels sales report ${run_id}. Its background job stops and the report will never be published.`,
        phrase: run_id,
      }, args);
      if (gate.kind === "stopped") return gate.result;
      const limited = await checkWriteLimit(ctx, "cancel_sales_report");
      if (limited) return limited;
      let row: Record<string, unknown> | undefined;
      try {
        row = await findReport(ctx, db, run_id);
      } catch (error) {
        console.error("cancel_sales_report: could not read the report", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
        return toolError("The report could not be read because the database returned an error. Nothing was cancelled. Try again in a moment.");
      }
      if (!row) return notFound(run_id);
      const isRequester = String(row.requested_by) === ctx.userId;
      if (!isRequester && ctx.role !== "admin") {
        return toolError("Forbidden (403): only the person who started this report or a company admin can cancel it.");
      }
      const outcome = await cancelReport(ctx, db, runs, run_id, isRequester ? "requester" : "admin");
      if (outcome.kind === "error") return toolError(outcome.message);
      if (outcome.kind === "not_open") {
        return toolError(`Report ${run_id} is ${outcome.status} and can no longer be cancelled.`);
      }
      return {
        content: [{ type: "text", text: `Report ${run_id} was cancelled. Its background job was stopped; nothing more will be built or published.` }],
        structuredContent: { run_id, cancelled: true, status: "cancelled" as const },
      };
    },
  );
}
