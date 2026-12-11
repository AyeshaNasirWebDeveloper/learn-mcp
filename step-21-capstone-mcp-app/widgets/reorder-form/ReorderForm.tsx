// The reorder form: pick a product (the supplier follows from the product, so
// the form never offers a supplier the company does not use), a quantity and
// notes. The first press reviews; only the second press creates a DRAFT order
// through the reorder_stock tool. Nothing is sent to a supplier here.
import { useState } from "react";
import { openReorderFormOutputSchema, purchaseOrderResultSchema } from "../../src/inventory/schemas";
import { errorText, parseResult } from "../shared/host";
import type { WidgetProps } from "../shared/mount";

export function ReorderForm({ state, host }: WidgetProps) {
  const [productId, setProductId] = useState<string>("");
  const [quantity, setQuantity] = useState<string>("");
  const [notes, setNotes] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);

  if (state.phase === "waiting") return <p className="muted">Opening the reorder form…</p>;
  if (state.phase === "cancelled") return <p className="muted">The form was closed before it loaded.</p>;

  const parsed = parseResult(state.result, openReorderFormOutputSchema);
  if (!parsed.ok) return <p className="error" role="alert">{parsed.message}</p>;
  const { products, truncated } = parsed.data;

  if (products.length === 0) return <p className="muted">No products yet, so there is nothing to reorder.</p>;

  // Start from the prefilled product once, without overwriting what the user picked.
  const selectedId = productId === "" && parsed.data.prefill_product_id !== null ? String(parsed.data.prefill_product_id) : productId;
  const product = products.find((p) => String(p.product_id) === selectedId);
  const qty = quantity === "" ? product?.reorder_quantity ?? 0 : Number(quantity);
  const valid = product !== undefined && Number.isInteger(qty) && qty >= 1 && qty <= 100000;

  const create = async () => {
    if (!product || !valid) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await host.callServerTool({
        name: "reorder_stock",
        arguments: { product_id: product.product_id, quantity: qty, notes },
      });
      const outcome = parseResult(result, purchaseOrderResultSchema);
      if (!outcome.ok) setMessage(outcome.message);
      else {
        setCreated(`${outcome.data.purchase_order.po_number} (draft) for ${qty} × ${product.sku}. It is not sent to the supplier yet.`);
        setReviewing(false);
      }
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Reorder form">
      {created ? <p className="success" role="status">Draft created: {created}</p> : null}
      <label className="field">
        <span>Product</span>
        <select value={selectedId} onChange={(event) => { setProductId(event.target.value); setReviewing(false); }}>
          <option value="">Choose a product</option>
          {products.map((p) => (
            <option key={p.product_id} value={String(p.product_id)}>{`${p.name} (${p.sku})`}</option>
          ))}
        </select>
      </label>
      {truncated ? <p className="muted">Only the first 200 products are listed.</p> : null}
      {product ? <p className="muted">Supplier: {product.supplier_name} (set by the product)</p> : null}
      <label className="field">
        <span>Quantity</span>
        <input type="number" min={1} max={100000} value={quantity === "" ? String(product?.reorder_quantity ?? "") : quantity}
          onChange={(event) => { setQuantity(event.target.value); setReviewing(false); }} />
      </label>
      <label className="field">
        <span>Notes (optional)</span>
        <textarea maxLength={1000} value={notes} onChange={(event) => setNotes(event.target.value)} />
      </label>
      {reviewing && product ? (
        <div className="review" role="region" aria-label="Review before creating">
          <p>Create a DRAFT order for <strong>{qty} × {product.name}</strong> from {product.supplier_name}? It is not sent to the supplier until a manager (or staff, within the limit) submits it.</p>
          <button type="button" onClick={create} disabled={busy || !valid}>{busy ? "Creating…" : "Confirm and create draft"}</button>{" "}
          <button type="button" onClick={() => setReviewing(false)} disabled={busy}>Back</button>
        </div>
      ) : (
        <button type="button" onClick={() => setReviewing(true)} disabled={!valid || busy}>Review draft</button>
      )}
      {message ? <p className="error" role="alert">{message}</p> : null}
    </section>
  );
}
