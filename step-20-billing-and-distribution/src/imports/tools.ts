// Step 12: the two import tools.
//
//   bulk_import_orders  the PRODUCER: checks the CSV, records the import in
//                       Neon, puts batches of 50 rows on the queue and answers
//                       at once with the import id. It never waits for inserts.
//   get_import_status   reads the import's progress and failed rows from Neon,
//                       for the caller's OWN imports in the caller's company.
//
// The company and user come only from the verified token (ctx); every message
// carries them as the tenant envelope. No argument names a company or user.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { toSafeError, type TenantDb } from "../db";
import { tenantEnvelope, type TenantContext } from "../tenant";
import { parseImportCsv } from "./csv";
import { IMPORT_ROLE } from "./consumer";
import { MESSAGES_PER_SEND, buildImportMessages, chunk, type ImportMessage } from "./messages";
import {
  MAX_FAILURES_SHOWN,
  bulkImportInputSchema,
  bulkImportOutputSchema,
  importStatusInputSchema,
  importStatusOutputSchema,
} from "./schemas";
import { FAILURES_SQL, FINISHED_STATUSES, STATUS_SQL, createImport, processBatch, type ImportStatus } from "./store";
import { requireToolScopes } from "../tool-scopes";
import { auditToolCall } from "../audit";
import { chargeCostlyOperation, importCallCost } from "../billing/cost-confirmation";

/** Puts messages on the order-imports queue (env.ORDER_IMPORTS.sendBatch in production). */
export type SendImportMessages = (messages: ImportMessage[]) => Promise<void>;
export type WriteLimitCheck = (ctx: TenantContext, tool: string) => Promise<CallToolResult | null>;

export const UNQUEUED_REASON = "Not imported: this row's batch could not be put on the import queue. Import this row again.";

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

const iso = (value: unknown): string | null => (value === null || value === undefined ? null : new Date(String(value)).toISOString());

export function registerImportTools(
  server: McpServer,
  ctx: TenantContext,
  db: TenantDb,
  send: SendImportMessages,
  checkWriteLimit: WriteLimitCheck,
): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders from CSV",
      description:
        "Admin only. Import many past orders into YOUR company from CSV text, in the background. The first row must be exactly order_date,customer_id,product_id,quantity; each further row is one order with one line (prices come from the current catalog). The call checks the file, queues the rows in batches of 50 and returns an import_id at once; the rows are imported over the next seconds or minutes. Rows with problems (bad date, missing value, unknown customer or product) are skipped and reported, the rest are imported. Then call get_import_status with the import_id until finished is true, and tell the user which rows failed and why. Each call starts a NEW import, so do not repeat a call that succeeded. An import counts as 1 call per 10 rows against the company's monthly limit, and a large one asks the user to confirm the cost first. Not for a single order (use open_order_form).",
      inputSchema: bulkImportInputSchema,
      outputSchema: bulkImportOutputSchema,
      annotations: { title: "Bulk import orders from CSV", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      scopeChallenge: requireToolScopes("bulk_import_orders"),
    },
    async (args, mcpCtx) => {
      const { csv } = args;
      const limited = await checkWriteLimit(ctx, "bulk_import_orders");
      if (limited) return limited;
      // The role was read from D1 for THIS request; the consumer checks it again
      // for every batch, because it may change while the import runs.
      if (ctx.role !== IMPORT_ROLE) {
        return toolError("Forbidden (403): bulk_import_orders is only for company admins, and your role is member. Ask an admin of your company to run the import.");
      }
      const parsed = parseImportCsv(csv);
      if (!parsed.ok) return toolError(`${parsed.error} Nothing was imported.`);

      // Step 20: a large import states its cost and asks first; then it is charged.
      const held = await chargeCostlyOperation(mcpCtx, ctx, {
        tool: "bulk_import_orders",
        cost: importCallCost(parsed.rows.length),
        what: `Importing ${parsed.rows.length} rows`,
        args,
      });
      if (held) return held;

      const importId = crypto.randomUUID();
      const messages = buildImportMessages(tenantEnvelope(ctx), importId, parsed.rows);
      const total = parsed.rows.length;
      try {
        await db.write((query) => createImport(query, { orgId: ctx.orgId, importId, userId: ctx.userId, totalRows: total, batchCount: messages.length }));
      } catch (error) {
        console.error("bulk_import_orders: could not record the import", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
        return toolError("The import could not be started because the database returned an error. Nothing was imported or queued. Try again in a moment.");
      }

      // The import row exists BEFORE anything is queued, so a consumer can never
      // receive a message for an import it cannot find.
      const unqueued: ImportMessage[] = [];
      for (const group of chunk(messages, MESSAGES_PER_SEND)) {
        try {
          await send(group);
        } catch (error) {
          console.error("bulk_import_orders: queue send failed", { requestId: ctx.requestId, importId, batches: group.length, errorName: error instanceof Error ? error.name : typeof error });
          unqueued.push(...group);
        }
      }
      const unqueuedRows = unqueued.reduce((sum, m) => sum + m.rows.length, 0);
      let status: ImportStatus = "queued";
      if (unqueued.length > 0) {
        // Rows that never reached the queue are recorded as failed NOW, so the
        // import still reaches a final status and the user sees which rows.
        try {
          status = await db.write(async (query) => {
            let latest: ImportStatus = "queued";
            for (const m of unqueued) {
              const outcome = await processBatch(query, { orgId: ctx.orgId, userId: ctx.userId, importId, rows: m.rows }, { kind: "fail", reason: UNQUEUED_REASON });
              if (outcome.kind === "done") latest = outcome.status;
            }
            return latest;
          });
        } catch (error) {
          console.error("bulk_import_orders: could not record unqueued rows", { requestId: ctx.requestId, importId, code: toSafeError(error).code ?? "none" });
          return toolError(
            `Import ${importId} was started, but ${unqueued.length} of ${messages.length} batch(es) (${unqueuedRows} rows) could not be queued, and the database could not record that. Check get_import_status; if it stays unfinished, import those rows again.`,
          );
        }
      }
      const queued = messages.length - unqueued.length;
      const text =
        queued === 0
          ? `Import ${importId} could not be queued: all ${total} rows were marked as not imported. Try the import again in a moment.`
          : `Import accepted. import_id ${importId}: ${total} row(s) in ${messages.length} batch(es), status ${status}.${unqueuedRows > 0 ? ` ${unqueuedRows} row(s) could not be queued and are already marked as failed.` : ""} The rows are imported in the background; call get_import_status with this import_id to follow it until finished is true.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { import_id: importId, status, total_rows: total, batches: messages.length, queued_batches: queued, unqueued_rows: unqueuedRows },
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get import status",
      description:
        "Check one of YOUR bulk imports by its import_id (from bulk_import_orders): status (queued, processing, completed, completed_with_errors, refused or failed), whether it is finished, how many rows were processed, imported, failed or refused, and the first failed rows with the reason for each (row 1 = the first row after the header). Call again every few seconds until finished is true. Only imports you started in this company can be seen.",
      inputSchema: importStatusInputSchema,
      outputSchema: importStatusOutputSchema,
      annotations: { title: "Get import status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("get_import_status"),
    },
    async ({ import_id }) => {
      try {
        const [rows, failureRows] = await db.read([
          { text: STATUS_SQL, params: [ctx.orgId, import_id, ctx.userId] },
          { text: FAILURES_SQL, params: [ctx.orgId, import_id, ctx.userId, MAX_FAILURES_SHOWN + 1] },
        ]);
        const row = rows[0];
        // The same sentence whether the import does not exist, belongs to another
        // company (row-level security hides it) or to another user.
        if (!row) return toolError(`No import with id ${import_id} was found among your imports in this company. Use the import_id that bulk_import_orders returned to you.`);
        const status = String(row.status) as ImportStatus;
        const succeeded = Number(row.succeeded_rows);
        const failed = Number(row.failed_rows);
        const refused = Number(row.refused_rows);
        const failures = failureRows.slice(0, MAX_FAILURES_SHOWN).map((f) => ({
          row: Number(f.row_number),
          outcome: String(f.outcome) as "failed" | "refused",
          reason: String(f.reason),
        }));
        const result = {
          import_id: String(row.import_id),
          status,
          finished: FINISHED_STATUSES.has(status),
          total_rows: Number(row.total_rows),
          processed_rows: succeeded + failed + refused,
          succeeded_rows: succeeded,
          failed_rows: failed,
          refused_rows: refused,
          stop_reason: row.stop_reason === null || row.stop_reason === undefined ? null : String(row.stop_reason),
          created_at: iso(row.created_at) ?? "",
          finished_at: iso(row.finished_at),
          failures,
          more_failures: failureRows.length > MAX_FAILURES_SHOWN,
        };
        const lines = failures.map((f) => `- row ${f.row} (${f.outcome}): ${f.reason}`);
        const text =
          `Import ${result.import_id}: ${status}${result.finished ? " (finished)" : " (still running; check again in a few seconds)"}. ` +
          `${result.processed_rows} of ${result.total_rows} row(s) processed: ${succeeded} imported, ${failed} failed, ${refused} refused.` +
          (result.stop_reason ? `\n${result.stop_reason}` : "") +
          (lines.length > 0 ? `\nProblem rows (row 1 = first row after the header):\n${lines.join("\n")}` : "") +
          (result.more_failures ? `\nOnly the first ${MAX_FAILURES_SHOWN} problem rows are listed; ${failed + refused} in all.` : "");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        console.error("get_import_status failed", { requestId: ctx.requestId, code: toSafeError(error).code ?? "none" });
        return toolError("The import status could not be read because the database returned an error. Try again in a moment.");
      }
    },
  );
}
