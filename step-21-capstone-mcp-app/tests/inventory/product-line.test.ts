import { describe, expect, it } from "vitest";
import { orderSummary, productLine } from "../../src/inventory/tools";

// The product id must be labelled as a product. The old text printed it after the
// supplier name as "(#id)", which read as a supplier id.
const row = {
  product_id: 7, sku: "MILK-1", name: "Milk powder", supplier_name: "Alpha supplier",
  on_hand: 3, inbound: 0, reorder_level: 10, reorder_quantity: 20, unit_cost_minor: 250, stock_status: "low" as const,
};

describe("product line text", () => {
  it("labels the product id as a product", () => {
    expect(productLine(row)).toContain("| product #7");
  });

  it("does not print the product id as a supplier id", () => {
    const line = productLine(row);
    expect(line).not.toMatch(/supplier[^|]*\(#7\)/);
    expect(line).toContain("Alpha supplier");
  });
});

// The purchase-order text reply is read aloud by the chat client, so it must carry
// plain amounts only. An invented currency label ("PKR") was added by a client once.
describe("purchase-order text", () => {
  const po = {
    po_id: 1, po_number: "PO-9001", supplier_id: 2, supplier_name: "DEMO Alpha Supplier", status: "draft", notes: null,
    items: [
      { product_id: 1, sku: "DEMO-AL-001", name: "DEMO Rice 5kg", quantity: 5, received_quantity: 0, unit_cost_minor: 1800, line_total_minor: 9000 },
      { product_id: 2, sku: "DEMO-AL-002", name: "DEMO Sugar 1kg", quantity: 12, received_quantity: 0, unit_cost_minor: 250, line_total_minor: 3000 },
    ],
    total_minor: 12000,
  } as never;

  it("states the total as a plain amount", () => {
    expect(orderSummary(po)).toContain("total 120.00.");
  });

  it("does not print a currency label or the raw minor-unit count", () => {
    const text = orderSummary(po);
    expect(text).not.toContain("PKR");
    expect(text).not.toContain("minor units");
  });
});
