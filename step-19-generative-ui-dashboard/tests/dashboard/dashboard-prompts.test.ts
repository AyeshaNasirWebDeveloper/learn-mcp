// Step 19: the 20 dashboard eval prompts (evals/dashboard-prompts.json),
// checked WITHOUT a model: each prompt's reference call is sent to the real
// server (real token check, tenant module and router; a fake database) and
// must (1) succeed, (2) be linked to the prompt's expected widget, and (3) for
// show_dashboard, produce a validated screen with the expected intents.
// This proves the intent-to-tool-to-widget mapping the eval expects is
// actually what the server does. Whether a MODEL picks that tool is measured
// separately (by hand in Claude and ChatGPT, and by npm run eval:dashboard).
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import promptsFile from "../../evals/dashboard-prompts.json";
import { INTENT_NAMES, dashboardSchema } from "../../src/dashboard/spec";
import type { Query, ReadQuery, TenantDb } from "../../src/db";
import { protectMcp } from "../../src/identity";
import { createServer } from "../../src/server";
import type { TenantContext } from "../../src/tenant";
import { rawRpc, readJsonRpc, setMcpFetcher } from "../../test/helpers";
import { accessTokenFor, signUp } from "../../test/oauth";

type Prompt = { id: string; request: string; expected_tool: string; expected_widget: string; expected_intents: string[]; arguments: Record<string, unknown> };
const prompts = (promptsFile as { prompts: Prompt[] }).prompts;
const WIDGET_URI: Record<string, string> = {
  dashboard: "ui://stockroom/dashboard.html",
  "orders-table": "ui://stockroom/orders-table.html",
  "sales-chart": "ui://stockroom/sales-chart.html",
  "order-form": "ui://stockroom/order-form.html",
};

function fakeDbFor(ctx: TenantContext): TenantDb {
  const run: Query = async (_text, params = []) => {
    if (params[0] !== undefined && params[0] !== ctx.orgId) throw Object.assign(new Error("policy"), { code: "42501" });
    return [];
  };
  return { read: async (queries: ReadQuery[]) => Promise.all(queries.map((q) => run(q.text, q.params))), write: async (fn) => fn(run) };
}
const handler = createMcpHandler((request) => createServer(request, fakeDbFor));
let token = "";
let toolWidgets = new Map<string, string | undefined>();

beforeAll(async () => {
  setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
  token = await accessTokenFor(await signUp("Eval Manager"));
  const list = await readJsonRpc(await rawRpc("tools/list", {}, undefined, token));
  const tools = (list.result as unknown as { tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] }).tools;
  toolWidgets = new Map(tools.map((t) => [t.name, t._meta?.ui?.resourceUri]));
});
afterAll(() => setMcpFetcher(undefined));

describe("the 20 dashboard eval prompts", () => {
  it("there are exactly 20, every intent is covered, and each names a real tool and widget", () => {
    expect(prompts).toHaveLength(20);
    expect(new Set(prompts.map((p) => p.id)).size).toBe(20);
    expect(new Set(prompts.flatMap((p) => p.expected_intents))).toEqual(new Set(INTENT_NAMES));
    for (const p of prompts) {
      expect(toolWidgets.has(p.expected_tool), p.id).toBe(true);
      expect(WIDGET_URI[p.expected_widget], p.id).toBeDefined();
      // No prompt's reference call carries an id: the company is always the caller's.
      expect(JSON.stringify(p.arguments)).not.toMatch(/org|company|user_?id/i);
    }
  });

  it.each(prompts.map((p) => [p.id, p] as const))("%s: expected tool succeeds and opens the expected widget", async (_id, p) => {
    expect(toolWidgets.get(p.expected_tool)).toBe(WIDGET_URI[p.expected_widget]);
    const response = await readJsonRpc(await rawRpc("tools/call", { name: p.expected_tool, arguments: p.arguments }, p.expected_tool, token));
    expect(response.error, JSON.stringify(response.error)).toBeUndefined();
    expect(response.result?.isError, JSON.stringify(response.result?.content)).toBeFalsy();
    if (p.expected_tool === "show_dashboard") {
      const screen = dashboardSchema.parse(response.result?.structuredContent);
      for (const intent of p.expected_intents) expect(screen.intents).toContain(intent);
    }
  });
});
