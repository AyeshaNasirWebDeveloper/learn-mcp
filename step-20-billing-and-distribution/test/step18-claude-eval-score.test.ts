// Step 18: scoring of the staging eval (scripts/eval-staging.mjs), the same for every provider.
// The live eval needs an API key and a staging token, so CI tests the decision logic here.
import { describe, expect, it } from "vitest";
import prompts from "../evals/prompts.json";
import { READ_ONLY_TOOLS, expectedToolFor, scorePrompt, summarize } from "../scripts/claude-eval-score.mjs";
import { TOOL_REQUIRED_SCOPES } from "../src/tool-scopes";

const use = (name: string, id = `t_${name}`) => ({ type: "mcp_tool_use", id, name, server_name: "s", input: {} });
const result = (id: string, isError = false) => ({ type: "mcp_tool_result", tool_use_id: id, is_error: isError, content: [] });

describe("Claude eval against staging: scoring", () => {
  it("every prompt names a tool the eval is allowed to call", () => {
    for (const p of prompts.prompts) {
      const tool = expectedToolFor(p);
      expect(tool, p.id).not.toBeNull();
      expect(READ_ONLY_TOOLS, p.id).toContain(tool);
    }
  });

  it("only read-scoped tools are enabled for the eval", () => {
    for (const name of READ_ONLY_TOOLS) expect(TOOL_REQUIRED_SCOPES[name], name).toEqual(["tools:read"]);
    const readTools = Object.keys(TOOL_REQUIRED_SCOPES).filter((n) => TOOL_REQUIRED_SCOPES[n]?.[0] === "tools:read");
    expect([...READ_ONLY_TOOLS].sort()).toEqual(readTools.sort());
  });

  it("maps widget prompts to the tool that opens the widget", () => {
    expect(expectedToolFor({ id: "w1", expected_tool: false, expected_widget: "sales-chart" })).toBe("get_sales_summary");
    expect(expectedToolFor({ id: "w2", expected_tool: false, expected_widget: "order-form" })).toBe("open_order_form");
    expect(expectedToolFor({ id: "w3", expected_tool: false, expected_widget: "orders-table" })).toBe("list_orders");
  });

  it("passes only when the expected tool ran without an error", () => {
    const p = { id: "p", expected_tool: "find_products" };
    expect(scorePrompt(p, [use("find_products"), result("t_find_products")]).pass).toBe(true);
    expect(scorePrompt(p, [use("find_products"), result("t_find_products", true)]).reason).toBe("expected tool returned an error");
    expect(scorePrompt(p, [use("list_products")]).reason).toBe("a different tool was called");
    expect(scorePrompt(p, [{ type: "text", text: "from memory" }]).reason).toBe("no tool called");
  });

  it("blocks the release below 90% or when a prompt was not scored", () => {
    const ok = (id: string) => ({ id, expected: "x", called: ["x"], pass: true, reason: "" });
    const bad = (id: string) => ({ ...ok(id), pass: false });
    const run = (passed: number, failed: number) => [
      ...Array.from({ length: passed }, (_, i) => ok(`a${i}`)),
      ...Array.from({ length: failed }, (_, i) => bad(`b${i}`)),
    ];
    expect(summarize(run(27, 3), 0.9, 30).gate).toBe("PASS");
    expect(summarize(run(26, 4), 0.9, 30).gate).toBe("FAIL");
    expect(summarize(run(29, 0), 0.9, 30).gate).toBe("FAIL"); // one prompt errored and was not scored
    expect(summarize([], 0.9, 30).gate).toBe("FAIL");
    // The rate is over all 30 prompts: 1 pass out of 1 scored is 1/30, not 100%.
    expect(summarize(run(1, 0), 0.9, 30)).toMatchObject({ passed: 1, total: 1, complete: false, gate: "FAIL" });
    expect(summarize(run(1, 0), 0.9, 30).rate).toBeCloseTo(1 / 30);
  });
});
