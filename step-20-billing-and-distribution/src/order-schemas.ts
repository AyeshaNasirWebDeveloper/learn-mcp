// Input and output shapes of the Step 06 order tools: list_orders,
// get_sales_summary and create_order. Kept in one pure file so the server and
// the tests use the same definitions.
//
// None of them accepts a company or user id: the company always comes from the
// verified token. Ids are positive integers, dates are real YYYY-MM-DD dates,
// and every list has a hard upper bound so responses stay small.
import { z } from "zod";
import { DEFAULT_FROM, DEFAULT_TO, MAX_RANGE_DAYS } from "./sales-schemas";

const dayMs = 86_400_000;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "Use a date like 2025-01-31 (YYYY-MM-DD)." })
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, { error: "That is not a real calendar date." });

const id = (what: string) =>
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe(`The ${what} id (a positive whole number, as shown by list_orders or get_sales_summary).`);

// ---------- list_orders ----------

export const LIST_LIMIT_MAX = 50;

export const listOrdersInputSchema = z
  .strictObject({
    from: isoDate.optional().describe("Only orders on or after this day, YYYY-MM-DD."),
    to: isoDate.optional().describe("Only orders BEFORE this day (exclusive), YYYY-MM-DD."),
    customer_id: id("customer").optional(),
    product_id: id("product").optional().describe("Only orders that contain this product id."),
    limit: z.number().int().min(1).max(LIST_LIMIT_MAX).default(20).describe(`Orders per page, 1 to ${LIST_LIMIT_MAX}. Defaults to 20.`),
    cursor: z
      .string()
      .max(200)
      .optional()
      .describe("Opaque next_cursor from the previous page. Leave it out for the first page; keep the same filters when you pass it."),
  })
  .refine((input) => !input.from || !input.to || input.from < input.to, { error: "from must be before to.", path: ["to"] });

const orderRow = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer_id: z.number(),
  customer_name: z.string(),
  lines: z.number(),
  total: z.string(),
});

export const listOrdersOutputSchema = z.object({
  orders: z.array(orderRow),
  next_cursor: z.string().nullable(),
});

// ---------- get_sales_summary ----------

// Step 18: "quarter" and "category" added, so quarterly trends and category
// rankings are computed by the server rather than summed by the model.
export const SUMMARY_GROUPS = ["month", "quarter", "product", "category", "customer"] as const;

export const salesSummaryInputSchema = z
  .strictObject({
    group_by: z.enum(SUMMARY_GROUPS).describe("Total the sales by month, by quarter, by product, by category or by customer."),
    from: isoDate.default(DEFAULT_FROM).describe("First day to include, YYYY-MM-DD. Defaults to 2025-01-01."),
    to: isoDate.default(DEFAULT_TO).describe("Day AFTER the last day to include (exclusive). Defaults to 2026-01-01."),
    limit: z.number().int().min(1).max(50).default(12).describe("How many groups, 1 to 50. Defaults to 12. Products, categories and customers are ranked by revenue."),
  })
  .refine((input) => input.from < input.to, { error: "from must be before to.", path: ["to"] })
  .refine(
    (input) => (Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`)) / dayMs <= MAX_RANGE_DAYS,
    { error: `The date range can be at most ${MAX_RANGE_DAYS} days.`, path: ["to"] },
  );

// id: the product, category or customer id (null for months and quarters), usable in create_order and list_orders.
const summaryRow = z.object({ key: z.string(), id: z.number().nullable(), orders: z.number(), units: z.number(), revenue: z.string() });

// Step 18 fix: facts about the rows SHOWN, computed by the server so a client
// never has to add them up itself (a manual eval caught a model mis-summing a
// top 10 and naming the wrong best seller by units). Orders are left out on
// purpose: one order can contain several products, so orders do not add up
// across product or category rows.
const shownSummary = z.object({
  groups: z.number(),
  units: z.number(),
  revenue: z.string(),
  share_of_total_revenue_percent: z.number().nullable(),
  most_units: z.object({ key: z.string(), units: z.number() }).nullable(),
});

// Step 18 fix: when the range has no sales, the dates the company's data does
// cover, so "this year" with no data can be explained instead of just "0".
const dataRange = z.object({ first_order_date: z.string().nullable(), last_order_date: z.string().nullable(), orders: z.number() });

export const salesSummaryOutputSchema = z.object({
  group_by: z.enum(SUMMARY_GROUPS),
  from: z.string(),
  to: z.string(),
  rows: z.array(summaryRow),
  totals: z.object({ orders: z.number(), units: z.number(), revenue: z.string() }),
  // Optional so a widget can still read a result without them (older server).
  shown: shownSummary.optional(),
  data_range: dataRange.nullable().optional(),
});

// ---------- create_order ----------

export const MAX_ORDER_LINES = 20;

export const createOrderInputSchema = z.strictObject({
  customer_id: id("customer"),
  order_date: isoDate.optional().describe("The order's date, YYYY-MM-DD. Defaults to today (UTC)."),
  items: z
    .array(
      z.object({
        product_id: id("product"),
        quantity: z.number().int().min(1).max(10_000).describe("How many units, 1 to 10000."),
      }),
    )
    .min(1)
    .max(MAX_ORDER_LINES)
    .refine((items) => new Set(items.map((item) => item.product_id)).size === items.length, {
      error: "Each product may appear only once; add up the quantities instead.",
    })
    .describe(`1 to ${MAX_ORDER_LINES} lines. The price is copied from the product's current catalog price.`),
});

export const createOrderOutputSchema = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer_id: z.number(),
  customer_name: z.string(),
  lines: z.array(z.object({ product_id: z.number(), product_name: z.string(), quantity: z.number(), unit_price: z.string() })),
  total: z.string(),
});
