// OrdersTable: shows the result of list_orders as a table.
//
// - Data comes ONLY from list_orders results (the tool's structuredContent,
//   checked with the server's own listOrdersOutputSchema).
// - "Load more" calls list_orders again through the host (callServerTool)
//   with the same filters and the next_cursor. That call goes back through
//   /mcp with the user's token, so it is scoped to their company like any call.
// - Selecting a row tells the model which order the user is looking at, via
//   updateModelContext (silent; no chat bubble).
// - Every string is rendered as React text, never as HTML.
import { useEffect, useState, type KeyboardEvent } from "react";
import { listOrdersOutputSchema } from "../../src/order-schemas";
import { formatMoney } from "../shared/format";
import { errorText, parseResult, type ToolResultLike, type WidgetHost } from "../shared/host";
import type { WidgetProps } from "../shared/mount";

type Order = { order_id: string; order_date: string; customer_id: number; customer_name: string; lines: number; total: string };

/** The filters the model used, without the cursor, so "Load more" keeps them. */
export function filtersFrom(input: Record<string, unknown> | undefined): Record<string, unknown> {
  const { cursor: _cursor, ...rest } = input ?? {};
  return rest;
}

export function OrdersTable({ state, host }: WidgetProps) {
  if (state.phase === "waiting") return <p className="w w-note" role="status">Loading orders…</p>;
  if (state.phase === "cancelled") return <p className="w w-note">The request was cancelled.</p>;
  return <OrdersView result={state.result} input={state.input} host={host} />;
}

function OrdersView({ result, input, host }: { result: ToolResultLike; input?: Record<string, unknown>; host: WidgetHost }) {
  const parsed = parseResult(result, listOrdersOutputSchema);
  const [orders, setOrders] = useState<Order[]>(parsed.ok ? parsed.data.orders : []);
  const [cursor, setCursor] = useState<string | null>(parsed.ok ? parsed.data.next_cursor : null);
  const [loading, setLoading] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  // A new tool result (the host can send another one) replaces the table.
  useEffect(() => {
    if (parsed.ok) {
      setOrders(parsed.data.orders);
      setCursor(parsed.data.next_cursor);
    }
  }, [result]);

  if (!parsed.ok) return <p className="w w-error" role="alert">{parsed.message}</p>;
  if (orders.length === 0) return <p className="w w-note">No orders match.</p>;

  async function loadMore(): Promise<void> {
    if (!cursor || loading) return;
    setLoading(true);
    setMoreError(null);
    try {
      const next = await host.callServerTool({ name: "list_orders", arguments: { ...filtersFrom(input), cursor } });
      const page = parseResult(next, listOrdersOutputSchema);
      if (!page.ok) {
        setMoreError(page.message);
      } else {
        setOrders((current) => [...current, ...page.data.orders]);
        setCursor(page.data.next_cursor);
      }
    } catch (error) {
      setMoreError(errorText(error));
    } finally {
      setLoading(false);
    }
  }

  function select(order: Order): void {
    setSelected(order.order_id);
    // Optional host feature: ignore a host that does not support it.
    host
      .updateModelContext({
        content: [{ type: "text", text: `The user selected order ${order.order_id} (${order.order_date}, customer #${order.customer_id}, total ${order.total}) in the orders table.` }],
      })
      .catch(() => undefined);
  }

  const onKey = (event: KeyboardEvent<HTMLTableRowElement>, order: Order): void => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select(order);
    }
  };

  return (
    <div className="w">
      <div className="w-head">
        <h2 className="w-title">Orders</h2>
        <span className="w-sub">Newest first · amounts in PKR</span>
      </div>
      <div className="table-wrap">
        <table aria-label="Orders">
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">Lines</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr
                key={order.order_id}
                tabIndex={0}
                aria-selected={selected === order.order_id}
                onClick={() => select(order)}
                onKeyDown={(event) => onKey(event, order)}
              >
                <td>{order.order_id}</td>
                <td>{order.order_date}</td>
                <td>
                  {order.customer_name} <span className="w-sub">#{order.customer_id}</span>
                </td>
                <td className="num">{order.lines}</td>
                <td className="num">{formatMoney(order.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="w-foot">
        <span className="w-sub" role="status">
          {orders.length} order(s) shown{cursor ? "" : " · end of list"}
        </span>
        {cursor ? (
          <button type="button" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : null}
      </div>
      {moreError ? <p className="w-error" role="alert">{moreError}</p> : null}
    </div>
  );
}
