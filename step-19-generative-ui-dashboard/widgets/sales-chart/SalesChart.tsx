// SalesChart: shows the result of get_sales_summary as a bar chart.
// Step 19: the two charts now come from the shared widget library
// (widgets/library/Chart.tsx), the same parts the dashboard composes.
//
// - Only real values from the tool result are drawn (checked with the
//   server's salesSummaryOutputSchema). A revenue that is not a valid number
//   is drawn as 0 and listed as "not shown", never invented.
// - Months and quarters are drawn as columns in date order (a trend);
//   products, categories and customers as horizontal bars ranked by revenue.
// - The Month / Product / Customer buttons call get_sales_summary again
//   through the host (callServerTool), with the same dates, so the switch is
//   scoped to the user's company exactly like the model's own call.
// - The chart is an <svg role="img"> with a text label, plus a data table
//   for screen readers and anyone who wants the exact numbers.
import { useEffect, useState } from "react";
import { SUMMARY_GROUPS, salesSummaryOutputSchema } from "../../src/order-schemas";
import { BarChart, ColumnChart, type Bar as ChartBar } from "../library/Chart";
import { formatMoney, formatMonth, toAmount } from "../shared/format";
import { errorText, parseResult, type ToolResultLike, type WidgetHost } from "../shared/host";
import type { WidgetProps } from "../shared/mount";

type Group = (typeof SUMMARY_GROUPS)[number];
type Summary = {
  group_by: Group;
  from: string;
  to: string;
  rows: { key: string; id: number | null; orders: number; units: number; revenue: string }[];
  totals: { orders: number; units: number; revenue: string };
};
export type Bar = ChartBar & { valid: boolean; orders: number; units: number };

export function toBars(summary: Summary): Bar[] {
  return summary.rows.map((row) => {
    const value = toAmount(row.revenue);
    return {
      label: summary.group_by === "month" ? formatMonth(row.key) : row.key,
      value: value !== null && value >= 0 ? value : 0,
      valid: value !== null && value >= 0,
      orders: row.orders,
      units: row.units,
      detail: `${row.orders} orders, ${row.units} units`,
    };
  });
}

const GROUP_LABEL: Record<Group, string> = { month: "Month", quarter: "Quarter", product: "Product", category: "Category", customer: "Customer" };

export function SalesChart({ state, host }: WidgetProps) {
  if (state.phase === "waiting") return <p className="w w-note" role="status">Loading sales…</p>;
  if (state.phase === "cancelled") return <p className="w w-note">The request was cancelled.</p>;
  return <SalesView result={state.result} input={state.input} host={host} />;
}

function SalesView({ result, input, host }: { result: ToolResultLike; input?: Record<string, unknown>; host: WidgetHost }) {
  const parsed = parseResult(result, salesSummaryOutputSchema);
  const [summary, setSummary] = useState<Summary | null>(parsed.ok ? parsed.data : null);
  const [loading, setLoading] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);

  useEffect(() => {
    if (parsed.ok) setSummary(parsed.data);
  }, [result]);

  if (!parsed.ok) return <p className="w w-error" role="alert">{parsed.message}</p>;
  if (!summary) return null;

  async function regroup(group: Group): Promise<void> {
    if (!summary || loading || group === summary.group_by) return;
    setLoading(true);
    setSwitchError(null);
    try {
      const limit = typeof input?.limit === "number" ? input.limit : undefined;
      const next = await host.callServerTool({
        name: "get_sales_summary",
        arguments: { group_by: group, from: summary.from, to: summary.to, ...(limit ? { limit } : {}) },
      });
      const page = parseResult(next, salesSummaryOutputSchema);
      if (page.ok) setSummary(page.data);
      else setSwitchError(page.message);
    } catch (error) {
      setSwitchError(errorText(error));
    } finally {
      setLoading(false);
    }
  }

  const bars = toBars(summary);
  const invalid = bars.filter((b) => !b.valid).length;

  return (
    <div className="w">
      <div className="w-head">
        <h2 className="w-title">Sales by {GROUP_LABEL[summary.group_by].toLowerCase()}</h2>
        <div className="tabs" role="group" aria-label="Group sales by">
          {SUMMARY_GROUPS.map((group) => (
            <button key={group} type="button" aria-pressed={summary.group_by === group} disabled={loading} onClick={() => regroup(group)}>
              {GROUP_LABEL[group]}
            </button>
          ))}
        </div>
      </div>
      <p className="w-sub">
        {summary.from} up to (not including) {summary.to}
      </p>
      <div className="totals" aria-label="Totals">
        <span>
          <b>{formatMoney(summary.totals.revenue)}</b>
          <span className="w-sub">revenue</span>
        </span>
        <span>
          <b>{summary.totals.orders}</b>
          <span className="w-sub">orders</span>
        </span>
        <span>
          <b>{summary.totals.units}</b>
          <span className="w-sub">units</span>
        </span>
      </div>
      {bars.length === 0 ? (
        <p className="w-note">No sales in this period.</p>
      ) : summary.group_by === "month" || summary.group_by === "quarter" ? (
        <ColumnChart bars={bars} />
      ) : (
        <BarChart bars={bars} />
      )}
      {invalid > 0 ? <p className="w-sub">{invalid} value(s) were not valid numbers and are not shown.</p> : null}
      {switchError ? <p className="w-error" role="alert">{switchError}</p> : null}
      {bars.length > 0 ? (
        <details>
          <summary>Show the numbers</summary>
          <table aria-label="Sales data">
            <thead>
              <tr>
                <th scope="col">{GROUP_LABEL[summary.group_by]}</th>
                <th scope="col" className="num">Orders</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {summary.rows.map((row, i) => (
                <tr key={`${row.key}-${i}`}>
                  <td>{bars[i]?.label ?? row.key}</td>
                  <td className="num">{row.orders}</td>
                  <td className="num">{row.units}</td>
                  <td className="num">{formatMoney(row.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </div>
  );
}
