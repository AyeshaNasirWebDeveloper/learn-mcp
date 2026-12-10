// Step 19: scoring of the 20 dashboard prompts (tool AND intents). Pure, no network.
import { describe, expect, it } from "vitest";
import { expectedToolFor, scoreDashboardPrompt } from "../../scripts/claude-eval-score.mjs";

const prompt = { id: "dash-12", expected_tool: "show_dashboard", expected_widget: "dashboard", expected_intents: ["import_status", "my_draft_order"] };
const use = (name: string, input: Record<string, unknown>, id = "1") => ({ type: "mcp_tool_use", id, name, input });

describe("dashboard eval scoring", () => {
  it("passes when show_dashboard ran without error with every expected intent (extra intents allowed)", () => {
    const r = scoreDashboardPrompt(prompt, [use("show_dashboard", { intents: ["my_draft_order", "import_status", "report_runs"] })]);
    expect(r).toMatchObject({ pass: true, reason: "expected tool and intents" });
  });

  it("intents may be spread over several show_dashboard calls", () => {
    const r = scoreDashboardPrompt(prompt, [use("show_dashboard", { intents: ["import_status"] }, "1"), use("show_dashboard", { intents: ["my_draft_order"] }, "2")]);
    expect(r.pass).toBe(true);
  });

  it("fails on a missing intent, a different tool, or an errored call", () => {
    expect(scoreDashboardPrompt(prompt, [use("show_dashboard", { intents: ["import_status"] })])).toMatchObject({ pass: false, reason: "missing intent(s): my_draft_order" });
    expect(scoreDashboardPrompt(prompt, [use("view_draft", {})]).pass).toBe(false);
    expect(
      scoreDashboardPrompt(prompt, [use("show_dashboard", { intents: ["import_status", "my_draft_order"] }), { type: "mcp_tool_result", tool_use_id: "1", is_error: true }]).pass,
    ).toBe(false);
  });

  it("non-dashboard prompts are scored on the tool only, and the dashboard widget maps to show_dashboard", () => {
    expect(scoreDashboardPrompt({ id: "dash-16", expected_tool: "list_orders", expected_intents: [] }, [use("list_orders", { limit: 10 })]).pass).toBe(true);
    expect(expectedToolFor({ id: "w", expected_tool: false, expected_widget: "dashboard" })).toBe("show_dashboard");
  });
});
