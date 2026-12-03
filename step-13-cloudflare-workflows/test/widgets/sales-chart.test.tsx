import { afterEach, describe, expect, it } from "vitest";
import { SalesChart, toBars } from "../../widgets/sales-chart/SalesChart";
import { cleanup, click, fakeHost, render, resultState } from "./render";

const monthly = {
  group_by: "month",
  from: "2025-01-01",
  to: "2026-01-01",
  rows: [
    { key: "2025-01", id: null, orders: 3, units: 9, revenue: "1000.00" },
    { key: "2025-02", id: null, orders: 5, units: 12, revenue: "2500.50" },
  ],
  totals: { orders: 8, units: 21, revenue: "3500.50" },
};
const byProduct = {
  ...monthly,
  group_by: "product",
  rows: [{ key: "Milk Powder", id: 1, orders: 4, units: 10, revenue: "4500.00" }],
  totals: { orders: 4, units: 10, revenue: "4500.00" },
};

afterEach(cleanup);

describe("SalesChart", () => {
  it("draws one column per month from the real values, with totals and labels", () => {
    const { host } = fakeHost();
    const view = render(<SalesChart state={resultState(monthly)} host={host} />);
    expect(view.querySelectorAll("svg rect.bar")).toHaveLength(2);
    expect(view.querySelector("svg")?.getAttribute("aria-label")).toContain("Feb 2025: PKR 2,500.50");
    expect(view.textContent).toContain("PKR 3,500.50");
    expect(view.textContent).toContain("Jan");
    // The data table carries the exact numbers.
    expect(view.querySelectorAll("details tbody tr")).toHaveLength(2);
  });

  it("the tallest bar is the largest revenue (heights follow the data)", () => {
    const { host } = fakeHost();
    const view = render(<SalesChart state={resultState(monthly)} host={host} />);
    const [jan, feb] = Array.from(view.querySelectorAll("svg rect.bar")).map((r) => Number(r.getAttribute("height")));
    expect(feb).toBeGreaterThan(jan);
    expect(jan / feb).toBeCloseTo(1000 / 2500.5, 2);
  });

  it("shows an empty state and handles an invalid revenue without inventing a value", () => {
    const { host } = fakeHost();
    const empty = render(<SalesChart state={resultState({ ...monthly, rows: [], totals: { orders: 0, units: 0, revenue: "0.00" } })} host={host} />);
    expect(empty.textContent).toContain("No sales in this period.");
    cleanup();
    const bars = toBars({ ...monthly, rows: [{ key: "2025-01", id: null, orders: 1, units: 1, revenue: "abc" }] } as never);
    expect(bars[0]).toMatchObject({ value: 0, valid: false });
    const view = render(<SalesChart state={resultState({ ...monthly, rows: [{ key: "2025-01", id: null, orders: 1, units: 1, revenue: "abc" }] })} host={host} />);
    expect(view.textContent).toContain("1 value(s) were not valid numbers");
  });

  it("does not crash on an invalid payload", () => {
    const { host } = fakeHost();
    const view = render(<SalesChart state={resultState({ group_by: "city", rows: [] })} host={host} />);
    expect(view.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("switching to Product calls get_sales_summary through the host with the same dates", async () => {
    const { host, callServerTool } = fakeHost(async () => ({ structuredContent: byProduct }));
    const view = render(<SalesChart state={resultState(monthly, { group_by: "month", limit: 6 })} host={host} />);
    await click(Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Product"));
    expect(callServerTool.mock.calls[0][0]).toEqual({
      name: "get_sales_summary",
      arguments: { group_by: "product", from: "2025-01-01", to: "2026-01-01", limit: 6 },
    });
    expect(view.textContent).toContain("Sales by product");
    expect(view.textContent).toContain("Milk Powder");
    expect(view.querySelector('button[aria-pressed="true"]')?.textContent).toBe("Product");
  });
});
