// The KPI dashboard: totals, low and out-of-stock counts, inventory value (only
// where costs are known), open purchase orders and the latest stock movements.
import { kpiOutputSchema } from "../../src/inventory/schemas";
import { parseResult } from "../shared/host";
import { formatMinor } from "../shared/format";
import type { WidgetProps } from "../shared/mount";


export function KpiDashboard({ state }: WidgetProps) {
  if (state.phase === "waiting") return <p className="muted">Loading the KPIs…</p>;
  if (state.phase === "cancelled") return <p className="muted">The request was cancelled.</p>;
  const parsed = parseResult(state.result, kpiOutputSchema);
  if (!parsed.ok) return <p className="error" role="alert">{parsed.message}</p>;
  const k = parsed.data;

  return (
    <section aria-label="Inventory KPIs">
      <div className="kpis">
        <Kpi label="Products" value={k.total_products} />
        <Kpi label="Low stock" value={k.low_stock_items} tone="low" />
        <Kpi label="Out of stock" value={k.out_of_stock_items} tone="out" />
        <Kpi label="Open purchase orders" value={k.open_purchase_orders} />
        <Kpi label="Inventory value" value={k.inventory_value_minor === null ? "Not known" : formatMinor(k.inventory_value_minor)} note={k.products_without_cost > 0 ? `${k.products_without_cost} product(s) have no unit cost` : undefined} />
      </div>
      <h3>Recent stock movements</h3>
      {k.recent_movements.length === 0 ? (
        <p className="muted">No stock movements yet.</p>
      ) : (
        <ul className="movements">
          {k.recent_movements.map((m, index) => (
            <li key={`${m.created_at}-${index}`}>{m.product_sku}: {m.quantity_change > 0 ? `+${m.quantity_change}` : m.quantity_change} ({m.reason.replace("_", " ")})</li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Kpi({ label, value, tone, note }: { label: string; value: string | number; tone?: "low" | "out"; note?: string }) {
  return (
    <div className={`kpi${tone ? ` kpi-${tone}` : ""}`}>
      <span className="kpi-label">{label}</span>
      <strong className="kpi-value">{value}</strong>
      {note ? <span className="muted">{note}</span> : null}
    </div>
  );
}
