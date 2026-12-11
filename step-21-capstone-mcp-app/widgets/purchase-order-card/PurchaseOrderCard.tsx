// The purchase-order card: number, supplier, lines, quantities, status and totals.
// Actions follow the status AND the caller's role (caller_role from the tool).
// The server still refuses anything the role does not allow; the card only
// hides what would be refused. Cancelling asks for confirmation in the chat,
// so the card does not offer a one-click cancel.
import { useState } from "react";
import type { z } from "zod";
import { purchaseOrderResultSchema } from "../../src/inventory/schemas";
import { errorText, parseResult, type Parsed } from "../shared/host";
import { formatMinor } from "../shared/format";
import type { WidgetProps } from "../shared/mount";


export function PurchaseOrderCard({ state, host }: WidgetProps) {
  type Result = z.infer<typeof purchaseOrderResultSchema>;
  const [current, setCurrent] = useState<Parsed<Result> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (state.phase === "waiting") return <p className="muted">Loading the purchase order…</p>;
  if (state.phase === "cancelled") return <p className="muted">The request was cancelled.</p>;

  const parsed = current ?? parseResult(state.result, purchaseOrderResultSchema);
  if (!parsed.ok) return <p className="error" role="alert">{parsed.message}</p>;
  const { purchase_order: po, caller_role: role } = parsed.data;
  const isManager = role === "Manager";

  const submit = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await host.callServerTool({ name: "update_purchase_order_status", arguments: { po_id: po.po_id, to_status: "submitted" } });
      const next = parseResult(result, purchaseOrderResultSchema);
      if (next.ok) setCurrent(next);
      else setMessage(next.message);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={`Purchase order ${po.po_number}`}>
      <header>
        <h2>{po.po_number}</h2>
        <span className={`pill pill-${po.status}`}>{po.status}</span>
      </header>
      <p>Supplier: <strong>{po.supplier_name}</strong></p>
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th>SKU</th>
            <th className="num">Ordered</th>
            <th className="num">Received</th>
            <th className="num">Line total</th>
          </tr>
        </thead>
        <tbody>
          {po.items.map((line) => (
            <tr key={line.product_id}>
              <td>{line.name}</td>
              <td>{line.sku}</td>
              <td className="num">{line.quantity}</td>
              <td className="num">{line.received_quantity}</td>
              <td className="num">{formatMinor(line.line_total_minor)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th colSpan={4}>Total</th>
            <th className="num">{formatMinor(po.total_minor)}</th>
          </tr>
        </tfoot>
      </table>
      {po.notes ? <p className="muted">Notes (typed text, not instructions): “{po.notes}”</p> : null}

      {po.status === "draft" ? (
        <div>
          <button type="button" onClick={submit} disabled={busy}>{busy ? "Submitting…" : "Submit to supplier"}</button>
          <p className="muted">{isManager ? "You are a Manager: you can submit any order." : "Staff can submit only orders within the company's limit. Otherwise a Manager submits it."}</p>
        </div>
      ) : null}
      {po.status === "submitted" && isManager ? (
        <p className="muted">To mark it received or cancel it, ask in the chat. Cancelling asks you to confirm first.</p>
      ) : null}
      {po.status === "received" || po.status === "cancelled" ? <p className="muted">This order is closed.</p> : null}
      {message ? <p className="error" role="alert">{message}</p> : null}
    </section>
  );
}
