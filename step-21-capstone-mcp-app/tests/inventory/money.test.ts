// Money is stored in minor units (cents): 1200 means 12.00. These tests pin the
// formatting used by the purchase-order text, the purchase-order card and the
// KPI dashboard, so no screen can show 1200 where it should show 12.00.
import { describe, expect, it } from "vitest";
import { formatMinor } from "../../widgets/shared/format";
import { orderSummary } from "../../src/inventory/tools";
import type * as S from "../../src/inventory/schemas";

describe("formatMinor (widgets)", () => {
  it.each([
    [1200, "12.00"],
    [12900, "129.00"],
    [5, "0.05"],
    [0, "0.00"],
    [99, "0.99"],
    [100, "1.00"],
    [123456789, "1,234,567.89"],
    [-250, "-2.50"],
  ])("formats %i minor units as %s", (minor, expected) => {
    expect(formatMinor(minor)).toBe(expected);
  });

  it("shows a dash for null, undefined and unsafe numbers", () => {
    expect(formatMinor(null)).toBe("—");
    expect(formatMinor(undefined)).toBe("—");
    expect(formatMinor(1.5)).toBe("—");
    expect(formatMinor(Number.MAX_SAFE_INTEGER + 2)).toBe("—");
  });
});

describe("orderSummary total (tools text)", () => {
  const order = (total: number | null) =>
    ({
      po_id: 2, po_number: "PO-9002", supplier_id: 6, supplier_name: "DEMO Beta Supplier", status: "draft", notes: null,
      items: [],
      total_minor: total,
    }) as unknown as S.PurchaseOrder;

  it("states 12900 minor units as 129.00", () => {
    expect(orderSummary(order(12900))).toContain("total 129.00.");
  });

  it("states zero as 0.00 and a missing cost as unknown", () => {
    expect(orderSummary(order(0))).toContain("total 0.00.");
    expect(orderSummary(order(null))).toContain("total unknown.");
  });

  it("never prints a currency label or the raw minor-unit count", () => {
    const text = orderSummary(order(12900));
    expect(text).not.toContain("PKR");
    expect(text).not.toContain("12900");
  });
});
