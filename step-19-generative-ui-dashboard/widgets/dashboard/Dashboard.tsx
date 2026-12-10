// Dashboard: the Step 19 generative-UI widget (result of show_dashboard).
//
// The model chose the intents; the SERVER built the panels and validated them
// with dashboardSchema. This widget validates the result AGAIN with the very
// same schema (parseResult), so a payload with an unknown panel kind, an extra
// field or a wrong type is refused as a whole and only an error line is shown.
// Then it draws each panel with its library component, in the server's order.
//
// The period form calls show_dashboard again THROUGH THE HOST (callServerTool),
// with the same intents and the new dates only. It never sends a company,
// user or role: the server takes those from the user's token, so a widget
// cannot widen what it sees (book lesson 20.4).
import { useEffect, useState } from "react";
import { INTENT_SOURCE, dashboardSchema, type Dashboard as Spec, type Panel } from "../../src/dashboard/spec";
import { errorText, parseResult, type ToolResultLike, type WidgetHost } from "../shared/host";
import type { WidgetProps } from "../shared/mount";
import { ChartPanel, DataTable, KpiCards, PeriodForm, ReportList } from "../library/panels";

const SOURCE_LABEL = {
  neon: "sales database",
  durable_object: "your personal draft",
  neon_queue_import: "import records",
  neon_workflow_report: "report runs",
} as const;

export function Dashboard({ state, host }: WidgetProps) {
  if (state.phase === "waiting") return <p className="w w-note" role="status">Building your dashboard…</p>;
  if (state.phase === "cancelled") return <p className="w w-note">The request was cancelled.</p>;
  return <DashboardView result={state.result} host={host} />;
}

function DashboardView({ result, host }: { result: ToolResultLike; host: WidgetHost }) {
  const parsed = parseResult(result, dashboardSchema);
  const [spec, setSpec] = useState<Spec | null>(parsed.ok ? parsed.data : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (parsed.ok) setSpec(parsed.data);
  }, [result]);

  if (!parsed.ok) return <p className="w w-error" role="alert">{parsed.message}</p>;
  if (!spec) return null;

  async function applyPeriod(from: string, to: string): Promise<void> {
    if (!spec || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Only the intents and dates. Never an id: the server decides the company.
      const next = await host.callServerTool({ name: "show_dashboard", arguments: { intents: spec.intents, from, to } });
      const page = parseResult(next, dashboardSchema);
      if (page.ok) setSpec(page.data);
      else setError(page.message);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const sources = [...new Set(spec.intents.map((i) => SOURCE_LABEL[INTENT_SOURCE[i]]))];
  return (
    <div className="w dash">
      <div className="w-head">
        <h2 className="w-title">Dashboard</h2>
        <span className="w-sub">
          {spec.from} up to (not including) {spec.to} · {spec.currency}
        </span>
      </div>
      {spec.data_range ? (
        <p className="w-note" role="status">
          No sales in this period.{" "}
          {spec.data_range.orders > 0
            ? `Your orders run from ${spec.data_range.first_order_date} to ${spec.data_range.last_order_date}.`
            : "Your company has no orders yet."}
        </p>
      ) : null}
      <div className="panels">
        {spec.panels.map((panel) => (
          <PanelView key={panel.id} panel={panel} busy={busy} onApply={applyPeriod} />
        ))}
      </div>
      {error ? <p className="w-error" role="alert">{error}</p> : null}
      <p className="w-sub">Data from: {sources.join(", ")}. Totals are computed by the server for your company only.</p>
    </div>
  );
}

/** The approved-kind switch: each kind has exactly one component. */
export function PanelView({ panel, busy, onApply }: { panel: Panel; busy: boolean; onApply: (from: string, to: string) => void }) {
  switch (panel.kind) {
    case "kpi":
      return <KpiCards panel={panel} />;
    case "table":
      return <DataTable panel={panel} />;
    case "chart":
      return <ChartPanel panel={panel} />;
    case "form":
      return <PeriodForm panel={panel} busy={busy} onApply={onApply} />;
    case "report":
      return <ReportList panel={panel} />;
  }
}
