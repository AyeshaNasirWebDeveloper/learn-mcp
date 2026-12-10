// Step 14: the TaskStatus widget, with a fake host. Every value it shows comes
// from the server's checked answer; it keeps reading while the task is open (at
// most maxPolls times), confirms a long range only on the user's click, and
// cancels through cancel_sales_report.
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { classify, isOpen, progressText, TaskStatus } from "../../widgets/task-status/TaskStatus";
import { cleanup, click, errorState, fakeHost, render, resultState, settle } from "./render";

const RUN = "rpt-0f8e2c4a-1b2c-4d3e-8f90-a1b2c3d4e5f6";

function view(fields: Record<string, unknown> = {}) {
  return {
    run_id: RUN,
    year: null,
    from_month: "2024-01",
    to_month: "2025-06",
    months: 18,
    status: "running",
    task_status: "working",
    finished: false,
    stage: "reading_orders",
    workflow_status: "running",
    pages_read: 2,
    orders_counted: 400,
    reason: null,
    error: null,
    requested_by_you: true,
    approved_at: null,
    published_at: null,
    created_at: "2026-12-03T10:00:00.000Z",
    confirmation: null,
    cancelled_at: null,
    summary: null,
    ...fields,
  };
}
const SUMMARY = {
  totals: { orders: 30, lines: 50, units: 90, revenue: 1200.5, pages: 1 },
  monthly: [
    { period: "2024-01", year: 2024, month: 1, orders: 30, units: 90, revenue: 1200.5 },
    { period: "2024-02", year: 2024, month: 2, orders: 0, units: 0, revenue: 0 },
  ],
  top_products: [{ product_id: 1, name: "Milk Powder", units: 90, revenue: 1200.5 }],
  products_sold: 1,
  top_customers: [{ customer_id: 7, name: "Ali Traders", orders: 30, revenue: 1200.5 }],
  customers_buying: 1,
};
const ok = (structuredContent: unknown) => ({ content: [{ type: "text", text: "ok" }], structuredContent });

/** Advances the poll timer by `ms` (fake: the widget uses setTimeout). */
async function wait(ms: number) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

afterEach(cleanup);

describe("classify", () => {
  it("tells a report view, a started run, a size to confirm and an error apart", () => {
    expect(classify(ok(view())).kind).toBe("view");
    expect(classify(ok({ run_id: RUN, from_month: "2024-01", to_month: "2024-02", months: 2, status: "running", orders_in_range: null, task: false }))).toEqual({ kind: "started", runId: RUN });
    expect(classify(ok({ run_id: null, from_month: "2024-01", to_month: "2025-06", months: 18, status: "needs_confirmation", orders_in_range: 900, task: false })).kind).toBe("confirm");
    expect(classify({ isError: true, content: [{ type: "text", text: "Forbidden" }] })).toEqual({ kind: "error", message: "Forbidden" });
    expect(classify(ok({ something: "else" })).kind).toBe("error");
  });
  it("open = working or input_required; progress is pages and orders, never a percentage", () => {
    expect(isOpen(view() as never)).toBe(true);
    expect(isOpen(view({ task_status: "input_required" }) as never)).toBe(true);
    expect(isOpen(view({ task_status: "completed" }) as never)).toBe(false);
    expect(progressText(view() as never)).toBe("2 page(s) and 400 order(s) read.");
    expect(progressText(view({ task_status: "input_required", confirmation: { orders_in_range: 900, months: 18, answered: false } }) as never)).toContain("900 orders over 18 months");
  });
});

describe("TaskStatus", () => {
  it("shows the task id, status, range and real progress of a working task", () => {
    const { host } = fakeHost();
    const el = render(<TaskStatus state={resultState(view())} host={host} pollMs={10_000} />);
    expect(el.textContent).toContain(RUN);
    expect(el.querySelector('[data-testid="task-status"]')?.textContent).toBe("Working");
    expect(el.textContent).toContain("Jan 2024 – Jun 2025");
    expect(el.querySelector('[data-testid="progress"]')?.textContent).toBe("2 page(s) and 400 order(s) read.");
    expect(el.textContent).not.toContain("%");
  });

  it("keeps reading get_report_status while open and stops once completed; shows the report", async () => {
    let calls = 0;
    const { host, callServerTool } = fakeHost(async () => {
      calls += 1;
      return ok(calls < 2 ? view({ pages_read: 3, orders_counted: 451 }) : view({ status: "awaiting_approval", task_status: "completed", stage: "waiting_for_approval", summary: SUMMARY }));
    });
    const el = render(<TaskStatus state={resultState(view())} host={host} pollMs={5} />);
    await wait(30);
    await wait(30);
    expect(callServerTool.mock.calls.every(([p]) => p.name === "get_report_status" && p.arguments.run_id === RUN)).toBe(true);
    expect(el.querySelector('[data-testid="task-status"]')?.textContent).toBe("Completed");
    expect(el.textContent).toContain("An admin of your company can now approve it");
    expect(el.textContent).toContain("PKR 1,200.50");
    expect(el.textContent).toContain("Milk Powder");
    expect(el.querySelectorAll("tbody tr")).toHaveLength(2);
    const after = callServerTool.mock.calls.length;
    await wait(30);
    expect(callServerTool.mock.calls.length).toBe(after); // finished: no more polling
  });

  it("stops after maxPolls and offers Refresh instead of polling forever", async () => {
    const { host, callServerTool } = fakeHost(async () => ok(view()));
    const el = render(<TaskStatus state={resultState(view())} host={host} pollMs={2} maxPolls={3} />);
    for (let i = 0; i < 6; i++) await wait(10);
    expect(callServerTool).toHaveBeenCalledTimes(3);
    const refresh = Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Refresh");
    expect(refresh).toBeDefined();
  });

  it("input_required: shows the confirmation state (answered in the host's form, not here)", () => {
    const { host } = fakeHost();
    const el = render(
      <TaskStatus state={resultState(view({ status: "awaiting_confirmation", task_status: "input_required", confirmation: { orders_in_range: 900, months: 18, answered: false } }))} host={host} pollMs={10_000} />,
    );
    expect(el.querySelector('[data-testid="task-status"]')?.textContent).toBe("Needs your confirmation");
    expect(el.querySelector('[data-testid="confirmation"]')?.textContent).toContain("900 orders over 18 months, not answered yet");
  });

  it("failed and cancelled show the server's reason", () => {
    const { host } = fakeHost();
    let el = render(<TaskStatus state={resultState(view({ status: "failed", task_status: "failed", finished: true, reason: "Failed: a step kept failing." }))} host={host} />);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("The report failed. Failed: a step kept failing.");
    cleanup();
    el = render(<TaskStatus state={resultState(view({ status: "cancelled", task_status: "cancelled", finished: true, reason: "Cancelled: declined." }))} host={host} />);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("The report was cancelled. Cancelled: declined.");
    expect(Array.from(el.querySelectorAll("button")).some((b) => b.textContent === "Cancel report")).toBe(false);
  });

  it("Cancel calls cancel_sales_report with the run id, then shows the new state", async () => {
    const { host, callServerTool } = fakeHost(async (name) =>
      name === "cancel_sales_report" ? ok({ run_id: RUN, cancelled: true, status: "cancelled" }) : ok(view({ status: "cancelled", task_status: "cancelled", finished: true, reason: "Cancelled by the requester." })),
    );
    const el = render(<TaskStatus state={resultState(view())} host={host} pollMs={10_000} />);
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Cancel report"));
    await settle();
    expect(callServerTool.mock.calls[0][0]).toEqual({ name: "cancel_sales_report", arguments: { run_id: RUN } });
    expect(el.querySelector('[data-testid="task-status"]')?.textContent).toBe("Cancelled");
  });

  it("a refused cancel (403) is shown, not hidden", async () => {
    const { host } = fakeHost(async (name) =>
      name === "cancel_sales_report" ? { isError: true, content: [{ type: "text", text: "Forbidden (403): only the person who started this report or a company admin can cancel it." }] } : ok(view()),
    );
    const el = render(<TaskStatus state={resultState(view())} host={host} pollMs={10_000} />);
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Cancel report"));
    await settle();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Forbidden (403)");
  });

  it("a plain generate result (no Tasks) is followed by its run id", async () => {
    const { host, callServerTool } = fakeHost(async () => ok(view({ status: "awaiting_approval", task_status: "completed", summary: SUMMARY })));
    const el = render(<TaskStatus state={resultState({ run_id: RUN, from_month: "2024-01", to_month: "2024-02", months: 2, status: "running", orders_in_range: null, task: false })} host={host} />);
    await settle();
    expect(callServerTool.mock.calls[0][0]).toEqual({ name: "get_report_status", arguments: { run_id: RUN } });
    expect(el.querySelector('[data-testid="task-status"]')?.textContent).toBe("Completed");
  });

  it("needs_confirmation: nothing starts until the user clicks; the click sends confirm_large_range", async () => {
    const { host, callServerTool } = fakeHost(async (name) =>
      name === "generate_sales_report"
        ? ok({ run_id: RUN, from_month: "2024-01", to_month: "2025-06", months: 18, status: "running", orders_in_range: null, task: false })
        : ok(view()),
    );
    const el = render(
      <TaskStatus state={resultState({ run_id: null, from_month: "2024-01", to_month: "2025-06", months: 18, status: "needs_confirmation", orders_in_range: 900, task: false })} host={host} pollMs={10_000} />,
    );
    expect(el.textContent).toContain("18 months and holds 900 orders");
    expect(callServerTool).not.toHaveBeenCalled();
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Build this report"));
    await settle();
    expect(callServerTool.mock.calls[0][0]).toEqual({ name: "generate_sales_report", arguments: { from_month: "2024-01", to_month: "2025-06", confirm_large_range: true } });
    expect(el.querySelector('[data-testid="task-status"]')?.textContent).toBe("Working");
  });

  it("Build this report: tells the model the new run id and the status it read, only after the click", async () => {
    const { host, updateModelContext } = fakeHost(async (name) =>
      name === "generate_sales_report"
        ? ok({ run_id: RUN, from_month: "2024-01", to_month: "2025-06", months: 18, status: "running", orders_in_range: null, task: false })
        : ok(view({ pages_read: 1, orders_counted: 200 })),
    );
    const el = render(
      <TaskStatus state={resultState({ run_id: null, from_month: "2024-01", to_month: "2025-06", months: 18, status: "needs_confirmation", orders_in_range: 900, task: false })} host={host} pollMs={10_000} />,
    );
    expect(updateModelContext).not.toHaveBeenCalled();
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Build this report"));
    await settle();
    expect(updateModelContext).toHaveBeenCalledTimes(1);
    const text = updateModelContext.mock.calls[0][0].content[0].text;
    expect(text).toContain(`run_id ${RUN}`);
    expect(text).toContain("Build this report");
    expect(text).toContain("Current status: running (task status working)");
    expect(text).toContain("1 page(s) and 200 order(s) read");
    expect(text).toContain("2024-01 to 2025-06 (18 months)");
    expect(text).toContain("do not start this report again");
  });

  it("the model is told the completed status when the started run is already finished", async () => {
    const { host, updateModelContext } = fakeHost(async (name) =>
      name === "generate_sales_report"
        ? ok({ run_id: RUN, from_month: "2024-01", to_month: "2025-06", months: 18, status: "running", orders_in_range: null, task: false })
        : ok(view({ status: "awaiting_approval", task_status: "completed", stage: "waiting_for_approval", pages_read: 4, orders_counted: 636, summary: SUMMARY })),
    );
    const el = render(
      <TaskStatus state={resultState({ run_id: null, from_month: "2024-01", to_month: "2025-06", months: 18, status: "needs_confirmation", orders_in_range: 636, task: false })} host={host} pollMs={10_000} />,
    );
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Build this report"));
    await settle();
    expect(updateModelContext.mock.calls[0][0].content[0].text).toContain("Current status: awaiting_approval (task status completed), 4 page(s) and 636 order(s) read");
  });

  it("if the status cannot be read, the model still gets the run id and is told to check it", async () => {
    const { host, updateModelContext } = fakeHost(async (name) =>
      name === "generate_sales_report"
        ? ok({ run_id: RUN, from_month: "2024-01", to_month: "2025-06", months: 18, status: "running", orders_in_range: null, task: false })
        : { isError: true, content: [{ type: "text", text: "Temporary error" }] },
    );
    const el = render(
      <TaskStatus state={resultState({ run_id: null, from_month: "2024-01", to_month: "2025-06", months: 18, status: "needs_confirmation", orders_in_range: 900, task: false })} host={host} pollMs={10_000} />,
    );
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Build this report"));
    await settle();
    const text = updateModelContext.mock.calls[0][0].content[0].text;
    expect(text).toContain(`run_id ${RUN}`);
    expect(text).toContain("could not be read yet");
    expect(text).not.toContain("Current status");
  });

  it("a host whose updateModelContext fails or is missing never breaks the widget", async () => {
    for (const broken of ["rejects", "throws"] as const) {
      const { host } = fakeHost(async (name) =>
        name === "generate_sales_report"
          ? ok({ run_id: RUN, from_month: "2024-01", to_month: "2025-06", months: 18, status: "running", orders_in_range: null, task: false })
          : ok(view()),
      );
      host.updateModelContext =
        broken === "rejects"
          ? async () => {
              throw new Error("not supported");
            }
          : () => {
              throw new Error("missing");
            };
      const el = render(
        <TaskStatus state={resultState({ run_id: null, from_month: "2024-01", to_month: "2025-06", months: 18, status: "needs_confirmation", orders_in_range: 900, task: false })} host={host} pollMs={10_000} />,
      );
      await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Build this report"));
      await settle();
      expect(el.querySelector('[data-testid="task-status"]')?.textContent).toBe("Working");
      expect(el.querySelector('[role="alert"]')).toBeNull();
      cleanup();
    }
  });

  it("an accepted Cancel tells the model the cancelled status; a refused one tells it nothing", async () => {
    let { host, updateModelContext } = fakeHost(async (name) =>
      name === "cancel_sales_report" ? ok({ run_id: RUN, cancelled: true, status: "cancelled" }) : ok(view({ status: "cancelled", task_status: "cancelled", finished: true, reason: "Cancelled by the requester." })),
    );
    let el = render(<TaskStatus state={resultState(view())} host={host} pollMs={10_000} />);
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Cancel report"));
    await settle();
    const text = updateModelContext.mock.calls[0][0].content[0].text;
    expect(text).toContain(`Cancel report" in the report widget for run_id ${RUN}`);
    expect(text).toContain("Current status: cancelled (task status cancelled)");
    expect(text).toContain("Reason: Cancelled by the requester.");
    cleanup();
    ({ host, updateModelContext } = fakeHost(async (name) =>
      name === "cancel_sales_report" ? { isError: true, content: [{ type: "text", text: "Forbidden (403)" }] } : ok(view()),
    ));
    el = render(<TaskStatus state={resultState(view())} host={host} pollMs={10_000} />);
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Cancel report"));
    await settle();
    expect(updateModelContext).not.toHaveBeenCalled();
  });

  it("just showing or polling a report never writes to the model context", async () => {
    const { host, updateModelContext } = fakeHost(async () => ok(view()));
    render(<TaskStatus state={resultState(view())} host={host} pollMs={2} maxPolls={3} />);
    for (let i = 0; i < 4; i++) await wait(10);
    expect(updateModelContext).not.toHaveBeenCalled();
  });

  it("a tool error or an unexpected payload becomes a readable message, never a crash", () => {
    const { host } = fakeHost();
    let el = render(<TaskStatus state={errorState("No sales report with run_id x was found in this company.")} host={host} />);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("No sales report");
    cleanup();
    el = render(<TaskStatus state={resultState({ status: "weird" })} host={host} />);
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
  });
});
