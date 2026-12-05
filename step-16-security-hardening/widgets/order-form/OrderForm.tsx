// OrderForm: the user picks a customer, a product and a quantity, and creates
// the order by pressing "Create order".
//
// Safety rules (creating an order is a consequential write):
// - Opening the form creates NOTHING. The form's data comes from
//   open_order_form, a read-only tool.
// - The order is created only by the user's explicit submit, which calls the
//   existing create_order tool through the host (app.callServerTool). That
//   request goes back through /mcp with the user's own token: the server
//   re-checks the token, the membership and the company, refuses any company
//   or user id in the arguments, and validates the input with Zod again.
// - The arguments contain only customer_id and items; never a company id.
// - One submit at a time: a ref blocks a second click before React re-renders,
//   and after success the form is locked until the user asks for a new order.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createOrderOutputSchema } from "../../src/order-schemas";
import { openOrderFormOutputSchema, type OpenOrderFormOutput } from "../../src/order-form-schemas";
import { formatMoney, toAmount } from "../shared/format";
import { errorText, parseResult, type ToolResultLike, type WidgetHost } from "../shared/host";
import type { WidgetProps } from "../shared/mount";
import { MAX_QUANTITY, validateOrder, type FormErrors, type FormValues } from "./validate";

type Created = { order_id: string; order_date: string; customer_name: string; total: string; lines: { product_name: string; quantity: number; unit_price: string }[] };
type Status = { kind: "editing" } | { kind: "submitting" } | { kind: "failed"; message: string } | { kind: "created"; order: Created };

export function OrderForm({ state, host }: WidgetProps) {
  if (state.phase === "waiting") return <p className="w w-note" role="status">Loading the order form…</p>;
  if (state.phase === "cancelled") return <p className="w w-note">The request was cancelled.</p>;
  return <FormView result={state.result} host={host} />;
}

function initialValues(data: OpenOrderFormOutput): FormValues {
  return {
    customerId: data.prefill.customer_id === null ? "" : String(data.prefill.customer_id),
    productId: data.prefill.product_id === null ? "" : String(data.prefill.product_id),
    quantity: data.prefill.quantity === null ? "1" : String(data.prefill.quantity),
  };
}

function FormView({ result, host }: { result: ToolResultLike; host: WidgetHost }) {
  const parsed = parseResult(result, openOrderFormOutputSchema);
  const data = parsed.ok ? parsed.data : null;
  const [values, setValues] = useState<FormValues>(data ? initialValues(data) : { customerId: "", productId: "", quantity: "1" });
  const [errors, setErrors] = useState<FormErrors>({});
  const [status, setStatus] = useState<Status>({ kind: "editing" });
  // Synchronous guard: true from the first click until the call settles.
  const inFlight = useRef(false);

  useEffect(() => {
    if (data && status.kind === "editing") setValues(initialValues(data));
  }, [result]);

  if (!data) return <p className="w w-error" role="alert">{parsed.ok ? "" : parsed.message}</p>;
  if (data.customers.length === 0 || data.products.length === 0) {
    return <p className="w w-note">Your company has no {data.customers.length === 0 ? "customers" : "products"} yet, so no order can be created.</p>;
  }

  const customer = data.customers.find((c) => String(c.customer_id) === values.customerId);
  const product = data.products.find((p) => String(p.product_id) === values.productId);
  const price = toAmount(product?.unit_price);
  const qty = Number(values.quantity);
  const estimate = price !== null && Number.isInteger(qty) && qty > 0 ? price * qty : null;
  const locked = status.kind === "submitting" || status.kind === "created";

  const change = (field: keyof FormValues, value: string): void => {
    setValues((v) => ({ ...v, [field]: value }));
    setErrors((e) => ({ ...e, [field]: undefined }));
    if (status.kind === "failed") setStatus({ kind: "editing" });
  };

  // Hosts render widgets in a sandboxed iframe that may NOT allow form
  // submission (no "allow-forms"); there the browser never fires a submit
  // event. So the button is a plain button that calls submit() itself, and
  // Enter in the quantity field does the same. (Found in the local preview,
  // whose iframe has sandbox="allow-scripts" only.)
  async function submit(event?: { preventDefault(): void }): Promise<void> {
    event?.preventDefault();
    if (inFlight.current || locked || !data) return;
    const checked = validateOrder(values, data.customers, data.products);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    inFlight.current = true;
    setStatus({ kind: "submitting" });
    try {
      const response = await host.callServerTool({ name: "create_order", arguments: checked.order });
      const created = parseResult(response, createOrderOutputSchema);
      if (!created.ok) {
        setStatus({ kind: "failed", message: created.message });
        return;
      }
      setStatus({ kind: "created", order: created.data });
      // Let the model know, silently, so it does not create the order again.
      host
        .updateModelContext({
          content: [{ type: "text", text: `The user created order ${created.data.order_id} with the order form (total ${created.data.total}). Do not create it again.` }],
        })
        .catch(() => undefined);
    } catch (error) {
      setStatus({ kind: "failed", message: errorText(error) });
    } finally {
      inFlight.current = false;
    }
  }

  function newOrder(): void {
    if (data) setValues(initialValues(data));
    setErrors({});
    setStatus({ kind: "editing" });
  }

  if (status.kind === "created") {
    const o = status.order;
    return (
      <div className="w">
        <div className="result" role="status">
          <p className="w-title w-ok">Order created</p>
          <p>
            Order <b>{o.order_id}</b> on {o.order_date} for {o.customer_name}
          </p>
          <ul>
            {o.lines.map((l, i) => (
              <li key={i}>
                {l.product_name} × {l.quantity} at {formatMoney(l.unit_price)}
              </li>
            ))}
          </ul>
          <p>
            Total: <b>{formatMoney(o.total)}</b>
          </p>
        </div>
        <div className="actions" style={{ marginTop: 8 }}>
          <button type="button" onClick={newOrder}>
            Start another order
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="w">
      <div className="w-head">
        <h2 className="w-title">New order</h2>
        <span className="w-sub">Nothing is created until you press Create order</span>
      </div>
      <form onSubmit={(e) => void submit(e)} noValidate aria-busy={status.kind === "submitting"}>
        <label>
          Customer
          <select value={values.customerId} disabled={locked} onChange={(e) => change("customerId", e.target.value)} aria-invalid={!!errors.customerId}>
            <option value="">Choose a customer…</option>
            {data.customers.map((c) => (
              <option key={c.customer_id} value={String(c.customer_id)}>
                {c.name} (#{c.customer_id})
              </option>
            ))}
          </select>
          {customer ? <span className="w-sub">{customer.city}</span> : null}
          {errors.customerId ? <span className="field-error">{errors.customerId}</span> : null}
        </label>
        <label>
          Product
          <select value={values.productId} disabled={locked} onChange={(e) => change("productId", e.target.value)} aria-invalid={!!errors.productId}>
            <option value="">Choose a product…</option>
            {data.products.map((p) => (
              <option key={p.product_id} value={String(p.product_id)}>
                {p.name} (#{p.product_id})
              </option>
            ))}
          </select>
          {product ? <span className="w-sub">Catalog price {formatMoney(product.unit_price)} per unit</span> : null}
          {errors.productId ? <span className="field-error">{errors.productId}</span> : null}
        </label>
        <label>
          Quantity
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_QUANTITY}
            step={1}
            value={values.quantity}
            disabled={locked}
            onChange={(e) => change("quantity", e.target.value)}
            onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
              if (e.key === "Enter") void submit(e);
            }}
            aria-invalid={!!errors.quantity}
          />
          {errors.quantity ? <span className="field-error">{errors.quantity}</span> : null}
        </label>
        {estimate !== null ? (
          <p className="summary">
            Estimated total {formatMoney(estimate)} <span className="w-sub">(the server uses the catalog price at the moment you submit)</span>
          </p>
        ) : null}
        {data.truncated ? <p className="w-sub">Only the first customers and products are listed.</p> : null}
        <div className="actions">
          <button type="button" className="primary" disabled={locked} onClick={() => void submit()} data-action="create-order">
            {status.kind === "submitting" ? "Creating order…" : "Create order"}
          </button>
          <span role="status" className="w-sub">
            {status.kind === "submitting" ? "Sending to the server…" : ""}
          </span>
        </div>
        {status.kind === "failed" ? (
          <p className="w-error" role="alert">
            The order was not created: {status.message}
          </p>
        ) : null}
      </form>
    </div>
  );
}
