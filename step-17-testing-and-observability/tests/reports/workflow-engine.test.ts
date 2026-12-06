// Step 13: SalesReportWorkflow on the REAL Workflows engine (local, through
// @cloudflare/vitest-plugin's Workflow introspection). The database steps are
// mocked (these tests never reach Neon); the authority check
// (revalidate-authority) runs FOR REAL against the local auth D1, so a role
// change in D1 really changes what the Workflow does.
//
// What this adds to workflow-runner.test.ts: the real engine's step names,
// waitForEvent with its event type, event timeout, retry of a failing step,
// a non-retryable failure, and the instance statuses the status tool reads.
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_EVENT_TYPE, CONFIRMATION_EVENT_TYPE, runIdFor, type SalesReportParams } from "../../src/reports/schemas";
import { workflowRuns } from "../../src/reports/tools";
import { APPROVER_NOT_ADMIN_REASON, APPROVER_NOT_MEMBER_REASON, CONFIRMATION_DECLINED_REASON, EXPIRED_REASON } from "../../src/reports/workflow";
import { accessTokenFor, decodeJwt, signUp } from "../../test/oauth";

type Person = { orgId: string; userId: string };
async function person(name: string): Promise<Person> {
  const { payload } = decodeJwt(await accessTokenFor(await signUp(name)));
  return { orgId: String(payload.org_id), userId: String(payload.sub) };
}
async function addMember(orgId: string, userId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}
async function setRole(orgId: string, userId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?`).bind(role, orgId, userId).run();
}

let owner: Person; // admin (owner) of company A
let requester: Person; // member of company A
let otherAdmin: Person; // owner of company B

beforeAll(async () => {
  owner = await person("Engine Owner");
  otherAdmin = await person("Engine Other Admin");
  const r = await person("Engine Requester");
  await addMember(owner.orgId, r.userId, "member");
  requester = { orgId: owner.orgId, userId: r.userId };
});

function newRun(): { id: string; params: SalesReportParams } {
  const reportId = crypto.randomUUID();
  return {
    id: runIdFor(reportId),
    params: { v: 2, envelope: { orgId: requester.orgId, userId: requester.userId, requestId: "req-engine" }, reportId, period: { start: "2024-01-01", end: "2025-01-01" }, preconfirmed: false },
  };
}

const approval = (approverId: string) => ({ type: APPROVAL_EVENT_TYPE, payload: { approverId, requestId: "req-approve", approvedAt: "2026-12-03T10:00:00.000Z" } });

/** Mocks every Neon step up to the wait, as a two-page report. */
async function mockBuild(m: Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0]>[0]) {
  const partial = { orders: 1, lines: 1, months: { "2024-03": { orders: 1, units: 2, revenue_cents: 500 } }, products: { "1": { name: "P", units: 2, revenue_cents: 500 } }, customers: { "7": { name: "C", orders: 1, revenue_cents: 500 } } };
  await m.mockStepResult({ name: "init-report" }, { status: "running" });
  await m.mockStepResult({ name: "read-orders-page-1" }, { partial, orders: 1, next: { date: "2024-03-01", orderId: "A" }, status: "running" });
  await m.mockStepResult({ name: "read-orders-page-2" }, { partial, orders: 1, next: null, status: "running" });
  await m.mockStepResult({ name: "save-report" }, "running");
  await m.mockStepResult({ name: "mark-awaiting-approval" }, "awaiting_approval");
}

describe("SalesReportWorkflow on the real engine", () => {
  it("builds in named stages, waits for the approval event, re-checks the admin in D1 and publishes", async () => {
    const { id, params } = newRun();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await mockBuild(m);
      await m.mockEvent(approval(owner.userId));
      await m.mockStepResult({ name: "publish-report" }, { status: "published" });
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    // compute-summaries really ran on the mocked pages.
    expect(await instance.waitForStepResult({ name: "compute-summaries" })).toMatchObject({ totals: { orders: 2, revenue: 10, pages: 2 } });
    // revalidate-authority really read D1: the owner is an admin of company A.
    expect(await instance.waitForStepResult({ name: "revalidate-authority" })).toEqual({ ok: true });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ run_id: id, status: "published" });
  });

  it("the approver was demoted in D1 before the event was handled: refused, publish never reached", async () => {
    const { id, params } = newRun();
    const tmp = await person("Engine Temp Admin");
    await addMember(owner.orgId, tmp.userId, "admin");
    await setRole(owner.orgId, tmp.userId, "member"); // demoted
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await mockBuild(m);
      await m.mockEvent(approval(tmp.userId));
      await m.mockStepResult({ name: "mark-refused" }, "refused");
      // If publish-report were reached, this would make the run fail loudly.
      await m.mockStepError({ name: "publish-report" }, new Error("publish must not run"));
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    expect(await instance.waitForStepResult({ name: "revalidate-authority" })).toEqual({ ok: false, reason: APPROVER_NOT_ADMIN_REASON });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ run_id: id, status: "refused", reason: APPROVER_NOT_ADMIN_REASON });
  });

  it("the approver was removed mid-run before publish: authority re-checked, publish never reached", async () => {
    const { id, params } = newRun();
    const tmp = await person("Engine Removed Admin");
    await addMember(owner.orgId, tmp.userId, "admin");
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(owner.orgId, tmp.userId).run();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await mockBuild(m);
      await m.mockEvent(approval(tmp.userId));
      await m.mockStepResult({ name: "mark-refused" }, "refused");
      await m.mockStepError({ name: "publish-report" }, new Error("publish must not run"));
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    expect(await instance.waitForStepResult({ name: "revalidate-authority" })).toEqual({ ok: false, reason: APPROVER_NOT_MEMBER_REASON });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ run_id: id, status: "refused", reason: APPROVER_NOT_MEMBER_REASON });
  });

  it("an admin of ANOTHER company is refused by the real D1 check", async () => {
    const { id, params } = newRun();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await mockBuild(m);
      await m.mockEvent(approval(otherAdmin.userId));
      await m.mockStepResult({ name: "mark-refused" }, "refused");
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ run_id: id, status: "refused", reason: APPROVER_NOT_MEMBER_REASON });
  });

  it("no approval before the timeout: the run is marked expired", async () => {
    const { id, params } = newRun();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await mockBuild(m);
      await m.forceEventTimeout({ name: "wait-for-manager-approval" });
      await m.mockStepResult({ name: "mark-expired" }, "expired");
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ run_id: id, status: "expired", reason: EXPIRED_REASON });
  });

  it("a page step that fails twice is retried by the engine and the run carries on", async () => {
    const { id, params } = newRun();
    const partial = { orders: 3, lines: 3, months: {}, products: {}, customers: {} };
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepResult({ name: "init-report" }, { status: "running" });
      await m.mockStepError({ name: "read-orders-page-1" }, new Error("connection reset"), 2);
      await m.mockStepResult({ name: "read-orders-page-1" }, { partial, orders: 3, next: null, status: "running" });
      await m.mockStepResult({ name: "save-report" }, "running");
      await m.mockStepResult({ name: "mark-awaiting-approval" }, "awaiting_approval");
      await m.mockEvent(approval(owner.userId));
      await m.mockStepResult({ name: "publish-report" }, { status: "published" });
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    expect(await instance.waitForStepResult({ name: "read-orders-page-1" })).toMatchObject({ orders: 3 });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "published" });
  });

  it("a step that never succeeds: the report is marked failed and the instance ends errored", async () => {
    const { id, params } = newRun();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepResult({ name: "init-report" }, { status: "running" });
      await m.mockStepError({ name: "read-orders-page-1" }, new Error("database down"));
      await m.mockStepResult({ name: "mark-failed" }, "failed");
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    await instance.waitForStatus("errored");
    expect((await instance.getError()).message).toContain("database down");
    // The status tool's view of the engine (workflowRuns wraps the real binding).
    expect(await workflowRuns(env.SALES_REPORT_WORKFLOW).status(id)).toMatchObject({ status: "errored" });
  });

  it("params that carry anything but the expected ids are refused without a retry", async () => {
    const { id, params } = newRun();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await env.SALES_REPORT_WORKFLOW.create({ id, params: { ...params, approved: true } as unknown as SalesReportParams });
    await instance.waitForStatus("errored");
    // The engine reports a NonRetryableError as fatal (no retry was attempted).
    const error = await instance.getError();
    expect(error.name).toBe("WorkflowFatalError");
    expect(error.message).toContain("NonRetryableError");
  });

  // ---------- Step 14 ----------

  it("an 18-month period waits for the range-confirmation event (its own type) and a decline ends it", async () => {
    const { id, params } = newRun();
    const long = { ...params, period: { start: "2024-01-01", end: "2025-07-01" } };
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: "init-report" }, { status: "running" });
      await m.mockStepResult({ name: "ask-range-confirmation" }, { status: "awaiting_confirmation" });
      await m.mockEvent({ type: CONFIRMATION_EVENT_TYPE, payload: { responderId: requester.userId, requestId: "req-update", decision: "decline", answeredAt: "2026-12-03T10:00:00.000Z" } });
      await m.mockStepResult({ name: "apply-range-confirmation" }, { status: "cancelled", reason: CONFIRMATION_DECLINED_REASON });
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params: long });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ run_id: id, status: "cancelled", reason: CONFIRMATION_DECLINED_REASON });
  });

  it("terminate() (tasks/cancel) really stops a waiting instance: the engine then reports terminated", async () => {
    const { id, params } = newRun();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await mockBuild(m); // then it waits up to 24 hours for an approval that never comes
    });
    const runs = workflowRuns(env.SALES_REPORT_WORKFLOW);
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    // Read the status the way get_report_status and tasks/get do (runs.status).
    const seen: string[] = [];
    const until = async (want: string) => {
      for (let i = 0; i < 200; i++) {
        const s = (await runs.status(id)).status;
        if (seen.at(-1) !== s) seen.push(s);
        if (s === want) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`never reached ${want}; saw ${seen.join(" -> ")}`);
    };
    // The local engine reports a sleeping instance as running; wait for the last step before the wait instead.
    await instance.waitForStepResult({ name: "mark-awaiting-approval" });
    await runs.terminate(id);
    await until("terminated");
    expect(seen.at(-1)).toBe("terminated");
  });

  it("the run id is the instance id, so the same id cannot start twice", async () => {
    const { id, params } = newRun();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, id);
    await instance.modify(async (m) => {
      await mockBuild(m);
      await m.forceEventTimeout({ name: "wait-for-manager-approval" });
      await m.mockStepResult({ name: "mark-expired" }, "expired");
    });
    await env.SALES_REPORT_WORKFLOW.create({ id, params });
    await expect(env.SALES_REPORT_WORKFLOW.create({ id, params })).rejects.toThrow();
    await instance.waitForStatus("complete");
  });
});
