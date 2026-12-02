// Input validation for the three sales tools: what the model may send.
import { describe, expect, it } from "vitest";
import {
  answerQuestionInputSchema,
  compareDesignsInputSchema,
  DEFAULT_FROM,
  DEFAULT_TO,
} from "../src/sales-schemas";

describe("answer_business_question input", () => {
  it("defaults to all of 2025 and a limit of 5", () => {
    const input = answerQuestionInputSchema.parse({ question: "monthly_revenue" });
    expect(input).toEqual({ question: "monthly_revenue", from: DEFAULT_FROM, to: DEFAULT_TO, limit: 5 });
  });

  it("accepts a valid range and limit", () => {
    const input = answerQuestionInputSchema.parse({ question: "top_products", from: "2025-03-01", to: "2025-06-01", limit: 20 });
    expect(input.limit).toBe(20);
  });

  it("rejects a question that is not one of the ten", () => {
    expect(answerQuestionInputSchema.safeParse({ question: "drop_tables" }).success).toBe(false);
    expect(answerQuestionInputSchema.safeParse({ question: "SELECT * FROM customers" }).success).toBe(false);
  });

  it("rejects from after or equal to to", () => {
    expect(answerQuestionInputSchema.safeParse({ question: "monthly_revenue", from: "2025-06-01", to: "2025-06-01" }).success).toBe(false);
    expect(answerQuestionInputSchema.safeParse({ question: "monthly_revenue", from: "2025-07-01", to: "2025-06-01" }).success).toBe(false);
  });

  it("rejects a range longer than 366 days", () => {
    expect(answerQuestionInputSchema.safeParse({ question: "monthly_revenue", from: "2024-01-01", to: "2025-01-03" }).success).toBe(false);
    expect(answerQuestionInputSchema.safeParse({ question: "monthly_revenue", from: "2024-01-01", to: "2025-01-01" }).success).toBe(true);
  });

  it("rejects malformed or impossible dates", () => {
    for (const bad of ["2025-1-01", "01/02/2025", "2025-02-30", "2025-13-01", "2025-01-01'; DROP TABLE orders;--"]) {
      expect(answerQuestionInputSchema.safeParse({ question: "monthly_revenue", from: bad }).success).toBe(false);
    }
  });

  it("rejects a limit outside 1-20 or not an integer", () => {
    for (const limit of [0, 21, 2.5, -1]) {
      expect(answerQuestionInputSchema.safeParse({ question: "top_products", limit }).success).toBe(false);
    }
  });

  it("has no company or user field (extra keys are dropped)", () => {
    const input = answerQuestionInputSchema.parse({ question: "monthly_revenue", org_id: "someone-else", orgId: "x", userId: "y" });
    expect(Object.keys(input).sort()).toEqual(["from", "limit", "question", "to"]);
  });
});

describe("compare_designs input", () => {
  it("takes the same ten question names, range and limit as answer_business_question", () => {
    expect(compareDesignsInputSchema.parse({ question: "products_never_sold" })).toEqual({
      question: "products_never_sold",
      from: DEFAULT_FROM,
      to: DEFAULT_TO,
      limit: 5,
    });
    expect(compareDesignsInputSchema.safeParse({ question: "customer_cities" }).success).toBe(false);
    expect(compareDesignsInputSchema.safeParse({ topic: "order_lines" }).success).toBe(false);
    expect(compareDesignsInputSchema.safeParse({}).success).toBe(false);
  });
});
