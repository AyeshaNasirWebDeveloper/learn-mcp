// Input limits (SECURITY.md, risk R6). Every tool input is a strict Zod object with
// length and range limits. These tests refuse inputs outside those limits before any
// tool runs. They use the schemas only: no database, no network.
import { describe, expect, it } from "vitest";
import {
  createPurchaseOrderInputSchema,
  getProductInputSchema,
  listProductsInputSchema,
  recordStockMovementInputSchema,
} from "../../src/inventory/schemas";

describe("input limits (R6)", () => {
  it("accepts a normal request, so the limits do not block real use", () => {
    expect(listProductsInputSchema.safeParse({ search: "milk", stock_status: "low", limit: 20 }).success).toBe(true);
    expect(getProductInputSchema.safeParse({ product_id: 7 }).success).toBe(true);
  });

  it("refuses a search longer than 80 characters", () => {
    expect(listProductsInputSchema.safeParse({ search: "x".repeat(81) }).success).toBe(false);
  });

  it("refuses an unknown key, such as a company id smuggled into the arguments", () => {
    expect(listProductsInputSchema.safeParse({ search: "milk", org_id: "other-company" }).success).toBe(false);
  });

  it("refuses a page size above the maximum, and below one", () => {
    expect(listProductsInputSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(listProductsInputSchema.safeParse({ limit: 0 }).success).toBe(false);
  });

  it("refuses a cursor that is not plain digits", () => {
    expect(listProductsInputSchema.safeParse({ cursor: "1 OR 1=1" }).success).toBe(false);
  });

  it("refuses a product id that is not a positive integer", () => {
    expect(getProductInputSchema.safeParse({ product_id: 0 }).success).toBe(false);
    expect(getProductInputSchema.safeParse({ product_id: 1.5 }).success).toBe(false);
  });

  it("refuses a stock movement of zero, and one beyond the range", () => {
    const base = { product_id: 1, reason: "receipt" };
    expect(recordStockMovementInputSchema.safeParse({ ...base, quantity_change: 0 }).success).toBe(false);
    expect(recordStockMovementInputSchema.safeParse({ ...base, quantity_change: 100001 }).success).toBe(false);
  });

  it("refuses a purchase order with more than 50 lines, or notes over 1000 characters", () => {
    const line = { product_id: 1, quantity: 1 };
    const tooManyLines = { supplier_id: 2, items: Array.from({ length: 51 }, () => line) };
    expect(createPurchaseOrderInputSchema.safeParse(tooManyLines).success).toBe(false);
    const longNotes = { supplier_id: 2, items: [line], notes: "n".repeat(1001) };
    expect(createPurchaseOrderInputSchema.safeParse(longNotes).success).toBe(false);
  });
});
