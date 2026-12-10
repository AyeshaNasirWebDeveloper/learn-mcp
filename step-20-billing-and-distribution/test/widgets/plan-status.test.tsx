// Step 20: the plan card shows usage and never offers a checkout of its own.
import { afterEach, describe, expect, it } from "vitest";
import { PlanStatus } from "../../widgets/plan-status/PlanStatus";
import { cleanup, errorState, fakeHost, render, resultState } from "./render";

const plan = {
  plan_id: "free",
  plan_name: "Free",
  period: "2026-12",
  monthly_limit: 300,
  used: 300,
  remaining: 0,
  resets_at: "2027-01-01T00:00:00.000Z",
  upgrade: { available: true, how: "Ask an admin of your company to upgrade (they can use upgrade_plan)." },
};

afterEach(cleanup);

describe("PlanStatus", () => {
  it("shows the plan, usage, reset date and how to upgrade", () => {
    const view = render(<PlanStatus state={resultState(plan)} host={fakeHost().host} />);
    expect(view.textContent).toContain("Free plan");
    expect(view.textContent).toContain("300 of 300 tool calls used");
    expect(view.textContent).toContain("Monthly limit reached.");
    expect(view.textContent).toContain("Resets 2027-01-01");
    expect(view.textContent).toContain("upgrade_plan");
  });

  it("has no button, link, form or input, and calls no tool", () => {
    const { host, callServerTool } = fakeHost();
    const view = render(<PlanStatus state={resultState(plan)} host={host} />);
    expect(view.querySelectorAll("button, a, form, input, iframe")).toHaveLength(0);
    expect(callServerTool).not.toHaveBeenCalled();
  });

  it("shows no upgrade text when the server offers none (ChatGPT listing)", () => {
    const view = render(<PlanStatus state={resultState({ ...plan, upgrade: { available: false, how: null } })} host={fakeHost().host} />);
    expect(view.textContent).not.toMatch(/upgrade/i);
  });

  it("shows the tool's error message", () => {
    const view = render(<PlanStatus state={errorState("The plan could not be read right now.")} host={fakeHost().host} />);
    expect(view.querySelector("[role=alert]")?.textContent).toContain("could not be read");
  });
});
