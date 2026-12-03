// TaskStatus: shows one sales report task (Step 14).
//
// It renders the result of generate_sales_report or get_report_status:
// - a get_report_status view (also the `result` a completed MCP task carries):
//   shown directly;
// - a plain generate_sales_report result with a run_id (clients without Tasks):
//   the widget asks get_report_status for the real view;
// - needs_confirmation (a long range, clients without Tasks): shows the size and
//   lets the USER confirm with a button, which calls generate_sales_report again
//   with confirm_large_range: true. Nothing starts without that click.
//
// While the report is still working, it re-reads get_report_status every few
// seconds, at most MAX_POLLS times, then offers a Refresh button. Every value
// shown comes from the server's checked answer (the same Zod schemas the tools
// declare); progress is pages and orders actually read, never a percentage.
// The Cancel button calls cancel_sales_report, which the server allows only for
// the requester or an admin.
// After a Build or an accepted Cancel click, the widget tells the model the run
// id and the status it just read (updateModelContext, silent), because the model
// does not see clicks and its last answer would otherwise be stale.
import { useEffect, useRef, useState } from "react";
import { generateReportOutputSchema, reportStatusOutputSchema, type ReportStatusOut } from "../../src/reports/view-schemas";
import { formatMoney, formatMonth } from "../shared/format";
import { errorText, parseResult, type ToolResultLike, type WidgetHost } from "../shared/host";
import type { WidgetProps } from "../shared/mount";

export const POLL_MS = 3000;
export const MAX_POLLS = 40;

type Generated = {
  run_id: string | null;
  from_month: string;
  to_month: string;
  months: number;
  status: string;
  orders_in_range: number | null;
};

/** What a result is: a report view, a started run to look up, a size to confirm, or an error. */
export type Classified =
  | { kind: "view"; view: ReportStatusOut }
  | { kind: "started"; runId: string }
  | { kind: "confirm"; generated: Generated }
  | { kind: "error"; message: string };

export function classify(result: ToolResultLike): Classified {
  const asView = parseResult(result, reportStatusOutputSchema);
  if (asView.ok) return { kind: "view", view: asView.data };
  const asGenerated = parseResult(result, generateReportOutputSchema);
  if (asGenerated.ok) {
    const g = asGenerated.data;
    if (g.status === "needs_confirmation") return { kind: "confirm", generated: g };
    if (g.run_id) return { kind: "started", runId: g.run_id };
  }
  return { kind: "error", message: asView.ok ? "" : asView.message };
}

/** A task that may still change (so the widget keeps reading it). */
export const isOpen = (view: ReportStatusOut): boolean => view.task_status === "working" || view.task_status === "input_required";

const TASK_LABEL: Record<ReportStatusOut["task_status"], string> = {
  working: "Working",
  input_required: "Needs your confirmation",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function progressText(view: ReportStatusOut): string {
  if (view.task_status === "input_required" && view.confirmation) {
    return `Waiting for your answer: ${view.confirmation.orders_in_range} orders over ${view.confirmation.months} months.`;
  }
  if (view.stage === "queued") return "Queued: the report is starting.";
  return `${view.pages_read} page(s) and ${view.orders_counted} order(s) read.`;
}

/**
 * The note the widget gives the model after the USER acts in it. A button click
 * happens outside the chat, so without this note the model's last answer (for
 * example "the report has not been started") goes stale. The status comes from
 * the server's checked get_report_status view, never from the widget's guess.
 */
export function modelContextText(action: "started" | "cancel", runId: string, view: ReportStatusOut | null): string {
  const what =
    action === "started"
      ? `The user clicked "Build this report" in the report widget and confirmed the large range, so a sales report was started with run_id ${runId}.`
      : `The user clicked "Cancel report" in the report widget for run_id ${runId}.`;
  if (!view) return `${what} Its status could not be read yet: call get_report_status with run_id ${runId} before describing it.`;
  const range = `${view.from_month} to ${view.to_month} (${view.months} months)`;
  const reason = view.reason ? ` Reason: ${view.reason}` : "";
  return (
    `${what} Range: ${range}. Current status: ${view.status} (task status ${view.task_status}), ` +
    `${view.pages_read} page(s) and ${view.orders_counted} order(s) read.${reason} ` +
    `Use get_report_status with run_id ${runId} for later updates; do not start this report again.`
  );
}

type Props = WidgetProps & { pollMs?: number; maxPolls?: number };

export function TaskStatus({ state, host, pollMs = POLL_MS, maxPolls = MAX_POLLS }: Props) {
  if (state.phase === "waiting") return <p className="w w-note" role="status">Starting the report…</p>;
  if (state.phase === "cancelled") return <p className="w w-note">The request was cancelled.</p>;
  return <TaskView result={state.result} host={host} pollMs={pollMs} maxPolls={maxPolls} />;
}

function TaskView({ result, host, pollMs, maxPolls }: { result: ToolResultLike; host: WidgetHost; pollMs: number; maxPolls: number }) {
  const first = classify(result);
  const [view, setView] = useState<ReportStatusOut | null>(first.kind === "view" ? first.view : null);
  const [confirmState, setConfirmState] = useState<Generated | null>(first.kind === "confirm" ? first.generated : null);
  const [error, setError] = useState<string | null>(first.kind === "error" ? first.message : null);
  const [busy, setBusy] = useState(false);
  const [polls, setPolls] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Reads the real view; returns it (or null when it could not be read). */
  async function load(runId: string): Promise<ReportStatusOut | null> {
    try {
      const next = parseResult(await host.callServerTool({ name: "get_report_status", arguments: { run_id: runId } }), reportStatusOutputSchema);
      if (!alive.current) return null;
      if (next.ok) {
        setView(next.data);
        setError(null);
        return next.data;
      }
      setError(next.message);
    } catch (e) {
      if (alive.current) setError(errorText(e));
    }
    return null;
  }

  /** Tells the model what the user did here. Optional host feature: a host without it, or a failure, never breaks the widget. */
  function tellModel(text: string): void {
    try {
      void host.updateModelContext({ content: [{ type: "text", text }] }).catch(() => undefined);
    } catch {
      // The host has no updateModelContext: nothing to do.
    }
  }

  // A plain generate result carries only the run id: read the real view once.
  useEffect(() => {
    if (first.kind === "started") void load(first.runId);
  }, [result]);

  // Keep reading while the task is open, at most maxPolls times.
  useEffect(() => {
    if (!view || !isOpen(view) || polls >= maxPolls) return;
    const timer = setTimeout(() => {
      setPolls((n) => n + 1);
      void load(view.run_id);
    }, pollMs);
    return () => clearTimeout(timer);
  }, [view, polls]);

  async function confirmLarge(): Promise<void> {
    if (!confirmState || busy) return;
    setBusy(true);
    try {
      const answer = await host.callServerTool({
        name: "generate_sales_report",
        arguments: { from_month: confirmState.from_month, to_month: confirmState.to_month, confirm_large_range: true },
      });
      const next = classify(answer);
      if (next.kind === "started") {
        setConfirmState(null);
        tellModel(modelContextText("started", next.runId, await load(next.runId)));
      } else if (next.kind === "view") {
        setConfirmState(null);
        setView(next.view);
        tellModel(modelContextText("started", next.view.run_id, next.view));
      } else setError(next.kind === "error" ? next.message : "The report could not be started.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function cancel(): Promise<void> {
    if (!view || busy) return;
    setBusy(true);
    try {
      const answer = await host.callServerTool({ name: "cancel_sales_report", arguments: { run_id: view.run_id } });
      const after = await load(view.run_id);
      // Only a cancel the server accepted changes what the model should know.
      if (!answer.isError) tellModel(modelContextText("cancel", view.run_id, after));
      // After the reload, so the server's refusal (for example 403) stays visible.
      if (answer.isError) setError(textOf(answer) || "The report could not be cancelled.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (confirmState) {
    return (
      <div className="w">
        <h2 className="w-title">Confirm a large report</h2>
        <p>
          {formatMonth(confirmState.from_month)} to {formatMonth(confirmState.to_month)} is {confirmState.months} months
          {confirmState.orders_in_range !== null ? ` and holds ${confirmState.orders_in_range} orders` : ""}. Nothing has started yet.
        </p>
        <div className="actions">
          <button type="button" disabled={busy} onClick={confirmLarge}>
            Build this report
          </button>
        </div>
        {error ? <p className="w-error" role="alert">{error}</p> : null}
      </div>
    );
  }

  if (!view) {
    return error ? <p className="w w-error" role="alert">{error}</p> : <p className="w w-note" role="status">Loading the report…</p>;
  }

  const range = view.year !== null ? String(view.year) : `${formatMonth(view.from_month)} – ${formatMonth(view.to_month)}`;
  return (
    <div className="w">
      <div className="w-head">
        <h2 className="w-title">Sales report {range}</h2>
        <span className="w-sub" data-testid="task-status">
          {TASK_LABEL[view.task_status]}
        </span>
      </div>
      <p className="w-sub">
        Task id <code>{view.run_id}</code> · report {view.status.replace(/_/g, " ")} · {view.months} month(s)
      </p>
      <p role="status" data-testid="progress">
        {progressText(view)}
      </p>
      {view.confirmation ? (
        <p className="w-sub" data-testid="confirmation">
          Confirmation: {view.confirmation.orders_in_range} orders over {view.confirmation.months} months,{" "}
          {view.confirmation.answered ? "answered" : "not answered yet"}.
        </p>
      ) : null}
      {view.task_status === "failed" || view.task_status === "cancelled" ? (
        <p className="w-error" role="alert">
          {view.task_status === "failed" ? "The report failed." : "The report was cancelled."} {view.reason ?? view.error ?? ""}
        </p>
      ) : null}
      {view.task_status === "completed" && view.status === "awaiting_approval" ? (
        <p className="w-ok">Built. An admin of your company can now approve it for publishing.</p>
      ) : null}
      {view.summary ? <Summary summary={view.summary} /> : null}
      <div className="actions">
        {isOpen(view) ? (
          <button type="button" disabled={busy} onClick={cancel}>
            Cancel report
          </button>
        ) : null}
        {isOpen(view) && polls >= maxPolls ? (
          <button type="button" disabled={busy} onClick={() => setPolls(0)}>
            Refresh
          </button>
        ) : null}
      </div>
      {error ? <p className="w-error" role="alert">{error}</p> : null}
    </div>
  );
}

function textOf(result: ToolResultLike): string {
  const block = (result.content ?? []).find((b) => (b as { type?: unknown })?.type === "text") as { text?: string } | undefined;
  return block?.text ?? "";
}

function Summary({ summary }: { summary: NonNullable<ReportStatusOut["summary"]> }) {
  return (
    <>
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
      <div className="table-wrap">
        <table>
          <caption className="sr-only">Sales by month</caption>
          <thead>
            <tr>
              <th scope="col">Month</th>
              <th scope="col">Orders</th>
              <th scope="col">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {summary.monthly.map((m) => (
              <tr key={m.period}>
                <td>{formatMonth(m.period)}</td>
                <td>{m.orders}</td>
                <td>{formatMoney(m.revenue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="w-sub">
        Top products: {summary.top_products.slice(0, 3).map((p) => p.name).join(", ") || "none"} · Top customers:{" "}
        {summary.top_customers.slice(0, 3).map((c) => c.name).join(", ") || "none"}
      </p>
    </>
  );
}
