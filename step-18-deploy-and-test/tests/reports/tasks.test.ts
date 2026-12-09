// Step 14: the MCP Tasks extension for generate_sales_report, over REAL MCP
// (JSON-RPC over HTTP, behind the real token check), with a fake Workflow
// binding and the in-memory report database.
//
// Every wire shape is checked against the OFFICIAL schemas of
// @modelcontextprotocol/ext-tasks (core/v2, protocol revision 2026-07-28), so
// "it looks like a task" is not our own opinion of the spec.
//
// Proves:
// - capability: the server declares the extension; a request that declares it
//   gets a task handle AT ONCE (taskId = Workflow instance id), one that does
//   not gets the plain tool result (the fallback);
// - tasks/get maps the report row (and the engine) to working, input_required,
//   completed (with the result), failed (with an error) and cancelled, with
//   progress from the pages and orders actually read;
// - tasks/cancel terminates the instance and marks the row cancelled;
// - ownership: another company's task, another user's task and a guessed id
//   all get the SAME "Task not found", and the engine is never asked;
// - input_required: the elicitation form; tasks/update with confirm / decline;
//   an answer is delivered once, built from the verified caller; an answer
//   from anyone else is refused; a failed delivery can be answered again;
// - tasks/* without the capability: -32021.
import {
  CancelTaskResultV2Schema,
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
  UpdateTaskResultV2Schema,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import { createMcpHandler } from "agents/mcp/server";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { protectMcp } from "../../src/identity";
import type { ConfirmationPayload, SalesReportParams } from "../../src/reports/schemas";
import { CONFIRM_INPUT_KEY, TASKS_EXTENSION_ID } from "../../src/reports/tasks";
import type { ReportRuns } from "../../src/reports/tools";
import { createServer } from "../../src/server";
import type { UserState } from "../../src/user-state";
import { userStateFor } from "../../src/user-state-client";
import { fallbackConfirmationToken, rawRpc, readJsonRpc, setMcpFetcher, type JsonRpcResponse, type ToolResult } from "../../test/helpers";
import { BASE, accessTokenFor, decodeJwt, send, signUp, type TestUser } from "../../test/oauth";
import { FakeReportDb, seedOrders } from "./fake-report-db";

let db: FakeReportDb;
let created: { id: string; params: SalesReportParams }[];
let statusAsked: string[];
let confirmations: { id: string; payload: ConfirmationPayload }[];
let terminated: string[];
let failConfirm: boolean;
let engineStatus: { status: string; errorName: string | null };

const runs: ReportRuns = {
  create: async (id, params) => {
    created.push({ id, params: structuredClone(params) });
  },
  status: async (id) => {
    statusAsked.push(id);
    return engineStatus;
  },
  sendApproval: async () => {},
  sendConfirmation: async (id, payload) => {
    if (failConfirm) throw new Error("instance gone");
    confirmations.push({ id, payload });
  },
  terminate: async (id) => {
    terminated.push(id);
  },
};
const handler = createMcpHandler((ctx) => createServer(ctx, db.dbFor, undefined, undefined, runs));

type Person = { user: TestUser; token: string; orgId: string; userId: string };
async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  const { payload } = decodeJwt(token);
  return { user, token, orgId: String(payload.org_id), userId: String(payload.sub) };
}

/** What a Tasks-capable client sends with EVERY request (no initialize since 2026-07-28). */
const WITH_TASKS = { extensions: { [TASKS_EXTENSION_ID]: {} } };

async function rpcAs(person: Person, method: string, params: Record<string, unknown>, opts: { tasks?: boolean; name?: string } = {}): Promise<JsonRpcResponse> {
  const name = opts.name ?? (typeof params.taskId === "string" ? params.taskId : typeof params.name === "string" ? params.name : undefined);
  return readJsonRpc(await rawRpc(method, params, name, person.token, opts.tasks === false ? {} : WITH_TASKS));
}
async function callTool(person: Person, name: string, args: Record<string, unknown>, tasks = true) {
  const call = async (callArgs: Record<string, unknown>) => {
    const body = await rpcAs(person, "tools/call", { name, arguments: callArgs }, { tasks, name });
    if (!body.result) throw new Error(JSON.stringify(body.error));
    return body.result as ToolResult & Record<string, unknown>;
  };
  // Step 16: finish the two-call fallback for destructive tools automatically.
  const first = await call(args);
  const token = fallbackConfirmationToken(first);
  return token ? call({ ...args, confirmation_token: token }) : first;
}
const getTask = (p: Person, taskId: string) => rpcAs(p, "tasks/get", { taskId });
const cancelTask = (p: Person, taskId: string) => rpcAs(p, "tasks/cancel", { taskId });
const updateTask = (p: Person, taskId: string, inputResponses: Record<string, unknown>) => rpcAs(p, "tasks/update", { taskId, inputResponses });
const text = (r: ToolResult) => r.content?.[0]?.text ?? "";

/** The task fields of a tasks/get answer, checked against the official schema. */
function task(body: JsonRpcResponse): Record<string, unknown> {
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  const parsed = GetTaskResultV2Schema.safeParse(body.result);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? null)).toBe(true);
  return body.result as unknown as Record<string, unknown>;
}

let alice: Person; // admin (owner) of company Alpha
let amir: Person; // a plain member of Alpha
let bilal: Person; // admin (owner) of company Beta

beforeAll(async () => {
  setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo })));
  alice = await connect(await signUp("Tasks Alice"));
  bilal = await connect(await signUp("Tasks Bilal"));
  const memberUser = await signUp("Tasks Amir");
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), alice.orgId, memberUser.userId, new Date().toISOString())
    .run();
  const response = await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: memberUser.cookie },
    body: JSON.stringify({ organizationId: alice.orgId }),
  });
  expect(response.status).toBe(200);
  amir = await connect(memberUser);
});
afterAll(() => setMcpFetcher(undefined));

beforeEach(async () => {
  // The Step 11 write limit (20 per user per minute) is real here; this file
  // makes many calls, so each test starts with an empty window.
  for (const p of [alice, amir, bilal]) {
    await runInDurableObject(userStateFor(p), (_i: UserState, state) => {
      state.storage.kv.delete("writes");
    });
  }
  db = new FakeReportDb();
  seedOrders(db, alice.orgId, 2024, 30);
  created = [];
  statusAsked = [];
  confirmations = [];
  terminated = [];
  failConfirm = false;
  engineStatus = { status: "running", errorName: null };
});

/** Moves a report row, as the Workflow would. */
function setRow(runId: string, fields: Record<string, unknown>) {
  Object.assign(db.report(runId)!, fields);
}
const SUMMARY_FIELDS = {
  stage: "waiting_for_approval",
  pages_read: 1,
  orders_counted: 30,
  totals: { orders: 30, lines: 50, units: 90, revenue: 1200.5, pages: 1 },
  monthly_summary: [
    { period: "2024-01", year: 2024, month: 1, orders: 30, units: 90, revenue: 1200.5 },
    { period: "2024-02", year: 2024, month: 2, orders: 0, units: 0, revenue: 0 },
  ],
  product_summary: { top: [{ product_id: 1, name: "Milk", units: 90, revenue: 1200.5 }], products_sold: 1 },
  customer_summary: { top: [{ customer_id: 7, name: "Ali", orders: 30, revenue: 1200.5 }], customers_buying: 1 },
};

/** Starts a task for `person` and returns its id (checked as an official CreateTaskResult). */
async function startTask(person: Person, from = "2024-01", to = "2024-02"): Promise<string> {
  const result = await callTool(person, "generate_sales_report", { from_month: from, to_month: to });
  const parsed = CreateTaskResultV2Schema.safeParse(result);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? result)).toBe(true);
  return String(result.taskId);
}

describe("capability negotiation", () => {
  it("server/discover declares the Tasks extension (beside MCP Apps)", async () => {
    const body = await rpcAs(alice, "server/discover", {});
    const caps = (body.result as unknown as { capabilities: { extensions?: Record<string, unknown> } }).capabilities;
    expect(caps.extensions?.[TASKS_EXTENSION_ID]).toEqual({});
    expect(caps.extensions?.["io.modelcontextprotocol/ui"]).toBeDefined();
  });

  it("a client that declares Tasks gets a task handle AT ONCE; the taskId is the Workflow instance id", async () => {
    const result = await callTool(amir, "generate_sales_report", { from_month: "2024-01", to_month: "2024-02" });
    expect(CreateTaskResultV2Schema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 3000 });
    expect(result.taskId).toMatch(/^rpt-[0-9a-f-]{36}$/);
    // The handle is not a tool result: no content to show yet.
    expect(result.structuredContent).toBeUndefined();
    expect(created).toHaveLength(1);
    expect(created[0].id).toBe(result.taskId);
    expect(created[0].params).toMatchObject({ v: 2, period: { start: "2024-01-01", end: "2024-03-01" }, preconfirmed: false });
    expect(created[0].params.envelope).toMatchObject({ orgId: amir.orgId, userId: amir.userId });
    // The row exists before the answer, so tasks/get resolves it immediately.
    expect(db.report(String(result.taskId))).toMatchObject({ org_id: amir.orgId, requested_by: amir.userId, status: "running", year: null });
  });

  it("a client WITHOUT Tasks gets the plain tool result with a run_id (the fallback)", async () => {
    const result = await callTool(amir, "generate_sales_report", { from_month: "2024-01", to_month: "2024-02" }, false);
    expect(result.resultType ?? "complete").not.toBe("task");
    expect(result.structuredContent).toMatchObject({ status: "running", months: 2, task: false });
    expect(String((result.structuredContent as { run_id: string }).run_id)).toBe(created[0].id);
  });

  it("tasks/get, tasks/update and tasks/cancel without the declared capability: -32021", async () => {
    const id = await startTask(amir);
    for (const [method, params] of [
      ["tasks/get", { taskId: id }],
      ["tasks/cancel", { taskId: id }],
      ["tasks/update", { taskId: id, inputResponses: {} }],
    ] as const) {
      const body = await rpcAs(amir, method, params, { tasks: false });
      expect(body.error?.code, method).toBe(-32021);
    }
    expect(terminated).toEqual([]);
  });
});

describe("tasks/get: status mapped from the report row and the engine", () => {
  it("working, with progress from real pages and orders (no percentages)", async () => {
    const id = await startTask(amir);
    expect(task(await getTask(amir, id))).toMatchObject({ taskId: id, status: "working", statusMessage: "Queued: the report is starting." });
    setRow(id, { stage: "reading_orders", pages_read: 2, orders_counted: 400 });
    const t = task(await getTask(amir, id));
    expect(t.statusMessage).toBe("Reading orders: 2 page(s) and 400 order(s) read so far.");
    expect(String(t.statusMessage)).not.toContain("%");
  });

  it("completed once built (awaiting approval) and when published: the result is the report", async () => {
    const id = await startTask(amir);
    setRow(id, { status: "awaiting_approval", ...SUMMARY_FIELDS });
    engineStatus = { status: "waiting", errorName: null };
    const t = task(await getTask(amir, id)) as { status: string; result: ToolResult };
    expect(t.status).toBe("completed");
    expect(t.result.structuredContent).toMatchObject({ run_id: id, status: "awaiting_approval", task_status: "completed", summary: { totals: { orders: 30 } } });
    expect(text(t.result)).toContain("Totals: 30 orders");
    setRow(id, { status: "published", stage: "done", published_at: new Date().toISOString() });
    engineStatus = { status: "complete", errorName: null };
    expect(task(await getTask(amir, id))).toMatchObject({ status: "completed", result: { structuredContent: { status: "published" } } });
  });

  it("failed: the row's reason as a JSON-RPC error; an engine that errored first also counts", async () => {
    const id = await startTask(amir);
    // The engine errored before the row could record it.
    engineStatus = { status: "errored", errorName: "WorkflowFatalError" };
    expect(task(await getTask(amir, id))).toMatchObject({ status: "failed", error: { code: -32603 } });
    setRow(id, { status: "failed", stage: "done", refusal_reason: "Failed: x." });
    expect(task(await getTask(amir, id))).toMatchObject({ status: "failed", statusMessage: "Failed: x.", error: { code: -32603, message: "Failed: x." } });
  });

  it("cancelled: a cancelled row, a terminated engine, and a refusal before anything was built", async () => {
    const id = await startTask(amir);
    engineStatus = { status: "terminated", errorName: null };
    expect(task(await getTask(amir, id)).status).toBe("cancelled");
    engineStatus = { status: "running", errorName: null };
    setRow(id, { status: "refused", stage: "done", refusal_reason: "Refused: requester removed." });
    expect(task(await getTask(amir, id))).toMatchObject({ status: "cancelled", statusMessage: "Refused: requester removed." });
  });
});

describe("tasks/cancel", () => {
  it("cancels the caller's own working task: row cancelled FIRST, then the instance terminated", async () => {
    const id = await startTask(amir);
    const body = await cancelTask(amir, id);
    expect(body.error).toBeUndefined();
    expect(CancelTaskResultV2Schema.safeParse(body.result).success).toBe(true);
    expect(terminated).toEqual([id]);
    expect(db.report(id)).toMatchObject({ status: "cancelled", cancelled_by: amir.userId });
    expect(db.report(id)!.cancelled_at).not.toBeNull();
    engineStatus = { status: "terminated", errorName: null };
    expect(task(await getTask(amir, id)).status).toBe("cancelled");
    // Again: already cancelled, nothing more to do.
    expect((await cancelTask(amir, id)).error).toBeUndefined();
    expect(terminated).toEqual([id]);
  });

  it("a completed or failed task cannot be cancelled (-32602), and nothing is terminated", async () => {
    const id = await startTask(amir);
    setRow(id, { status: "published", ...SUMMARY_FIELDS });
    expect((await cancelTask(amir, id)).error?.code).toBe(-32602);
    setRow(id, { status: "failed", refusal_reason: "Failed: x." });
    expect((await cancelTask(amir, id)).error?.code).toBe(-32602);
    expect(terminated).toEqual([]);
  });
});

describe("ownership: company and user checked on every tasks/* call", () => {
  const GUESS = "rpt-00000000-0000-4000-8000-000000000000";

  it("another company's task and a guessed id get the SAME 'Task not found'; the engine is never asked", async () => {
    const id = await startTask(amir);
    statusAsked = [];
    const foreign = await getTask(bilal, id);
    const guessed = await getTask(bilal, GUESS);
    expect(foreign.error).toEqual(guessed.error);
    expect(foreign.error).toMatchObject({ code: -32602, message: expect.stringContaining("Task not found") });
    expect((await cancelTask(bilal, id)).error).toEqual((await cancelTask(bilal, GUESS)).error);
    expect((await updateTask(bilal, id, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } })).error?.code).toBe(-32602);
    expect(statusAsked).toEqual([]);
    expect(terminated).toEqual([]);
    expect(db.report(id)!.status).toBe("running");
  });

  it("another USER of the same company (even an admin) cannot get, cancel or answer it through tasks/*", async () => {
    const id = await startTask(amir);
    expect((await getTask(alice, id)).error?.code).toBe(-32602);
    expect((await cancelTask(alice, id)).error?.code).toBe(-32602);
    expect(terminated).toEqual([]);
    // An admin cancels another member's report through the plain tool instead.
    const result = await callTool(alice, "cancel_sales_report", { run_id: id }, false);
    expect(result.isError, text(result)).toBeFalsy();
    expect(terminated).toEqual([id]);
    expect(db.report(id)).toMatchObject({ status: "cancelled", cancelled_by: alice.userId });
  });

  it("refuses a malformed task id and any extra company argument", async () => {
    // An empty id is refused before any handler runs (the SDK's own checks).
    expect((await getTask(amir, "")).error).toBeDefined();
    const id = await startTask(amir);
    const body = await rpcAs(bilal, "tasks/get", { taskId: id, org_id: amir.orgId });
    expect(body.error?.code).toBe(-32602);
  });
});

describe("input_required: confirming a range longer than 12 months", () => {
  /** Starts an 18-month task and moves it to waiting, as the Workflow's ask-range-confirmation step does. */
  async function waitingTask(): Promise<string> {
    const id = await startTask(amir, "2024-01", "2025-06");
    expect(created.at(-1)!.params.preconfirmed).toBe(false);
    setRow(id, { status: "awaiting_confirmation", stage: "waiting_for_confirmation", confirm_orders: 31, confirm_requested_at: new Date().toISOString() });
    engineStatus = { status: "waiting", errorName: null };
    return id;
  }

  it("tasks/get shows input_required with ONE elicitation form stating the range and the size", async () => {
    const id = await waitingTask();
    const t = task(await getTask(amir, id)) as { status: string; inputRequests: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: { properties: Record<string, { type: string }>; required: string[] } } }> };
    expect(t.status).toBe("input_required");
    expect(Object.keys(t.inputRequests)).toEqual([CONFIRM_INPUT_KEY]);
    const form = t.inputRequests[CONFIRM_INPUT_KEY];
    expect(form.method).toBe("elicitation/create");
    expect(form.params.mode).toBe("form");
    expect(form.params.message).toContain("18 months");
    expect(form.params.message).toContain("31 orders");
    expect(form.params.requestedSchema.properties.confirm.type).toBe("boolean");
    expect(form.params.requestedSchema.required).toEqual(["confirm"]);
  });

  it("confirm: the answer is recorded once and sent to the Workflow, built from the VERIFIED caller", async () => {
    const id = await waitingTask();
    const body = await updateTask(amir, id, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } });
    expect(body.error).toBeUndefined();
    expect(UpdateTaskResultV2Schema.safeParse(body.result).success).toBe(true);
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0].id).toBe(id);
    expect(confirmations[0].payload).toMatchObject({ responderId: amir.userId, decision: "confirm" });
    expect(Object.keys(confirmations[0].payload).sort()).toEqual(["answeredAt", "decision", "requestId", "responderId"]);
    expect(db.report(id)!.confirm_answered_at).not.toBeNull();
    // No longer outstanding: tasks/get says working, and a second answer is ignored.
    expect(task(await getTask(amir, id))).toMatchObject({ status: "working", statusMessage: "Answer received; the report is resuming." });
    await updateTask(amir, id, { [CONFIRM_INPUT_KEY]: { action: "decline" } });
    expect(confirmations).toHaveLength(1);
  });

  it("decline, cancel, and accept with confirm false all mean decline", async () => {
    for (const answer of [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { confirm: false } }]) {
      const id = await waitingTask();
      expect((await updateTask(amir, id, { [CONFIRM_INPUT_KEY]: answer })).error, JSON.stringify(answer)).toBeUndefined();
      expect(confirmations.at(-1)).toMatchObject({ id, payload: { decision: "decline", responderId: amir.userId } });
      setRow(id, { status: "cancelled", stage: "done", refusal_reason: "Cancelled: declined.", cancelled_at: new Date().toISOString() });
    }
    expect(confirmations).toHaveLength(3);
  });

  it("an unauthorized responder (another user, another company) cannot answer; nothing is sent", async () => {
    const id = await waitingTask();
    for (const who of [alice, bilal]) {
      const body = await updateTask(who, id, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } });
      expect(body.error?.code).toBe(-32602);
    }
    expect(confirmations).toEqual([]);
    expect(db.report(id)!.confirm_answered_at).toBeNull();
  });

  it("keys that are not outstanding are ignored; a malformed answer is refused", async () => {
    const id = await waitingTask();
    expect((await updateTask(amir, id, { other_key: { action: "accept" } })).error).toBeUndefined();
    expect(confirmations).toEqual([]);
    expect((await updateTask(amir, id, { [CONFIRM_INPUT_KEY]: { action: "yes please" } })).error?.code).toBe(-32602);
    expect(confirmations).toEqual([]);
    expect(db.report(id)!.confirm_answered_at).toBeNull();
    // A working task (nothing asked) ignores answers too.
    const working = await startTask(amir, "2024-03", "2024-04");
    expect((await updateTask(amir, working, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } })).error).toBeUndefined();
    expect(confirmations).toEqual([]);
  });

  it("a failed delivery is an error and the question stays outstanding (it can be answered again)", async () => {
    const id = await waitingTask();
    failConfirm = true;
    const body = await updateTask(amir, id, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } });
    expect(body.error?.code).toBe(-32603);
    expect(db.report(id)!.confirm_answered_at).toBeNull();
    expect(task(await getTask(amir, id)).status).toBe("input_required");
    failConfirm = false;
    expect((await updateTask(amir, id, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } })).error).toBeUndefined();
    expect(confirmations).toHaveLength(1);
  });

  it("cancelling while waiting for the answer works like any other cancel", async () => {
    const id = await waitingTask();
    expect((await cancelTask(amir, id)).error).toBeUndefined();
    expect(terminated).toEqual([id]);
    expect(db.report(id)!.status).toBe("cancelled");
  });
});

describe("fallback tools for clients without Tasks", () => {
  it("a long range first returns its size and starts nothing; confirm_large_range starts it pre-confirmed", async () => {
    const first = await callTool(amir, "generate_sales_report", { from_month: "2024-01", to_month: "2025-06" }, false);
    expect(first.structuredContent).toMatchObject({ run_id: null, status: "needs_confirmation", months: 18, orders_in_range: 31, task: false });
    expect(created).toEqual([]);
    expect(db.reports).toEqual([]);
    const second = await callTool(amir, "generate_sales_report", { from_month: "2024-01", to_month: "2025-06", confirm_large_range: true }, false);
    expect(second.structuredContent).toMatchObject({ status: "running", months: 18 });
    expect(created[0].params.preconfirmed).toBe(true);
  });

  it("a Tasks client is never pre-confirmed by confirm_large_range (it gets the form instead)", async () => {
    await callTool(amir, "generate_sales_report", { from_month: "2024-01", to_month: "2025-06", confirm_large_range: true });
    expect(created[0].params.preconfirmed).toBe(false);
  });

  it("get_report_status follows the same run with the matching task status; cancel_sales_report stops it", async () => {
    const id = await startTask(amir);
    let status = await callTool(amir, "get_report_status", { run_id: id }, false);
    expect(status.structuredContent).toMatchObject({ run_id: id, task_status: "working", from_month: "2024-01", to_month: "2024-02", months: 2, year: null });
    const cancelled = await callTool(amir, "cancel_sales_report", { run_id: id }, false);
    expect(cancelled.structuredContent).toEqual({ run_id: id, cancelled: true, status: "cancelled" });
    expect(terminated).toEqual([id]);
    status = await callTool(amir, "get_report_status", { run_id: id }, false);
    expect(status.structuredContent).toMatchObject({ status: "cancelled", task_status: "cancelled", finished: true });
  });

  it("cancel_sales_report: another member is refused (403); another company gets 'not found'", async () => {
    const id = await startTask(alice);
    const byMember = await callTool(amir, "cancel_sales_report", { run_id: id }, false);
    expect(byMember.isError).toBe(true);
    expect(text(byMember)).toContain("Forbidden (403)");
    const byOther = await callTool(bilal, "cancel_sales_report", { run_id: id }, false);
    expect(byOther.isError).toBe(true);
    expect(text(byOther)).toContain("No sales report");
    expect(terminated).toEqual([]);
    expect(db.report(id)!.status).toBe("running");
  });

  it("one open report per company and period, whichever tool started it", async () => {
    await startTask(amir, "2024-01", "2024-12");
    const again = await callTool(alice, "start_sales_report", { year: 2024 }, false);
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("already in progress");
    expect(created).toHaveLength(1);
  });
});
