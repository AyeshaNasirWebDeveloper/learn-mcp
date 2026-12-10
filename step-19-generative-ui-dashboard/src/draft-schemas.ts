// Step 11: input and output shapes of the draft-order tools. Pure file, shared
// by the server and the tests. Like every tool, none accepts a company or user
// id: the draft is always the caller's own (user-state-client.ts).
import { z } from "zod";
import { MAX_DRAFT_LINES, MAX_LINE_QUANTITY } from "./user-state-limits";
import { createOrderOutputSchema } from "./order-schemas";

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "Use a date like 2026-12-03 (YYYY-MM-DD)." })
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, { error: "That is not a real calendar date." });

const id = (what: string) =>
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe(`The ${what} id (a positive whole number, as shown by open_order_form, list_orders or get_sales_summary).`);

export const addToDraftInputSchema = z
  .strictObject({
    customer_id: id("customer").optional().describe("Set (or change) the draft's customer."),
    order_date: isoDate.optional().describe("Set the order's date, YYYY-MM-DD. If never set, the order gets the date it is submitted (UTC)."),
    items: z
      .array(
        z.object({
          product_id: id("product"),
          quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY).describe(`Units to ADD, 1 to ${MAX_LINE_QUANTITY}.`),
        }),
      )
      .max(MAX_DRAFT_LINES)
      .refine((items) => new Set(items.map((item) => item.product_id)).size === items.length, {
        error: "Each product may appear only once per call; add up the quantities instead.",
      })
      .optional()
      .describe(`Lines to add. A product already in the draft gets the quantity ADDED to it. At most ${MAX_DRAFT_LINES} different products per draft.`),
  })
  .refine((input) => input.customer_id !== undefined || input.order_date !== undefined || (input.items?.length ?? 0) > 0, {
    error: "Give at least one of customer_id, order_date or items.",
  });

const draftLine = z.object({ product_id: z.number(), product_name: z.string(), quantity: z.number() });

export const draftSchema = z.object({
  customer: z.object({ customer_id: z.number(), name: z.string() }).nullable(),
  order_date: z.string().nullable(),
  lines: z.array(draftLine),
  updated_at: z.string(),
  expires_at: z.string(),
  submit_unfinished: z.boolean(),
});

export const draftOutputSchema = z.object({ draft: draftSchema.nullable() });

export const clearDraftOutputSchema = z.object({ cleared: z.boolean() });

export const submitDraftOutputSchema = createOrderOutputSchema.extend({
  already_saved: z.boolean().describe("true when an earlier submit had already saved this order; nothing new was created."),
});
