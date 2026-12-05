import { afterEach, describe, expect, it } from "vitest";
import { OrdersTable, filtersFrom } from "../../widgets/orders-table/OrdersTable";
import { cleanup, click, errorState, fakeHost, render, resultState } from "./render";

const order = (i: number, name = "Mehran Retail") => ({
  order_id: `SO-${i}`,
  order_date: `2025-03-0${i}`,
  customer_id: 7,
  customer_name: name,
  lines: 2,
  total: "1350.00",
});

afterEach(cleanup);

describe("OrdersTable", () => {
  it("shows a loading state until the tool result arrives", () => {
    const { host } = fakeHost();
    const view = render(<OrdersTable state={{ phase: "waiting" }} host={host} />);
    expect(view.textContent).toContain("Loading orders");
  });

  it("renders one row per order with id, date, customer and total", () => {
    const { host, callServerTool } = fakeHost();
    const view = render(<OrdersTable state={resultState({ orders: [order(3), order(2)], next_cursor: null })} host={host} />);
    const rows = view.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("SO-3");
    expect(rows[0].textContent).toContain("2025-03-03");
    expect(rows[0].textContent).toContain("Mehran Retail");
    expect(rows[0].textContent).toContain("PKR 1,350.00");
    expect(view.textContent).toContain("end of list");
    expect(callServerTool).not.toHaveBeenCalled();
  });

  it("renders a customer name as text, never as HTML", () => {
    const { host } = fakeHost();
    const evil = '<img src=x onerror="alert(1)">';
    const view = render(<OrdersTable state={resultState({ orders: [order(1, evil)], next_cursor: null })} host={host} />);
    expect(view.querySelector("img")).toBeNull();
    expect(view.textContent).toContain(evil);
  });

  it("shows an empty state", () => {
    const { host } = fakeHost();
    const view = render(<OrdersTable state={resultState({ orders: [], next_cursor: null })} host={host} />);
    expect(view.textContent).toContain("No orders match.");
  });

  it("does not crash on an invalid payload or a tool error", () => {
    const { host } = fakeHost();
    for (const bad of [undefined, null, "oops", { orders: "nope" }, { orders: [{ order_id: 1 }], next_cursor: null }]) {
      const view = render(<OrdersTable state={resultState(bad)} host={host} />);
      expect(view.querySelector('[role="alert"]')?.textContent).toMatch(/not in the expected format/);
      cleanup();
    }
    const view = render(<OrdersTable state={errorState("That cursor is not valid.")} host={host} />);
    expect(view.querySelector('[role="alert"]')?.textContent).toBe("That cursor is not valid.");
  });

  it("Load more calls list_orders through the host with the same filters and the cursor, and appends", async () => {
    const { host, callServerTool } = fakeHost(async () => ({ structuredContent: { orders: [order(1)], next_cursor: null } }));
    const view = render(
      <OrdersTable state={resultState({ orders: [order(3), order(2)], next_cursor: "CUR" }, { limit: 2, from: "2025-03-01", cursor: "OLD" })} host={host} />,
    );
    await click(Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Load more"));
    expect(callServerTool).toHaveBeenCalledTimes(1);
    expect(callServerTool.mock.calls[0][0]).toEqual({ name: "list_orders", arguments: { limit: 2, from: "2025-03-01", cursor: "CUR" } });
    expect(view.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(view.textContent).toContain("end of list");
  });

  it("a failed Load more shows the error and keeps the rows", async () => {
    const { host } = fakeHost(async () => ({ isError: true, content: [{ type: "text", text: "Storage error. Try again in a moment." }] }));
    const view = render(<OrdersTable state={resultState({ orders: [order(3)], next_cursor: "CUR" })} host={host} />);
    await click(Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Load more"));
    expect(view.querySelector('[role="alert"]')?.textContent).toContain("Storage error");
    expect(view.querySelectorAll("tbody tr")).toHaveLength(1);
  });

  it("selecting a row tells the model silently (updateModelContext) and marks the row", async () => {
    const { host, updateModelContext } = fakeHost();
    const view = render(<OrdersTable state={resultState({ orders: [order(3)], next_cursor: null })} host={host} />);
    const row = view.querySelector("tbody tr");
    await click(row);
    expect(row?.getAttribute("aria-selected")).toBe("true");
    expect(updateModelContext.mock.calls[0][0].content[0].text).toContain("SO-3");
  });

  it("filtersFrom drops only the old cursor", () => {
    expect(filtersFrom({ cursor: "x", limit: 5, customer_id: 7 })).toEqual({ limit: 5, customer_id: 7 });
    expect(filtersFrom(undefined)).toEqual({});
  });
});
