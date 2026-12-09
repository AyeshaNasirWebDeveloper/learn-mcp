// Step 11: a draft order built over several messages.
//
//   add_to_draft   adds products (and sets the customer or date) in the draft
//   view_draft     shows the draft (read-only)
//   clear_draft    deletes the draft
//   submit_draft   saves the draft as a real order in Neon, then deletes it
//
// The draft lives in the caller's own UserState Durable Object
// (org:<orgId>:user:<userId>, user-state-client.ts), not in Neon: it is
// short-lived per-user state, and every call from this user, from any copy
// of the Worker, reaches the same object and sees the same draft at once.
// Neon receives the order only on submit, through the same saveOrder logic as
// create_order (one transaction, prices from the catalog, row-level security).
//
// The three write tools check the per-user rate limit first.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toSafeError, type ReadQuery, type TenantDb } from "./db";
import {
  addToDraftInputSchema,
  clearDraftOutputSchema,
  draftOutputSchema,
  submitDraftOutputSchema,
} from "./draft-schemas";
import { FIND_CUSTOMER_SQL, FIND_PRODUCTS_SQL, UserFacingError, saveOrder, type PublishEvents } from "./order-tools";
import type { TenantContext } from "./tenant";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, MAX_LINE_QUANTITY, type Draft } from "./user-state";
import { checkWriteLimit, userStateFor } from "./user-state-client";
import { requireToolScopes } from "./tool-scopes";
import { confirmationTokenField, requireConfirmation } from "./confirmations";
import { auditToolCall } from "./audit";

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

const quote = (value: unknown): string => JSON.stringify(String(value));

/** The draft as the model sees it: names quoted as data, times as ISO text. */
export function presentDraft(draft: Draft | null): z.infer<typeof draftOutputSchema>["draft"] {
  if (!draft) return null;
  return {
    customer: draft.customer,
    order_date: draft.order_date,
    lines: draft.lines,
    updated_at: new Date(draft.updated_at).toISOString(),
    expires_at: new Date(draft.updated_at + DRAFT_TTL_MS).toISOString(),
    submit_unfinished: draft.pending !== null,
  };
}

function describeDraft(draft: Draft | null): string {
  if (!draft) return "Your draft order is empty.";
  const view = presentDraft(draft)!;
  const customer = view.customer ? `${quote(view.customer.name)} (#${view.customer.customer_id})` : "not chosen yet (add_to_draft with customer_id)";
  const lines = view.lines.length === 0 ? "(no products yet)" : view.lines.map((l) => `- ${quote(l.product_name)} (#${l.product_id}) x ${l.quantity}`).join("\n");
  const unfinished = view.submit_unfinished
    ? "\nA previous submit_draft did not finish. Call submit_draft again to finish it (it never creates a second order), or clear_draft."
    : "";
  return `Draft order. Customer: ${customer}. Date: ${view.order_date ?? "the day it is submitted"}.\n${lines}\nKept until ${view.expires_at} unless changed (drafts untouched for 24 hours are deleted).${unfinished}`;
}

/** Storage or object failures become one fixed sentence; details stay on the server. */
async function guardedDraft(ctx: TenantContext, tool: string, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    const result = await run();
    auditToolCall(ctx, tool, result.isError ? "error" : "ok");
    return result;
  } catch (error) {
    if (error instanceof UserFacingError) { auditToolCall(ctx, tool, "error"); return toolError(error.message); }
    const safe = toSafeError(error);
    console.error("draft tool failed", { tool, requestId: ctx.requestId, errorName: error instanceof Error ? error.name : typeof error, code: safe.code ?? "none" });
    auditToolCall(ctx, tool, "error");
    return toolError(`The server could not complete ${tool}. Your draft is unchanged unless the answer said otherwise. Try again in a moment.`);
  }
}

export function registerDraftTools(
  server: McpServer,
  ctx: TenantContext,
  db: TenantDb,
  publish: PublishEvents,
  getSalesThreshold: () => Promise<number>,
): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to my draft order",
      description:
        "Use this when the user builds an order over SEVERAL messages (for example \"start an order for customer 7\", then \"add 3 of product 12\", then \"also 5 of product 4\"). Adds products to YOUR personal draft order, and/or sets its customer or date. A product already in the draft gets the quantity ADDED. The draft is saved between messages and conversations, is visible only to you, and is NOT an order yet: nothing is created until submit_draft. Ids come from open_order_form, list_orders or get_sales_summary. For a one-message order, use open_order_form instead.",
      inputSchema: addToDraftInputSchema,
      outputSchema: draftOutputSchema,
      annotations: { title: "Add to my draft order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      scopeChallenge: requireToolScopes("add_to_draft"),
    },
    ({ customer_id, order_date, items }) =>
      guardedDraft(ctx, "add_to_draft", async () => {
        const limited = await checkWriteLimit(ctx, "add_to_draft");
        if (limited) return limited;

        // Check the ids in the caller's company first (RLS + WHERE org_id), so
        // the draft only ever holds real products and customers, with names.
        const queries: ReadQuery[] = [];
        if (customer_id !== undefined) queries.push({ text: FIND_CUSTOMER_SQL, params: [ctx.orgId, customer_id] });
        const productIds = (items ?? []).map((item) => item.product_id);
        if (productIds.length > 0) queries.push({ text: FIND_PRODUCTS_SQL, params: [ctx.orgId, productIds] });
        const results = queries.length > 0 ? await db.read(queries) : [];
        let next = 0;
        let customer: { customer_id: number; name: string } | undefined;
        if (customer_id !== undefined) {
          const [row] = results[next++] ?? [];
          // Same sentence for "does not exist" and "belongs to another company".
          if (!row) return toolError(`No customer with id ${customer_id} was found. Check the id with open_order_form or list_orders and try again. The draft was not changed.`);
          customer = { customer_id, name: String(row.name) };
        }
        const names = new Map<number, string>();
        if (productIds.length > 0) {
          for (const row of results[next] ?? []) names.set(Number(row.product_id), String(row.name));
          const missing = productIds.filter((pid) => !names.has(pid));
          if (missing.length > 0) {
            return toolError(`No product with id ${missing.join(", ")} was found. Check the ids with open_order_form or get_sales_summary (group_by product) and try again. The draft was not changed.`);
          }
        }

        const result = await userStateFor(ctx).addToDraft({
          customer,
          order_date,
          lines: (items ?? []).map((item) => ({ product_id: item.product_id, product_name: names.get(item.product_id)!, quantity: item.quantity })),
        });
        if (!result.ok) {
          const reasons = {
            submitting: "The draft is being submitted right now. Wait a few seconds and call view_draft.",
            unfinished_submit: "A previous submit_draft did not finish, so the draft is locked. Call submit_draft again to finish it (it never creates a second order), or clear_draft to start over.",
            too_many_lines: `A draft can hold at most ${MAX_DRAFT_LINES} different products. Submit this one first, or clear_draft.`,
            quantity_too_large: `One line can hold at most ${MAX_LINE_QUANTITY} units.`,
          } as const;
          return toolError(`${reasons[result.reason]} The draft was not changed.`);
        }
        const draft = presentDraft(result.draft);
        return { content: [{ type: "text", text: `Saved to your draft.\n${describeDraft(result.draft)}` }], structuredContent: { draft } };
      }),
  );

  server.registerTool(
    "view_draft",
    {
      title: "View my draft order",
      description:
        "Show YOUR current draft order (customer, products, quantities, date and when it expires). Read-only. Use it to recap the draft before submit_draft, or when the user asks what is in their order so far.",
      inputSchema: z.strictObject({}),
      outputSchema: draftOutputSchema,
      annotations: { title: "View my draft order", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("view_draft"),
    },
    () =>
      guardedDraft(ctx, "view_draft", async () => {
        const draft = await userStateFor(ctx).getDraft();
        return { content: [{ type: "text", text: describeDraft(draft) }], structuredContent: { draft: presentDraft(draft) } };
      }),
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear my draft order",
      description:
        "Delete YOUR draft order (all its products, customer and date). It cannot be undone, but no real order is affected. Use only when the user asks to discard or start over.",
      inputSchema: z.strictObject({ confirmation_token: confirmationTokenField }),
      outputSchema: clearDraftOutputSchema,
      annotations: { title: "Clear my draft order", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("clear_draft"),
    },
    async (args, mcpCtx) => {
      const gate = await requireConfirmation(mcpCtx, ctx, {
        tool: "clear_draft",
        summary: "This deletes your draft order and everything in it. It cannot be undone (no real order is affected).",
        phrase: "clear_draft",
      }, args);
      if (gate.kind === "stopped") return gate.result;
      return guardedDraft(ctx, "clear_draft", async () => {
        const limited = await checkWriteLimit(ctx, "clear_draft");
        if (limited) return limited;
        const result = await userStateFor(ctx).clearDraft();
        if (!result.ok) return toolError("The draft is being submitted right now, so it was not cleared. Wait a few seconds and call view_draft.");
        const text = result.cleared ? "Your draft order was deleted." : "There was no draft order to delete.";
        return { content: [{ type: "text", text }], structuredContent: { cleared: result.cleared } };
      });
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit my draft order",
      description:
        "Turn YOUR draft order into a real order for your company (the same as create_order: one transaction, prices copied from the current catalog). Call it only after the user has seen the draft (view_draft) and confirmed it. The draft is deleted only after the order is saved. Safe to retry: if a previous submit was interrupted, calling again finishes it and never creates a second order.",
      inputSchema: z.strictObject({}),
      outputSchema: submitDraftOutputSchema,
      annotations: { title: "Submit my draft order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      scopeChallenge: requireToolScopes("submit_draft"),
    },
    () =>
      guardedDraft(ctx, "submit_draft", async () => {
        const limited = await checkWriteLimit(ctx, "submit_draft");
        if (limited) return limited;
        const state = userStateFor(ctx);
        // 1. Lock the draft for this call and reserve the order id (atomic in the object).
        const claim = await state.claimSubmit();
        if (!claim.ok) {
          const reasons = {
            empty: "Your draft has no products, so there is nothing to submit. Add some with add_to_draft.",
            no_customer: "Your draft has no customer yet. Call add_to_draft with customer_id, then submit again.",
            submitting: "This draft is already being submitted by another call. Wait a few seconds, then call view_draft or list_orders to see the result.",
          } as const;
          return toolError(reasons[claim.reason]);
        }
        // 2. Save it in Neon, as the caller's company, with the reserved id.
        let saved;
        try {
          const threshold = await getSalesThreshold().catch(() => undefined);
          saved = await saveOrder(
            db,
            ctx,
            { customer_id: claim.draft.customer!.customer_id, items: claim.draft.lines.map((l) => ({ product_id: l.product_id, quantity: l.quantity })) },
            { orderId: claim.order_id, orderDate: claim.order_date, resume: claim.resumed, threshold, publish },
          );
        } catch (error) {
          // A UserFacingError is thrown before COMMIT: nothing was saved. Any
          // other error might have happened after COMMIT, so the id stays reserved.
          await state.abandonSubmit(claim.token, error instanceof UserFacingError).catch(() => {});
          if (error instanceof UserFacingError) return toolError(`${error.message} Your draft was kept; fix it with add_to_draft or clear_draft.`);
          throw error;
        }
        // 3. Only now, with the order saved, delete the draft.
        // If the object cannot be reached here, the order is still saved: say so,
        // and the next submit_draft finds it by the reserved id and clears the draft.
        const cleared = await state.finishSubmit(claim.token).catch(() => false);
        const order = saved.order;
        const head = saved.created
          ? `Created order ${order.order_id}`
          : `Order ${order.order_id} had already been saved by an earlier submit; nothing new was created`;
        const text = `${head} on ${order.order_date} for ${quote(order.customer_name)} (#${order.customer_id}):\n${order.lines
          .map((l) => `- ${quote(l.product_name)} x ${l.quantity} at ${l.unit_price}`)
          .join("\n")}\nTotal: ${order.total}\nYour draft was cleared.`;
        return { content: [{ type: "text", text }], structuredContent: { ...order, already_saved: !saved.created } };
      }),
  );
}
