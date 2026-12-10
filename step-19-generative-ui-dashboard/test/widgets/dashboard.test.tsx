import { afterEach, describe, expect, it } from "vitest";
import { Dashboard } from "../../widgets/dashboard/Dashboard";
import { cleanup, click, errorState, fakeHost, render, resultState, setValue } from "./render";

const XSS = '<img src=x onerror="window.__pwned=1">';

const screen = {
  intents: ["sales_overview", "top_customers", "report_runs"],
  from: "2025-07-01",
  to: "2025-10-01",
  currency: "PKR",
  data_range: null,
  panels: [
    {
      kind: "kpi",
      id: "overview-kpi",
      title: "Sales overview",
      items: [
        { label: "Revenue", value: 1350.5, format: "money", delta_percent: 12.5 },
        { label: "Orders", value: 9, format: "count", delta_percent: -10 },
        { label: "Average order", value: null, format: "money", delta_percent: null },
      ],
    },
    {
      kind: "chart",
      id: "forecast-chart",
      title: "Revenue by month, with a 3-month projection",
      chart: "column",
      format: "money",
      series: [
        { label: "Jul 2025", value: 100 },
        { label: "Aug 2025", value: 300 },
        { label: "Sep 2025", value: 200, estimate: true },
      ],
      empty_text: "No sales in this period.",
    },
    {
      kind: "table",
      id: "customers-table",
      title: "Customers ranked by revenue",
      columns: [
        { key: "name", label: "Customer", format: "text" },
        { key: "revenue", label: "Revenue", format: "money" },
      ],
      rows: [{ name: XSS, revenue: 5000 }],
      empty_text: "No sales in this period.",
    },
    {
      kind: "report",
      id: "reports",
      title: "Recent sales report runs",
      runs: [{ run_id: "run-1", status: "published", period: "2025-01-01 to 2026-01-01", orders: 250, revenue: 536650, created_at: "2026-12-04T10:00:00" }],
      empty_text: "No sales reports have been started in this company.",
    },
    { kind: "form", id: "period-form", title: "Change the period", form: "period", from: "2025-07-01", to: "2025-10-01" },
  ],
};

afterEach(cleanup);

describe("Dashboard widget", () => {
  it("draws every approved panel kind from the server's spec, in order", () => {
    const { host } = fakeHost();
    const view = render(<Dashboard state={resultState(screen)} host={host} />);
    expect(Array.from(view.querySelectorAll("section.panel")).map((s) => s.getAttribute("data-panel"))).toEqual([
      "overview-kpi",
      "forecast-chart",
      "customers-table",
      "reports",
      "period-form",
    ]);
    expect(view.textContent).toContain("PKR 1,350.50");
    expect(view.textContent).toContain("+12.5%");
    expect(view.textContent).toContain("-10%");
    expect(view.textContent).toContain("no comparison");
    expect(view.textContent).toContain("published");
    expect(view.textContent).toContain("Data from: sales database, report runs");
  });

  it("renders database text as TEXT: a name holding HTML never becomes an element", () => {
    const { host } = fakeHost();
    const view = render(<Dashboard state={resultState(screen)} host={host} />);
    expect(view.querySelector("img")).toBeNull();
    expect(view.querySelector("td")?.textContent).toBe(XSS);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it("marks forecast values as estimates (hatched, labelled), never as real sales", () => {
    const { host } = fakeHost();
    const view = render(<Dashboard state={resultState(screen)} host={host} />);
    expect(view.querySelectorAll("rect.bar.estimate")).toHaveLength(1);
    expect(view.querySelector("svg")?.getAttribute("aria-label")).toContain("Sep 2025: PKR 200.00 (estimate)");
    expect(view.textContent).toContain("estimates (a projection)");
  });

  it.each([
    ["an unapproved panel kind", { ...screen, panels: [{ kind: "html", id: "x", title: "X", html: XSS }] }],
    ["an extra field on a panel", { ...screen, panels: [{ ...screen.panels[0], dangerouslySetInnerHTML: { __html: XSS } }] }],
    ["a company id on the screen", { ...screen, org_id: "someone-else" }],
    ["an unknown intent", { ...screen, intents: ["steal_everything"] }],
  ])("refuses the whole screen for %s and draws nothing from it", (_label, bad) => {
    const { host } = fakeHost();
    const view = render(<Dashboard state={resultState(bad)} host={host} />);
    expect(view.querySelector('[role="alert"]')?.textContent).toContain("not in the expected format");
    expect(view.querySelectorAll("section.panel")).toHaveLength(0);
    expect(view.querySelector("img")).toBeNull();
  });

  it("shows a tool error as text", () => {
    const { host } = fakeHost();
    const view = render(<Dashboard state={errorState("The dashboard could not be built")} host={host} />);
    expect(view.querySelector('[role="alert"]')?.textContent).toContain("could not be built");
  });

  it("explains an empty period with the dates the data covers", () => {
    const { host } = fakeHost();
    const view = render(<Dashboard state={resultState({ ...screen, data_range: { first_order_date: "2025-01-02", last_order_date: "2025-12-30", orders: 250 } })} host={host} />);
    expect(view.textContent).toContain("Your orders run from 2025-01-02 to 2025-12-30.");
  });

  it("the period form re-runs show_dashboard through the host with ONLY intents and dates", async () => {
    const next = { ...screen, from: "2025-01-01", to: "2025-04-01", panels: [{ ...screen.panels[4], from: "2025-01-01", to: "2025-04-01" }] };
    const { host, callServerTool } = fakeHost(async () => ({ structuredContent: next }));
    const view = render(<Dashboard state={resultState(screen)} host={host} />);
    const [from, to] = Array.from(view.querySelectorAll('input[type="date"]'));
    await setValue(from, "2025-01-01");
    await setValue(to, "2025-04-01");
    await click(Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Apply"));
    expect(callServerTool).toHaveBeenCalledTimes(1);
    expect(callServerTool.mock.calls[0][0]).toEqual({
      name: "show_dashboard",
      arguments: { intents: ["sales_overview", "top_customers", "report_runs"], from: "2025-01-01", to: "2025-04-01" },
    });
    expect(view.textContent).toContain("2025-01-01 up to (not including) 2025-04-01");
  });

  it("the form refuses a start day after the end day without calling the server", async () => {
    const { host, callServerTool } = fakeHost();
    const view = render(<Dashboard state={resultState(screen)} host={host} />);
    const [from] = Array.from(view.querySelectorAll('input[type="date"]'));
    await setValue(from, "2026-01-01");
    const apply = Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Apply") as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    expect(view.textContent).toContain("Choose a start day before the end day.");
    expect(callServerTool).not.toHaveBeenCalled();
  });

  it("a refused re-run keeps the current screen and shows the reason", async () => {
    const { host } = fakeHost(async () => ({ isError: true, content: [{ type: "text", text: "The period can be at most 366 days." }] }));
    const view = render(<Dashboard state={resultState(screen)} host={host} />);
    await click(Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Apply"));
    expect(view.querySelector('[role="alert"]')?.textContent).toContain("at most 366 days");
    expect(view.querySelectorAll("section.panel")).toHaveLength(5);
  });
});
