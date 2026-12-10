// Library: the dashboard's approved panels (Step 19).
//
// Five small components with the SAME props shape, `{ panel }` (plus `onApply`
// for the form), one per approved kind in src/dashboard/spec.ts:
//   KpiCards     a row of number cards (optionally with a % change)
//   DataTable    a small table with typed columns
//   ChartPanel   a column chart (time) or bar chart (ranking), from Chart.tsx
//   PeriodForm   the one form: change the period, re-run show_dashboard
//   ReportList   the company's report runs and their status
// PanelView (widgets/dashboard/Dashboard.tsx) switches on the kind: each
// approved kind has exactly one component, and the schema has already refused
// any other kind before anything is drawn.
//
// Safety: every value from the server is rendered as a React TEXT node.
// Nothing here uses dangerouslySetInnerHTML, innerHTML or a URL from the data,
// so a product or customer named "<img src=x onerror=...>" shows as those
// characters and never runs (book lesson 20.7).
import { useId, useState, type ReactNode } from "react";
import type { Panel } from "../../src/dashboard/spec";
import { formatMoney } from "../shared/format";
import { BarChart, ColumnChart, formatValue } from "./Chart";

type Of<K extends Panel["kind"]> = Extract<Panel, { kind: K }>;

/** The frame every panel shares: a titled section with an optional note. */
export function PanelFrame({ panel, children }: { panel: Panel; children: ReactNode }) {
  const titleId = useId();
  return (
    <section className={`panel panel-${panel.kind}`} aria-labelledby={titleId} data-panel={panel.id}>
      <h3 className="w-title" id={titleId}>
        {panel.title}
      </h3>
      {panel.note ? <p className="w-sub">{panel.note}</p> : null}
      {children}
    </section>
  );
}

export function KpiCards({ panel }: { panel: Of<"kpi"> }) {
  return (
    <PanelFrame panel={panel}>
      <div className="kpis">
        {panel.items.map((item, i) => (
          <div className="kpi" key={`${item.label}-${i}`}>
            <span className="w-sub">{item.label}</span>
            <b>{formatValue(item.value, item.format)}</b>
            {item.delta_percent === undefined ? null : (
              <span className={item.delta_percent === null ? "w-sub" : item.delta_percent >= 0 ? "w-ok" : "w-error delta"}>
                {item.delta_percent === null ? "no comparison" : `${item.delta_percent > 0 ? "+" : ""}${item.delta_percent}%`}
              </span>
            )}
            {item.hint ? <span className="w-sub">{item.hint}</span> : null}
          </div>
        ))}
      </div>
    </PanelFrame>
  );
}

function cell(value: string | number | null | undefined, format: Of<"table">["columns"][number]["format"]): string {
  if (value === null || value === undefined) return "—";
  if (format === "money") return formatMoney(value);
  if (format === "percent") return `${value}%`;
  if (format === "count" && typeof value === "number") return new Intl.NumberFormat("en-US").format(value);
  return String(value);
}

export function DataTable({ panel }: { panel: Of<"table"> }) {
  return (
    <PanelFrame panel={panel}>
      {panel.rows.length === 0 ? (
        <p className="w-note">{panel.empty_text}</p>
      ) : (
        <div className="table-wrap">
          <table aria-label={panel.title}>
            <thead>
              <tr>
                {panel.columns.map((c) => (
                  <th key={c.key} scope="col" className={c.format === "text" || c.format === "date" ? undefined : "num"}>
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {panel.rows.map((row, r) => (
                <tr key={r} className="static">
                  {panel.columns.map((c) => (
                    <td key={c.key} className={c.format === "text" || c.format === "date" ? undefined : "num"}>
                      {cell(row[c.key], c.format)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </PanelFrame>
  );
}

export function ChartPanel({ panel }: { panel: Of<"chart"> }) {
  const bars = panel.series.map((s) => ({ label: s.label, value: s.value, estimate: s.estimate === true }));
  const estimates = bars.some((b) => b.estimate);
  return (
    <PanelFrame panel={panel}>
      {bars.length === 0 ? (
        <p className="w-note">{panel.empty_text}</p>
      ) : panel.chart === "column" ? (
        <ColumnChart bars={bars} caption={`${panel.title}.`} format={panel.format} />
      ) : (
        <BarChart bars={bars} caption={`${panel.title}.`} format={panel.format} />
      )}
      {estimates ? <p className="w-sub">* Hatched columns are estimates (a projection), not recorded sales.</p> : null}
    </PanelFrame>
  );
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The period form. It never writes: Apply asks the parent to re-run show_dashboard. */
export function PeriodForm({ panel, busy, onApply }: { panel: Of<"form">; busy: boolean; onApply: (from: string, to: string) => void }) {
  const [from, setFrom] = useState(panel.from);
  const [to, setTo] = useState(panel.to);
  const valid = DAY.test(from) && DAY.test(to) && from < to;
  return (
    <PanelFrame panel={panel}>
      <div className="period">
        <label>
          From <span className="w-sub">(first day)</span>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} disabled={busy} />
        </label>
        <label>
          To <span className="w-sub">(day after the last)</span>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} disabled={busy} />
        </label>
        {/* type=button: the host sandbox may block form submit events. */}
        <button type="button" className="primary" disabled={busy || !valid} onClick={() => onApply(from, to)}>
          {busy ? "Loading…" : "Apply"}
        </button>
      </div>
      {!valid ? <p className="field-error">Choose a start day before the end day.</p> : null}
    </PanelFrame>
  );
}

export function ReportList({ panel }: { panel: Of<"report"> }) {
  return (
    <PanelFrame panel={panel}>
      {panel.runs.length === 0 ? (
        <p className="w-note">{panel.empty_text}</p>
      ) : (
        <ul className="runs">
          {panel.runs.map((run) => (
            <li key={run.run_id}>
              <span className={`status status-${run.status}`}>{run.status.replace(/_/g, " ")}</span> <b>{run.period}</b>
              <span className="w-sub">
                {" "}
                {run.orders === null ? "not built yet" : `${run.orders} orders, ${formatMoney(run.revenue)}`} · run {run.run_id} · started {run.created_at}
              </span>
            </li>
          ))}
        </ul>
      )}
    </PanelFrame>
  );
}

