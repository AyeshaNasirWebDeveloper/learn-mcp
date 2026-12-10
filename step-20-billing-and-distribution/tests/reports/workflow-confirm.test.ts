// Step 14: the range confirmation inside the sales-report job (runSalesReport),
// driven step by step with the fake engine and the in-memory database.
//
// A period longer than 12 months asks the requester first: the job counts the
// orders, marks the row awaiting_confirmation (the task shows input_required)
// and waits with waitForEvent in 5-minute rounds. The answer (sent by
// tasks/update) is re-checked in D1 at the moment the job acts on it:
//   - confirm from the requester, still a member      -> build the report
//   - decline                                         -> cancelled, nothing read
//   - an answer from anyone else                      -> cancelled, nothing read
//   - the requester was removed (answering or not)    -> cancelled
//   - no answer in 24 rounds (2 hours)                -> cancelled
import { beforeEach, describe, expect, it } from "vitest";
import { yearPeriod, type Period } from "../../src/reports/aggregate";
import {
  CONFIRMATION_EVENT_TYPE,
  CONFIRMATION_ROUND,
  CONFIRMATION_ROUNDS,
  runIdFor,
  yearOfPeriod,
  type SalesReportParams,
} from "../../src/reports/schemas";
import { INSERT_REPORT_SQL, MARK_CANCELLED_SQL, ORDERS_PAGE_SQL } from "../../src/reports/store";
import {
  BAD_CONFIRMATION_REASON,
  CONFIRMATION_DECLINED_REASON,
  NO_ANSWER_REASON,
  NOT_REQUESTER_REASON,
  REQUESTER_REMOVED_WHILE_WAITING_REASON,
  decideConfirmation,
  runSalesReport,
  type ReportDeps,
  type ReportOutput,
} from "../../src/reports/workflow";
import type { Role, TenantContext } from "../../src/tenant";
import { FakeReportDb, seedOrders } from "./fake-report-db";
import { FakeStep } from "./fake-step";

const ORG_A = "orgAlpha";
const ORG_B = "orgBeta";
const REQUESTER = "userRequester";
const ADMIN = "userAdmin";
/** 18 months: January 2024 to June 2025. */
const LONG: Period = { start: "2024-01-01", end: "2025-07-01" };

let db: FakeReportDb;
let step: FakeStep;
let members: Map<string, Role>;
let deps: ReportDeps;

function setRole(org: string, user: string, role: Role | null) {
  if (role === null) members.delete(`${org}:${user}`);
  else members.set(`${org}:${user}`, role);
}

beforeEach(() => {
  db = new FakeReportDb();
  step = new FakeStep();
  members = new Map();
  setRole(ORG_A, REQUESTER, "member");
  setRole(ORG_A, ADMIN, "admin");
  setRole(ORG_B, REQUESTER, "admin"); // the same person id in another company proves nothing
  deps = {
    authorize: async (e) => {
      const role = members.get(`${e.orgId}:${e.userId}`);
      if (!role) return null;
      return { orgId: e.orgId, userId: e.userId, role, tier: "shared", databaseBinding: null, requestId: e.requestId } satisfies TenantContext;
    },
    companyRoute: async (orgId) => ({ orgId, tier: "shared", databaseBinding: null }),
    dbFor: db.dbFor,
  };
  // 2024: 450 orders (+1 on 2023-12-31 and +1 on 2025-01-01, from seedOrders).
  seedOrders(db, ORG_A, 2024, 450);
});

async function startRun(period: Period = LONG, preconfirmed = false): Promise<{ params: SalesReportParams; runId: string }> {
  const reportId = crypto.randomUUID();
  const runId = runIdFor(reportId);
  await db.dbFor({ orgId: ORG_A }).write((q) => q(INSERT_REPORT_SQL, [ORG_A, reportId, runId, REQUESTER, yearOfPeriod(period), period.start, period.end]));
  return { params: { v: 2, envelope: { orgId: ORG_A, userId: REQUESTER, requestId: "req-start" }, reportId, period, preconfirmed }, runId };
}

const answer = (decision: "confirm" | "decline", responderId = REQUESTER) => ({ responderId, requestId: "req-update", decision, answeredAt: "2026-12-03T10:00:00.000Z" });

async function untilWaiting(params: SalesReportParams, runId: string): Promise<{ job: Promise<ReportOutput> }> {
  const job = runSalesReport(params, runId, step, deps);
  await Promise.race([step.waiting, job.then(() => undefined)]);
  return { job };
}
const pagesRead = () => step.ran.filter((n) => n.startsWith("read-orders-page-")).length;

describe("asking for confirmation", () => {
  it("a period over 12 months counts the orders, waits as awaiting_confirmation, and reads NOTHING yet", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    expect(step.ran).toEqual(["init-report", "ask-range-confirmation"]);
    expect(step.waits).toEqual([{ name: "wait-for-range-confirmation-1", type: CONFIRMATION_EVENT_TYPE, timeout: CONFIRMATION_ROUND }]);
    // 450 in 2024 + the one on 2025-01-01; the one in 2023 is outside.
    expect(db.report(runId)).toMatchObject({ status: "awaiting_confirmation", stage: "waiting_for_confirmation", confirm_orders: 451, pages_read: 0 });
    expect(db.count(ORDERS_PAGE_SQL)).toBe(0);
    step.send(answer("decline"), CONFIRMATION_EVENT_TYPE);
    await job;
  });

  it("12 months or less, and a pre-confirmed fallback run, never ask", async () => {
    for (const [period, pre] of [[yearPeriod(2024), false], [{ start: "2024-03-01", end: "2025-03-01" }, false], [LONG, true]] as const) {
      step = new FakeStep();
      const { params, runId } = await startRun(period, pre);
      const { job } = await untilWaiting(params, runId);
      expect(step.ran, JSON.stringify(period)).not.toContain("ask-range-confirmation");
      expect(step.waits.map((w) => w.name)).toEqual(["wait-for-manager-approval"]);
      expect(db.report(runId)!.status).toBe("awaiting_approval");
      step.timeOut();
      await job;
    }
  });
});

describe("the answer, re-checked in D1 when it arrives", () => {
  it("confirm from the requester: resumes, reads EVERY order of the 18 months, and waits for approval", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    const approvalWait = step.nextWait();
    step.send(answer("confirm"), CONFIRMATION_EVENT_TYPE);
    await Promise.race([approvalWait, job]);
    expect(step.ran.slice(0, 3)).toEqual(["init-report", "ask-range-confirmation", "apply-range-confirmation"]);
    const row = db.report(runId)!;
    expect(row).toMatchObject({ status: "awaiting_approval", orders_counted: 451, pages_read: 3 });
    const monthly = row.monthly_summary as { period: string; orders: number }[];
    expect(monthly).toHaveLength(18);
    expect(monthly[0].period).toBe("2024-01");
    expect(monthly[17].period).toBe("2025-06");
    expect(monthly.find((m) => m.period === "2025-01")!.orders).toBe(1);
    step.timeOut();
    expect((await job).status).toBe("expired");
  });

  it("decline: cancelled with a clear reason, by the requester, and no order is read", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    step.send(answer("decline"), CONFIRMATION_EVENT_TYPE);
    expect(await job).toMatchObject({ run_id: runId, status: "cancelled", reason: CONFIRMATION_DECLINED_REASON });
    expect(db.report(runId)).toMatchObject({ status: "cancelled", refusal_reason: CONFIRMATION_DECLINED_REASON, cancelled_by: REQUESTER });
    expect(pagesRead()).toBe(0);
  });

  it("an answer from someone else (even an admin of the company) is not accepted: cancelled, nothing read", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    step.send(answer("confirm", ADMIN), CONFIRMATION_EVENT_TYPE);
    expect(await job).toMatchObject({ status: "cancelled", reason: NOT_REQUESTER_REASON });
    expect(db.report(runId)!.cancelled_by).toBeNull();
    expect(pagesRead()).toBe(0);
  });

  it("a malformed answer is not accepted", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    step.send({ responderId: REQUESTER, decision: "sure" }, CONFIRMATION_EVENT_TYPE);
    expect(await job).toMatchObject({ status: "cancelled", reason: BAD_CONFIRMATION_REASON });
    expect(pagesRead()).toBe(0);
  });

  it("the requester was removed, then answered 'confirm': the fresh D1 read wins, cancelled", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    setRole(ORG_A, REQUESTER, null);
    step.send(answer("confirm"), CONFIRMATION_EVENT_TYPE);
    expect(await job).toMatchObject({ status: "cancelled", reason: REQUESTER_REMOVED_WHILE_WAITING_REASON });
    expect(pagesRead()).toBe(0);
  });

  it("decideConfirmation is pure and checks responder, membership and decision in that order", () => {
    const member = { orgId: ORG_A, userId: REQUESTER, role: "member", tier: "shared", databaseBinding: null, requestId: "r" } as const;
    expect(decideConfirmation(null, REQUESTER, member)).toEqual({ ok: false, reason: BAD_CONFIRMATION_REASON });
    expect(decideConfirmation(answer("confirm", ADMIN), REQUESTER, member)).toEqual({ ok: false, reason: NOT_REQUESTER_REASON });
    expect(decideConfirmation(answer("confirm"), REQUESTER, null)).toEqual({ ok: false, reason: REQUESTER_REMOVED_WHILE_WAITING_REASON });
    expect(decideConfirmation(answer("decline"), REQUESTER, member)).toEqual({ ok: false, reason: CONFIRMATION_DECLINED_REASON });
    expect(decideConfirmation(answer("confirm"), REQUESTER, member)).toEqual({ ok: true });
  });
});

describe("while waiting", () => {
  it("each quiet round re-checks the requester; removed between rounds -> cancelled at the next check", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    // Round 1 passes without an answer: still a member, keep waiting.
    const next = step.nextWait();
    step.timeOutOnce();
    await next;
    expect(step.ran).toContain("check-requester-1");
    expect(step.waits.map((w) => w.name)).toEqual(["wait-for-range-confirmation-1", "wait-for-range-confirmation-2"]);
    expect(db.report(runId)!.status).toBe("awaiting_confirmation");
    // Removed from the company; round 2 passes without an answer.
    setRole(ORG_A, REQUESTER, null);
    step.timeOutOnce();
    expect(await job).toMatchObject({ status: "cancelled", reason: REQUESTER_REMOVED_WHILE_WAITING_REASON });
    expect(db.report(runId)).toMatchObject({ status: "cancelled", refusal_reason: REQUESTER_REMOVED_WHILE_WAITING_REASON });
    expect(pagesRead()).toBe(0);
  });

  it("no answer at all: after the last round (2 hours) the report is cancelled", async () => {
    const { params, runId } = await startRun();
    step.timeOut(); // every round times out
    expect(await runSalesReport(params, runId, step, deps)).toMatchObject({ status: "cancelled", reason: NO_ANSWER_REASON });
    expect(step.waits).toHaveLength(CONFIRMATION_ROUNDS);
    expect(step.ran.filter((n) => n.startsWith("check-requester-"))).toHaveLength(CONFIRMATION_ROUNDS);
    expect(db.report(runId)).toMatchObject({ status: "cancelled", refusal_reason: NO_ANSWER_REASON });
  });

  it("cancelled by tasks/cancel while waiting: the next check sees it and the job stops, writing nothing", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    await db.dbFor({ orgId: ORG_A }).write((q) => q(MARK_CANCELLED_SQL, [ORG_A, runId, "Cancelled by the requester.", REQUESTER]));
    step.timeOutOnce();
    expect(await job).toMatchObject({ status: "cancelled" });
    expect(db.report(runId)).toMatchObject({ status: "cancelled", refusal_reason: "Cancelled by the requester." });
    expect(pagesRead()).toBe(0);
  });

  it("a replay after a crash while waiting does not ask twice (saved steps are not run again)", async () => {
    const { params, runId } = await startRun();
    const { job } = await untilWaiting(params, runId);
    step.send(answer("decline"), CONFIRMATION_EVENT_TYPE);
    await job;
    const ranBefore = [...step.ran];
    // Replay with the same saved state: every step returns its saved result.
    expect(await runSalesReport(params, runId, step, deps)).toMatchObject({ status: "cancelled" });
    expect(step.ran).toEqual(ranBefore);
  });
});

describe("cancelled while building", () => {
  it("a report cancelled between pages stops at the next page and never saves summaries", async () => {
    const { params, runId } = await startRun(yearPeriod(2024));
    step.after.set("read-orders-page-1", async () => {
      await db.dbFor({ orgId: ORG_A }).write((q) => q(MARK_CANCELLED_SQL, [ORG_A, runId, "Cancelled by an admin.", ADMIN]));
    });
    expect(await runSalesReport(params, runId, step, deps)).toMatchObject({ status: "cancelled" });
    // Page 2's step sees the cancelled status and stops the job: no summaries, no approval wait.
    expect(step.ran).toEqual(["init-report", "read-orders-page-1", "read-orders-page-2"]);
    expect(step.waits).toEqual([]);
    expect(db.report(runId)).toMatchObject({ status: "cancelled", monthly_summary: null, cancelled_by: ADMIN });
  });
});
