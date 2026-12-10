// Step 18: scoring for the staging eval, the same for every provider (scripts/eval-staging.mjs).
// Pure functions, no network, so they are unit-tested (test/step18-claude-eval-score.test.ts).

// The read-only tools the eval may call. The eval's token is also issued with
// only the tools:read scope, so the server refuses any other tool anyway.
export const READ_ONLY_TOOLS = [
  "describe_schema",
  "answer_business_question",
  "compare_designs",
  "list_my_companies",
  "get_company_settings",
  "get_sales_summary",
  "get_report_status",
  "get_import_status",
  "search_sales_policy",
  "find_products",
  "list_products",
  "list_orders",
  "open_order_form",
  "view_draft",
  "list_recent_events",
  "list_event_subscriptions",
  // Step 19: the generative-UI dashboard (read-only).
  "show_dashboard",
  // Step 20: the caller's own plan and usage.
  "get_my_plan",
];

// A widget prompt (expected_tool false) passes when the tool that opens that widget is called.
const WIDGET_TOOL = {
  "sales-chart": "get_sales_summary",
  "orders-table": "list_orders",
  "order-form": "open_order_form",
  // Step 19
  dashboard: "show_dashboard",
};

/** The tool a prompt from evals/prompts.json must call, or null if the prompt names none. */
export function expectedToolFor(prompt) {
  if (typeof prompt.expected_tool === "string" && prompt.expected_tool !== "") return prompt.expected_tool;
  if (typeof prompt.expected_widget === "string") return WIDGET_TOOL[prompt.expected_widget] ?? null;
  return null;
}

/** The MCP tool calls in one Messages API response: [{ name, id }] plus the ids whose result was an error. */
export function toolCallsIn(content) {
  const calls = [];
  const errored = new Set();
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === "mcp_tool_use" && typeof block.name === "string") calls.push({ name: block.name, id: block.id });
    if (block?.type === "mcp_tool_result" && block.is_error === true) errored.add(block.tool_use_id);
  }
  return { calls, errored };
}

/**
 * One prompt passes when the expected tool was called and that call did not return an error.
 * Calling other read-only tools as well is allowed (the manual grading allows it too).
 */
export function scorePrompt(prompt, content) {
  const expected = expectedToolFor(prompt);
  const { calls, errored } = toolCallsIn(content);
  const called = calls.map((c) => c.name);
  if (expected === null) return { id: prompt.id, expected, called, pass: false, reason: "prompt names no tool" };
  const ok = calls.some((c) => c.name === expected && !errored.has(c.id));
  const reason = ok
    ? "expected tool called"
    : calls.some((c) => c.name === expected)
      ? "expected tool returned an error"
      : called.length === 0
        ? "no tool called"
        : "a different tool was called";
  return { id: prompt.id, expected, called, pass: ok, reason };
}

/**
 * Step 19: a dashboard prompt (evals/dashboard-prompts.json) passes when the expected tool was
 * called without an error AND, for show_dashboard, the intents the model asked for (over all its
 * show_dashboard calls) include every expected intent. Extra intents are allowed.
 */
export function scoreDashboardPrompt(prompt, content) {
  const base = scorePrompt(prompt, content);
  const expectedIntents = Array.isArray(prompt.expected_intents) ? prompt.expected_intents : [];
  const asked = new Set();
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === "mcp_tool_use" && block.name === "show_dashboard" && Array.isArray(block.input?.intents)) {
      for (const intent of block.input.intents) asked.add(String(intent));
    }
  }
  const intents = [...asked];
  if (!base.pass || prompt.expected_tool !== "show_dashboard" || expectedIntents.length === 0) return { ...base, intents };
  const missing = expectedIntents.filter((i) => !asked.has(i));
  return missing.length === 0
    ? { ...base, intents, reason: "expected tool and intents" }
    : { ...base, intents, pass: false, reason: `missing intent(s): ${missing.join(", ")}` };
}

/** The release decision: pass rate against the minimum. Fewer scored prompts than asked for always fails. */
export function summarize(results, minPassRate, expectedCount) {
  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  // The rate is over ALL expected prompts: an unscored prompt counts as not passed.
  const rate = expectedCount === 0 ? 0 : passed / expectedCount;
  const complete = total === expectedCount;
  return { passed, total, rate, minPassRate, complete, gate: complete && rate >= minPassRate ? "PASS" : "FAIL" };
}
