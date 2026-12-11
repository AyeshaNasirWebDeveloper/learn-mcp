// The KPI text the model reads must state money as a plain decimal, never as a
// raw minor-unit count. These tests check the server-side formatter and the text.
import { describe, expect, it } from "vitest";
import { formatMinorAmount } from "../../src/inventory/money";
import { kpiSummaryText } from "../../src/inventory/tools";

const base = {
  total_products: 3,
  low_stock_items: 1,
  out_of_stock_items: 1,
  open_purchase_orders: 3,
  products_without_cost: 0,
};

describe("formatMinorAmount (server)", () => {
  it("formats decimals from minor units", () => {
    expect(formatMinorAmount(25950)).toBe("259.50");
    expect(formatMinorAmount(5)).toBe("0.05");
    expect(formatMinorAmount(100)).toBe("1.00");
  });

  it("formats zero and negatives", () => {
    expect(formatMinorAmount(0)).toBe("0.00");
    expect(formatMinorAmount(-250)).toBe("-2.50");
  });

  it("uses thousands separators for large values", () => {
    expect(formatMinorAmount(123456789)).toBe("1,234,567.89");
    expect(formatMinorAmount(9007199254740991)).toBe("90,071,992,547,409.91");
  });

  it("returns null for missing or unsafe values", () => {
    expect(formatMinorAmount(null)).toBeNull();
    expect(formatMinorAmount(undefined)).toBeNull();
    expect(formatMinorAmount(1.5)).toBeNull();
    expect(formatMinorAmount(Number.MAX_SAFE_INTEGER + 2)).toBeNull();
  });
});

describe("kpiSummaryText (what the model reads)", () => {
  it("states the value as a decimal amount, not as minor units", () => {
    const text = kpiSummaryText({ ...base, inventory_value_minor: 25950 });
    expect(text).toContain("Inventory value: 259.50");
    expect(text).not.toContain("25950");
    expect(text).not.toMatch(/minor/i);
  });

  it("does not hardcode the sample amount", () => {
    const text = kpiSummaryText({ ...base, inventory_value_minor: 1234500 });
    expect(text).toContain("Inventory value: 12,345.00");
    expect(text).not.toContain("259.50");
  });

  it("shows zero as 0.00", () => {
    expect(kpiSummaryText({ ...base, inventory_value_minor: 0 })).toContain("Inventory value: 0.00");
  });

  it("shows a decimal with a leading zero in cents", () => {
    expect(kpiSummaryText({ ...base, inventory_value_minor: 5 })).toContain("Inventory value: 0.05");
  });

  it("says not known when no product has a unit cost", () => {
    const text = kpiSummaryText({ ...base, inventory_value_minor: null, products_without_cost: 3 });
    expect(text).toContain("Inventory value: not known");
    expect(text).not.toMatch(/\b0\.00\b/);
  });

  it("reports the count of products without a cost alongside the value", () => {
    const text = kpiSummaryText({ ...base, inventory_value_minor: 25950, products_without_cost: 1 });
    expect(text).toContain("1 product(s) have no unit cost");
  });
});
