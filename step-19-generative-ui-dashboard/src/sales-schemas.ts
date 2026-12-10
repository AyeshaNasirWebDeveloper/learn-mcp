// Input and output shapes of the three sales tools. Kept in one pure file so
// the server and the tests use the same definitions.
//
// Inputs are tight on purpose: a question is one of eleven names (never SQL), dates
// are plain YYYY-MM-DD within a range of at most 366 days, and a limit is 1-20.
// None of them accepts a company or user id: the company always comes from the
// verified token.
import { z } from "zod";
import { ANOMALY_KINDS } from "./compare";
import { QUESTION_NAMES } from "./questions";

export const DEFAULT_FROM = "2025-01-01";
export const DEFAULT_TO = "2026-01-01";
export const MAX_RANGE_DAYS = 366;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "Use a date like 2025-01-31 (YYYY-MM-DD)." })
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, { error: "That is not a real calendar date." });

const dayMs = 86_400_000;

export const answerQuestionInputSchema = z
  .strictObject({
    question: z
      .enum(QUESTION_NAMES)
      .describe(
        "Which business question to answer: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, repeat_customers, products_never_sold, largest_orders, category_share_by_month or products_bought_together (pairs of products bought in the same order).",
      ),
    from: isoDate
      .default(DEFAULT_FROM)
      .describe("First day to include, YYYY-MM-DD. Defaults to 2025-01-01."),
    to: isoDate
      .default(DEFAULT_TO)
      .describe("Day AFTER the last day to include (exclusive), YYYY-MM-DD. Defaults to 2026-01-01, so the default range is all of 2025."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(5)
      .describe("For ranked questions (top_products, best_customers, repeat_customers, largest_orders): how many rows, 1 to 20. Defaults to 5."),
  })
  .refine((input) => input.from < input.to, { error: "from must be before to.", path: ["to"] })
  .refine(
    (input) => (Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`)) / dayMs <= MAX_RANGE_DAYS,
    { error: `The date range can be at most ${MAX_RANGE_DAYS} days.`, path: ["to"] },
  );

// compare_designs takes exactly the same input: one of the eleven questions, the
// same date range and limit. It runs that question on both designs.
export const compareDesignsInputSchema = answerQuestionInputSchema;

export const describeSchemaInputSchema = z.strictObject({});

// ---------- Outputs ----------

const cell = z.union([z.string(), z.number(), z.null()]);
export const rowSchema = z.record(z.string(), cell);

export const answerQuestionOutputSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  from: z.string(),
  to: z.string(),
  rows: z.array(rowSchema),
});

export const describeSchemaOutputSchema = z.object({
  tables: z.array(
    z.object({
      name: z.string(),
      purpose: z.string(),
      columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
      constraints: z.array(
        z.object({ kind: z.enum(["primary_key", "foreign_key", "unique", "check"]), definition: z.string() }),
      ),
    }),
  ),
});

export const compareDesignsOutputSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  from: z.string(),
  to: z.string(),
  flat: z.object({ rows: z.array(rowSchema), note: z.string() }),
  normalized: z.object({ rows: z.array(rowSchema) }),
  // Only the anomaly details relevant to this question are present.
  anomalies: z.partialRecord(z.enum(ANOMALY_KINDS), z.array(rowSchema)),
  findings: z.array(z.string()),
});
