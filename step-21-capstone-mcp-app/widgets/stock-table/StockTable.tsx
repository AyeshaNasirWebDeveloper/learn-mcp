// The stock table screen: product, SKU, on hand, reorder level, supplier and
// stock status. It shows the result of list_products or review_low_stock and
// filters the rows in place (no extra tool call).
import { useState } from "react";
import { z } from "zod";
import { productRowSchema } from "../../src/inventory/schemas";
import { parseResult } from "../shared/host";
import type { WidgetProps } from "../shared/mount";

const rowsSchema = z.object({ products: z.array(productRowSchema) });

export function StockTable({ state }: WidgetProps) {
  const [query, setQuery] = useState("");
  if (state.phase === "waiting") return <p className="muted">Loading the stock list…</p>;
  if (state.phase === "cancelled") return <p className="muted">The request was cancelled. Ask again to see the stock list.</p>;

  const parsed = parseResult(state.result, rowsSchema);
  if (!parsed.ok) return <p className="error" role="alert">{parsed.message}</p>;

  const needle = query.trim().toLowerCase();
  const rows = parsed.data.products.filter((p) => needle === "" || p.name.toLowerCase().includes(needle) || p.sku.toLowerCase().includes(needle));

  return (
    <section aria-label="Stock">
      <label className="field">
        <span>Filter this list</span>
        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Name or SKU" />
      </label>
      {parsed.data.products.length === 0 ? (
        <p className="muted">No products match.</p>
      ) : rows.length === 0 ? (
        <p className="muted">No products match “{query}”.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Product</th>
              <th>SKU</th>
              <th className="num">On hand</th>
              <th className="num">Reorder at</th>
              <th>Supplier</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.product_id}>
                <td>{p.name}</td>
                <td>{p.sku}</td>
                <td className="num">{p.on_hand}{p.inbound > 0 ? ` (+${p.inbound} on order)` : ""}</td>
                <td className="num">{p.reorder_level}</td>
                <td>{p.supplier_name}</td>
                <td><span className={`pill pill-${p.stock_status}`}>{p.stock_status === "out" ? "Out" : p.stock_status === "low" ? "Low" : "OK"}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
