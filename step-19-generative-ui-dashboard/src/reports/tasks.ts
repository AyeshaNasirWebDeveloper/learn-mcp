// Step 14: the MCP Tasks extension (io.modelcontextprotocol/tasks, protocol
// revision 2026-07-28) for the sales report.
//
// The spec in one paragraph: a server that declares the extension MAY answer a
// tools/call with a task handle (resultType "task") instead of the tool's
// result, but only when THAT request's clientCapabilities declare the
// extension too. The client then polls tasks/get with the taskId until the
// task is completed, failed or cancelled. A task that needs the user moves to
// input_required and tasks/get carries the questions (inputRequests, here one
// elicitation form); the client answers with tasks/update (inputResponses).
// tasks/cancel asks the server to stop. There is no tasks/list and no
// tasks/result in this revision: the result arrives inline in tasks/get, and
// leaving out a list keeps one caller from discovering another's task ids.
//
// How it maps onto Cloudflare:
//   taskId       = the Workflow instance id = reports.workflow_instance_id
//                  (rpt-<uuid v4>: 122 random bits, not guessable)
//   ownership    = the reports row: org_id (row-level security) and requested_by.
//                  Every tasks/* call reads the row in the CALLER'S company and
//                  requires the caller to be the user who created the task.
//                  Unknown, other-company and other-user ids all get the SAME
//                  error (-32602 "Task not found"): nothing leaks.
//   status       = from the row (src/reports/service.ts taskStatusOf), with the
//                  engine's status only for an instance that errored or was
//                  terminated before the row could record it.
//   progress     = statusMessage, from the pages and orders the Workflow
//                  actually read (no invented percentages; the spec has no
//                  progress notifications for tasks).
//   input        = the Workflow waits with step.waitForEvent; tasks/update sends
//                  the event. The Workflow re-checks the responder in D1.
//   cancel       = mark the row cancelled, then terminate the instance.
//
// SDK: @modelcontextprotocol/server 2.4.0 has no server-side Tasks runtime,
// but it lets a server register tasks/get and tasks/cancel (names SEP-2663
// re-uses for this extension) and tasks/update with explicit Zod schemas, which
// is what attach() does. The wire shapes are checked in the tests against the
// official schemas of @modelcontextprotocol/ext-tasks (core/v2).
import {
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { toSafeError, type TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import { CONFIRM_ABOVE_MONTHS, monthsBetween } from "./schemas";
import {
  cancelReport,
  engineStatus,
  findReport,
  periodOf,
  progressMessage,
  reportText,
  reportView,
  taskStatusOf,
  type ReportRow,
  type ReportRuns,
} from "./service";
import { auditToolCall } from "../audit";
import type { WriteLimitCheck } from "../order-tools";
import { CLEAR_CONFIRMATION_ANSWERED_SQL, markConfirmationAnswered } from "./store";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
/** The one question a report task can ask. Unique for the task's lifetime, as the spec requires. */
export const CONFIRM_INPUT_KEY = "confirm_large_range";
/** How often the client should poll (the spec's pollIntervalMs; clients SHOULD honour it). */
export const POLL_INTERVAL_MS = 3000;

export type TaskWire = {
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
};

/**
 * Did THIS request declare the Tasks extension? Since 2026-07-28 every request
 * carries its own clientCapabilities in _meta (there is no initialize), and
 * the SDK lifts them into ctx.mcpReq.envelope.
 */
export function clientDeclaresTasks(extra: Pick<ServerContext, "mcpReq">): boolean {
  const envelope = extra.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_KEY] as { extensions?: Record<string, unknown> } | undefined;
  const declared = caps?.extensions?.[TASKS_EXTENSION_ID];
  return declared !== undefined && declared !== null && typeof declared === "object";
}

/**
 * The CreateTaskResult a task-augmented tools/call returns: the Task fields
 * flat on the result, with resultType "task". ttlMs null = no expiry: the
 * reports row is the permanent record (the engine itself keeps finished
 * instances only 3 days on Free, which is why the row, not the engine, is
 * the source of truth).
 */
export function createTaskResult(task: TaskWire): CallToolResult {
  // The SDK passes a handler-provided resultType through on tools/call (its
  // EXTENDED_RESULT_TYPE_METHODS); CallToolResult's TypeScript type does not
  // know the task shape, hence the cast.
  return { resultType: "task", ...task, ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS } as unknown as CallToolResult;
}

const iso = (value: unknown): string => new Date(String(value)).toISOString();

/** The elicitation form for a range longer than 12 months (an inputRequest of tasks/get). */
export function confirmationRequest(row: ReportRow) {
  const months = monthsBetween(String(row.period_start), String(row.period_end));
  const orders = Number(row.confirm_orders ?? 0);
  const view = periodOf(row);
  return {
    method: "elicitation/create" as const,
    params: {
      mode: "form" as const,
      message: `This sales report covers ${months} months (${view.start.slice(0, 7)} up to ${view.end.slice(0, 7)}, end not included), more than ${CONFIRM_ABOVE_MONTHS}, and will read ${orders} orders. Build it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: `Build the ${months}-month report`,
            description: `Yes builds the report from ${orders} orders. No cancels it.`,
            default: false,
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/** The tasks/get answer (DetailedTask + resultType "complete", added by the SDK). */
export function detailedTask(ctx: TenantContext, row: ReportRow, engine: { status: string; errorName: string | null }): Record<string, unknown> {
  const status = taskStatusOf(row, engine);
  const base = {
    taskId: String(row.workflow_instance_id),
    status,
    createdAt: iso(row.created_at),
    lastUpdatedAt: iso(row.updated_at),
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  switch (status) {
    case "working":
      return { ...base, statusMessage: progressMessage(row) };
    case "input_required":
      return { ...base, statusMessage: progressMessage(row), inputRequests: { [CONFIRM_INPUT_KEY]: confirmationRequest(row) } };
    case "completed": {
      // The tool's result, as generate_sales_report would have returned it.
      const view = reportView(ctx, row, engine);
      const result: CallToolResult = { content: [{ type: "text", text: reportText(view) }], structuredContent: view };
      return { ...base, statusMessage: `Report built (${String(row.status)}).`, result };
    }
    case "failed": {
      // failed is for errors of the job itself; the error object is a JSON-RPC
      // error. Only our fixed sentence is shown, never the engine's message.
      const message = row.refusal_reason ? String(row.refusal_reason) : "The background job stopped with an error.";
      return { ...base, statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
    }
    case "cancelled":
      return { ...base, statusMessage: row.refusal_reason ? String(row.refusal_reason) : "Cancelled." };
  }
}

// ---------- the tasks/* handlers ----------

const taskId = z.string().min(1).max(100);
const TaskIdParams = z.object({ taskId });
// tasks/update carries inputResponses, but the 2026-07-28 spec reserves that
// name on every client request (multi-round-trip requests), so the SDK lifts it
// out of params into ctx.mcpReq.inputResponses before the handler runs.
const UpdateParams = z.object({ taskId });
/** An elicitation answer (ElicitResult): the user's choice and the form values. */
const ElicitAnswer = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
});

/** The same error for an unknown task, another company's and another user's. */
const taskNotFound = (method: string) =>
  new ProtocolError(ProtocolErrorCode.InvalidParams, method === "tasks/get" ? "Failed to retrieve task: Task not found" : "Task not found");

function requireTasksCapability(extra: ServerContext): void {
  if (!clientDeclaresTasks(extra)) {
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
  }
}

/**
 * The caller's OWN task: in their company (row-level security + org_id) AND
 * created by them. Anything else is "not found". A database error is an
 * internal error with a fixed sentence.
 */
async function ownTask(ctx: TenantContext, db: TenantDb, id: string, method: string): Promise<ReportRow> {
  let row: ReportRow | undefined;
  try {
    row = await findReport(ctx, db, id);
  } catch (error) {
    console.error(`${method}: database error`, { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be read because the database returned an error. Try again in a moment.");
  }
  if (!row || String(row.requested_by) !== ctx.userId) throw taskNotFound(method);
  return row;
}

/** Registers tasks/get, tasks/update and tasks/cancel on this request's server. */
export function attachReportTasks(server: McpServer, ctx: TenantContext, db: TenantDb, runs: ReportRuns, checkWriteLimit?: WriteLimitCheck): void {
  const low = server.server;

  low.setRequestHandler("tasks/get", { params: TaskIdParams }, async ({ taskId: id }, extra) => {
    requireTasksCapability(extra);
    const row = await ownTask(ctx, db, id, "tasks/get");
    // Only for the caller's own task is the engine asked anything.
    const result = detailedTask(ctx, row, await engineStatus(ctx, runs, id));
    auditToolCall(ctx, "tasks/get", "ok");
    return result;
  });

  low.setRequestHandler("tasks/update", { params: UpdateParams }, async ({ taskId: id }, extra) => {
    requireTasksCapability(extra);
    const inputResponses = extra.mcpReq.inputResponses as Record<string, unknown> | undefined;
    if (inputResponses === undefined) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid params: tasks/update needs inputResponses.");
    }
    const limited = checkWriteLimit ? await checkWriteLimit(ctx, "tasks/update") : null;
    if (limited) {
      const msg = limited.content?.find((c) => c.type === "text");
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, msg && "text" in msg ? msg.text : "Rate limit reached.");
    }
    const row = await ownTask(ctx, db, id, "tasks/update");
    // The spec: responses for keys that are not outstanding are ignored.
    const raw = inputResponses[CONFIRM_INPUT_KEY];
    if (raw === undefined || String(row.status) !== "awaiting_confirmation" || (row.confirm_answered_at ?? null) !== null) return {};
    const answer = ElicitAnswer.safeParse(raw);
    if (!answer.success) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid params: inputResponses.${CONFIRM_INPUT_KEY} must be an elicitation result (action accept, decline or cancel).`);
    }
    const decision = answer.data.action === "accept" && answer.data.content?.confirm === true ? "confirm" : "decline";
    const run = { orgId: ctx.orgId, instanceId: id };
    // Claim the answer first (one UPDATE; a second, concurrent answer loses and
    // is ignored), then deliver it to the waiting Workflow.
    let claimed: boolean;
    try {
      claimed = await db.write((q) => markConfirmationAnswered(q, run));
    } catch (error) {
      console.error("tasks/update: database error", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be recorded because the database returned an error. Try again in a moment.");
    }
    if (!claimed) return {};
    try {
      // Built from the VERIFIED caller; the client only chose accept or decline.
      // The Workflow re-checks in D1 that this user is the requester and still a member.
      await runs.sendConfirmation(id, { responderId: ctx.userId, requestId: ctx.requestId, decision, answeredAt: new Date().toISOString() });
    } catch (error) {
      console.error("tasks/update: could not deliver the answer", { requestId: ctx.requestId, errorName: error instanceof Error ? error.name : typeof error });
      // Un-claim, so the question is outstanding again and can be answered.
      await db.write((q) => q(CLEAR_CONFIRMATION_ANSWERED_SQL, [ctx.orgId, id])).catch(() => {});
      auditToolCall(ctx, "tasks/update", "error");
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be delivered to the background job. Try again in a moment.");
    }
    auditToolCall(ctx, "tasks/update", "ok");
    return {};
  });

  low.setRequestHandler("tasks/cancel", { params: TaskIdParams }, async ({ taskId: id }, extra) => {
    requireTasksCapability(extra);
    const limited = checkWriteLimit ? await checkWriteLimit(ctx, "tasks/cancel") : null;
    if (limited) {
      const msg = limited.content?.find((c) => c.type === "text");
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, msg && "text" in msg ? msg.text : "Rate limit reached.");
    }
    const row = await ownTask(ctx, db, id, "tasks/cancel");
    const current = taskStatusOf(row, { status: "unknown", errorName: null });
    if (current === "cancelled") return {}; // already cancelled: nothing to do
    if (current === "completed" || current === "failed") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Task is already ${current} and cannot be cancelled.`);
    }
    const outcome = await cancelReport(ctx, db, runs, id, "requester");
    if (outcome.kind === "error") { auditToolCall(ctx, "tasks/cancel", "error"); throw new ProtocolError(ProtocolErrorCode.InternalError, outcome.message); }
    if (outcome.kind === "not_open") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Task is already finished (${outcome.status}) and cannot be cancelled.`);
    }
    auditToolCall(ctx, "tasks/cancel", "ok");
    return {};
  });
}
