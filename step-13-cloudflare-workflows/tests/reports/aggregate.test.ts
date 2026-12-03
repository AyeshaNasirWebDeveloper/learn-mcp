// Step 13: the report's arithmetic and pagination, as pure functions.
import { describe, expect, it } from "vitest";
import { aggregatePage, fromCents, nextCursor, summarize, toCents, type PageRow } from "../../src/reports/aggregate";

const line = (order: string, date: string, customer: number, product: number | null, quantity: number | null, price: string | null): PageRow => ({
  order_id: order,
  order_date: date,
  customer_id: String(customer),
  customer_name: `C${customer}`,
  product_id: product === null ? null : String(product),
  product_name: product === null ? null : `P${product}`,
  quantity,
  unit_price: price,
});

describe("money", () => {
  it("counts in whole cents, exactly", () => {
    expect(toCents("12.50")).toBe(1250);
    expect(toCents("0.1")).toBe(10);
    expect(toCents("7")).toBe(700);
    expect(toCents("1234567890.99")).toBe(123456789099);
    expect(fromCents(1250)).toBe(12.5);
    // 0.1 + 0.2 in floating point is 0.30000000000000004; in cents it is exact.
    expect(fromCents(toCents("0.10") + toCents("0.20"))).toBe(0.3);
  });
  it("refuses anything that is not a money amount", () => {
    expect(() => toCents("1.234")).toThrow();
    expect(() => toCents("abc")).toThrow();
    expect(() => toCents(null)).toThrow();
  });
});

describe("aggregatePage", () => {
  it("counts each order once per month and customer, and every line's revenue", () => {
    const partial = aggregatePage([
      line("A", "2024-01-05", 1, 10, 2, "5.00"),
      line("A", "2024-01-05", 1, 11, 1, "2.50"),
      line("B", "2024-02-01", 2, 10, 3, "5.00"),
      line("C", "2024-02-09", 1, null, null, null), // an order with no lines
    ]);
    expect(partial.orders).toBe(3);
    expect(partial.lines).toBe(3);
    expect(partial.months["01"]).toEqual({ orders: 1, units: 3, revenue_cents: 1250 });
    expect(partial.months["02"]).toEqual({ orders: 2, units: 3, revenue_cents: 1500 });
    expect(partial.products["10"]).toEqual({ name: "P10", units: 5, revenue_cents: 2500 });
    expect(partial.customers["1"]).toEqual({ name: "C1", orders: 2, revenue_cents: 1250 });
    expect(partial.customers["2"]).toEqual({ name: "C2", orders: 1, revenue_cents: 1500 });
  });
  it("an empty page is all zeros", () => {
    expect(aggregatePage([])).toEqual({ orders: 0, lines: 0, months: {}, products: {}, customers: {} });
  });
});

describe("nextCursor", () => {
  const rows = [line("A", "2024-01-05", 1, 10, 1, "1.00"), line("B", "2024-01-05", 1, 10, 1, "1.00")];
  it("a full page points at its last (date, order id)", () => {
    expect(nextCursor(rows, 2, 2)).toEqual({ date: "2024-01-05", orderId: "B" });
  });
  it("a short page is the last one", () => {
    expect(nextCursor(rows, 2, 3)).toBeNull();
    expect(nextCursor([], 0, 3)).toBeNull();
  });
});

describe("summarize", () => {
  it("merges pages: twelve months always, the same customer on two pages summed, top N by revenue", () => {
    const p1 = aggregatePage([line("A", "2024-01-05", 1, 10, 2, "5.00"), line("B", "2024-03-01", 2, 11, 1, "100.00")]);
    const p2 = aggregatePage([line("C", "2024-03-02", 1, 10, 1, "5.00"), line("D", "2024-12-31", 3, 12, 4, "1.25")]);
    const s = summarize([p1, p2], 2);
    expect(s.monthly).toHaveLength(12);
    expect(s.monthly[0]).toEqual({ month: 1, orders: 1, units: 2, revenue: 10 });
    expect(s.monthly[2]).toEqual({ month: 3, orders: 2, units: 2, revenue: 105 });
    expect(s.monthly[11]).toEqual({ month: 12, orders: 1, units: 4, revenue: 5 });
    expect(s.monthly[5]).toEqual({ month: 6, orders: 0, units: 0, revenue: 0 });
    expect(s.totals).toEqual({ orders: 4, lines: 4, units: 8, revenue: 120, pages: 2 });
    expect(s.products.products_sold).toBe(3);
    expect(s.products.top).toEqual([
      { product_id: 11, name: "P11", units: 1, revenue: 100 },
      { product_id: 10, name: "P10", units: 3, revenue: 15 },
    ]);
    expect(s.customers.customers_buying).toBe(3);
    expect(s.customers.top[0]).toEqual({ customer_id: 2, name: "C2", orders: 1, revenue: 100 });
    expect(s.customers.top[1]).toEqual({ customer_id: 1, name: "C1", orders: 2, revenue: 15 });
  });
  it("is deterministic: ties are broken by id, and the same input gives the same output", () => {
    const p = aggregatePage([line("A", "2024-01-01", 2, 20, 1, "1.00"), line("B", "2024-01-01", 1, 10, 1, "1.00")]);
    expect(summarize([p]).products.top.map((x) => x.product_id)).toEqual([10, 20]);
    expect(summarize([p])).toEqual(summarize([structuredClone(p)]));
  });
  it("no pages: an empty but complete report", () => {
    const s = summarize([]);
    expect(s.totals).toEqual({ orders: 0, lines: 0, units: 0, revenue: 0, pages: 0 });
    expect(s.monthly.every((m) => m.orders === 0)).toBe(true);
  });
});
