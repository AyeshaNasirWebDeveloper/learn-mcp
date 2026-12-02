import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { OrderForm } from "../../widgets/order-form/OrderForm";
import { validateOrder } from "../../widgets/order-form/validate";
import type { ToolResultLike } from "../../widgets/shared/host";
import { cleanup, click, fakeHost, render, resultState, setValue, settle } from "./render";

const customers = [
  { customer_id: 7, name: "Mehran Retail", city: "Karachi" },
  { customer_id: 8, name: "Zaitoon Mart", city: "Lahore" },
];
const products = [
  { product_id: 1, name: "Milk Powder", unit_price: "450.00" },
  { product_id: 3, name: "Dishwash Liquid", unit_price: "120.00" },
];
const form = (prefill = { customer_id: null as number | null, product_id: 1 as number | null, quantity: 2 as number | null }) =>
  resultState({ customers, products, prefill, truncated: false });

const created = {
  order_id: "WEB-20261202-ABCD1234",
  order_date: "2026-12-02",
  customer_id: 7,
  customer_name: "Mehran Retail",
  lines: [{ product_id: 1, product_name: "Milk Powder", quantity: 2, unit_price: "450.00" }],
  total: "900.00",
};

const submitButton = (view: HTMLElement) => view.querySelector('button[data-action="create-order"]') as HTMLButtonElement;
const selects = (view: HTMLElement) => view.querySelectorAll("select");

afterEach(cleanup);

describe("validateOrder", () => {
  const ok = { customerId: "7", productId: "1", quantity: "2" };
  it("accepts a complete order and builds exactly the create_order arguments", () => {
    expect(validateOrder(ok, customers, products)).toEqual({ ok: true, order: { customer_id: 7, items: [{ product_id: 1, quantity: 2 }] } });
  });
  it("requires a customer and a product from the lists", () => {
    const r = validateOrder({ ...ok, customerId: "", productId: "99" }, customers, products);
    expect(r).toEqual({ ok: false, errors: { customerId: "Choose a customer.", productId: "Choose a product from the list." } });
  });
  it("requires a whole quantity from 1 to 10000", () => {
    for (const quantity of ["", "0", "-1", "1.5", "1e3", "10001", "abc"]) {
      const r = validateOrder({ ...ok, quantity }, customers, products);
      expect(r.ok, quantity).toBe(false);
    }
    expect(validateOrder({ ...ok, quantity: "10000" }, customers, products).ok).toBe(true);
  });
});

describe("OrderForm", () => {
  it("opening the form creates nothing (no tool call), and prefills the product and quantity", () => {
    const { host, callServerTool } = fakeHost();
    const view = render(<OrderForm state={form()} host={host} />);
    expect(callServerTool).not.toHaveBeenCalled();
    expect(selects(view)[1].value).toBe("1");
    expect((view.querySelector("input") as HTMLInputElement).value).toBe("2");
    expect(view.textContent).toContain("Catalog price PKR 450.00");
    expect(view.textContent).toContain("Estimated total PKR 900.00");
  });

  it("shows field errors and does not call the server when the customer is missing", async () => {
    const { host, callServerTool } = fakeHost();
    const view = render(<OrderForm state={form()} host={host} />);
    await click(submitButton(view));
    expect(view.textContent).toContain("Choose a customer.");
    expect(callServerTool).not.toHaveBeenCalled();
  });

  it("submits through callServerTool('create_order') with only customer_id and items, then shows the order id and total", async () => {
    const { host, callServerTool, updateModelContext } = fakeHost(async () => ({ structuredContent: created }));
    const view = render(<OrderForm state={form()} host={host} />);
    await setValue(selects(view)[0], "7");
    expect(view.textContent).toContain("Karachi");
    await click(submitButton(view));
    await settle();
    expect(callServerTool).toHaveBeenCalledTimes(1);
    const call = callServerTool.mock.calls[0][0];
    expect(call).toEqual({ name: "create_order", arguments: { customer_id: 7, items: [{ product_id: 1, quantity: 2 }] } });
    expect(JSON.stringify(call)).not.toMatch(/org|tenant|company|user/i);
    expect(view.textContent).toContain("Order created");
    expect(view.textContent).toContain("WEB-20261202-ABCD1234");
    expect(view.textContent).toContain("Total: PKR 900.00");
    expect(updateModelContext.mock.calls[0][0].content[0].text).toContain("Do not create it again");
  });

  it("prevents a duplicate submission: two quick clicks make ONE call, and the success view has no submit button", async () => {
    let finish: (r: ToolResultLike) => void = () => undefined;
    const { host, callServerTool } = fakeHost(() => new Promise<ToolResultLike>((resolve) => (finish = resolve)));
    const view = render(<OrderForm state={form({ customer_id: 7, product_id: 1, quantity: 2 })} host={host} />);
    const button = submitButton(view);
    await click(button);
    await click(button);
    expect(callServerTool).toHaveBeenCalledTimes(1);
    expect(submitButton(view).disabled).toBe(true);
    expect(submitButton(view).textContent).toBe("Creating order…");
    finish({ structuredContent: created });
    await settle();
    expect(submitButton(view)).toBeNull();
    expect(callServerTool).toHaveBeenCalledTimes(1);
  });

  it("a refused order (tool error) is shown, nothing is claimed, and the user can retry", async () => {
    let answer: ToolResultLike = { isError: true, content: [{ type: "text", text: "No customer with id 7 was found." }] };
    const { host, callServerTool } = fakeHost(async () => answer);
    const view = render(<OrderForm state={form({ customer_id: 7, product_id: 1, quantity: 2 })} host={host} />);
    await click(submitButton(view));
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toContain("The order was not created: No customer with id 7 was found.");
    expect(view.textContent).not.toContain("Order created");
    answer = { structuredContent: created };
    await click(submitButton(view));
    await settle();
    expect(callServerTool).toHaveBeenCalledTimes(2);
    expect(view.textContent).toContain("Order created");
  });

  it("a host failure (thrown error) or a malformed answer is shown as not created", async () => {
    const { host } = fakeHost(async () => {
      throw new Error("Host does not support tool calls");
    });
    const view = render(<OrderForm state={form({ customer_id: 7, product_id: 1, quantity: 2 })} host={host} />);
    await click(submitButton(view));
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toContain("Host does not support tool calls");
    cleanup();
    const bad = fakeHost(async () => ({ structuredContent: { order_id: 5 } }));
    const view2 = render(<OrderForm state={form({ customer_id: 7, product_id: 1, quantity: 2 })} host={bad.host} />);
    await click(submitButton(view2));
    await settle();
    expect(view2.querySelector('[role="alert"]')?.textContent).toContain("not in the expected format");
  });

  it("an invalid form payload or an empty catalog does not crash", () => {
    const { host } = fakeHost();
    const bad = render(<OrderForm state={resultState({ customers: "x" })} host={host} />);
    expect(bad.querySelector('[role="alert"]')).not.toBeNull();
    cleanup();
    const empty = render(<OrderForm state={resultState({ customers: [], products, prefill: { customer_id: null, product_id: null, quantity: null }, truncated: false })} host={host} />);
    expect(empty.textContent).toContain("no customers yet");
  });

  it("Enter in the quantity field submits too (no form submission needed in a sandbox without allow-forms)", async () => {
    const { host, callServerTool } = fakeHost(async () => ({ structuredContent: created }));
    const view = render(<OrderForm state={form({ customer_id: 7, product_id: 1, quantity: 2 })} host={host} />);
    const input = view.querySelector("input") as HTMLInputElement;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await settle();
    expect(callServerTool).toHaveBeenCalledTimes(1);
    expect(view.querySelector('button[type="submit"]')).toBeNull();
  });

  it("Start another order resets the form for a NEW, separate submit", async () => {
    const { host, callServerTool } = fakeHost(async () => ({ structuredContent: created }));
    const view = render(<OrderForm state={form({ customer_id: 7, product_id: 1, quantity: 2 })} host={host} />);
    await click(submitButton(view));
    await settle();
    await click(Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Start another order"));
    expect(submitButton(view).disabled).toBe(false);
    expect(callServerTool).toHaveBeenCalledTimes(1);
  });
});
