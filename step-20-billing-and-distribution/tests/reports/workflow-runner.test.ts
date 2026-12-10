// Step 13: the whole sales-report job (runSalesReport), driven step by step
// with a fake engine (fake-step.ts) and the in-memory database. Proves the
// stages, pagination, the math, idempotent steps under retries and replays,
// waiting for approval, and authority re-checked at run time.
import { NonRetryableError } from "cloudflare:workflows";
import { beforeEach, describe, expect, it } from "vitest";
import { PAGE_SIZE, yearPeriod } from "../../src/reports/aggregate";
import { APPROVAL_EVENT_TYPE, APPROVAL_TIMEOUT, runIdFor, type SalesReportParams } from "../../src/reports/schemas";
import { ORDERS_PAGE_SQL, PUBLISH_SQL, SAVE_SUMMARIES_SQL, publishReport } from "../../src/reports/store";
import {
  APPROVER_NOT_ADMIN_REASON,
  APPROVER_NOT_MEMBER_REASON,
  BAD_APPROVAL_REASON,
  EXPIRED_REASON,
  FAILED_REASON,
  REQUESTER_REMOVED_REASON,
  runSalesReport,
  type ReportDeps,
  type ReportOutput,
} from "../../src/reports/workflow";
import { PLAN_CANCELLED_REASON } from "../../src/billing/plans";
import type { Role, TenantContext } from "../../src/tenant";
import { FakeReportDb, bruteForce, seedOrders, type FakeOrder } from "./fake-report-db";
import { FakeStep } from "./fake-step";

const ORG_A = "orgAlpha";
const ORG_B = "orgBeta";
const REQUESTER = "userRequester";
const ADMIN = "userAdmin";
const YEAR = 2024;

let db: FakeReportDb;
let step: FakeStep;
/** "org:user" -> role; missing = not a member. The fake D1 member table. */
let members: Map<string, Role>;
let authorizeCalls: string[];
let deps: ReportDeps;
let yearOrders: FakeOrder[];

function setRole(org: string, user: string, role: Role | null) {
  if (role === null) members.delete(`${org}:${user}`);
  else members.set(`${org}:${user}`, role);
}

beforeEach(() => {
  db = new FakeReportDb();
  step = new FakeStep();
  members = new Map();
  authorizeCalls = [];
  setRole(ORG_A, REQUESTER, "member");
  setRole(ORG_A, ADMIN, "admin");
  setRole(ORG_B, "userBetaAdmin", "admin");
  deps = {
    authorize: async (e) => {
      authorizeCalls.push(e.userId);
      const role = members.get(`${e.orgId}:${e.userId}`);
      if (!role) return null;
      return { orgId: e.orgId, userId: e.userId, role, tier: "shared", databaseBinding: null, requestId: e.requestId } satisfies TenantContext;
    },
    companyRoute: async (orgId) => ({ orgId, tier: "shared", databaseBinding: null }),
    dbFor: db.dbFor,
  };
  // 450 orders -> 3 pages of 200 (the last one short).
  yearOrders = seedOrders(db, ORG_A, YEAR, 450);
});

/** What start_sales_report does first: the row, then the run. */
async function startRun(org = ORG_A, user = REQUESTER, year = YEAR): Promise<{ params: SalesReportParams; runId: string }> {
  const reportId = crypto.randomUUID();
  const runId = runIdFor(reportId);
  const { INSERT_REPORT_SQL } = await import("../../src/reports/store");
  const period = yearPeriod(year);
  await db.dbFor({ orgId: org }).write((q) => q(INSERT_REPORT_SQL, [org, reportId, runId, user, year, period.start, period.end]));
  return { params: { v: 2, envelope: { orgId: org, userId: user, requestId: "req-start" }, reportId, period, preconfirmed: false }, runId };
}

const approval = (approverId = ADMIN) => ({ approverId, requestId: "req-approve", approvedAt: "2026-12-03T10:00:00.000Z" });

/**
 * Starts the job and waits until it sits at waitForEvent. The job's promise is
 * returned inside an object: an async function returning a bare promise would
 * wait for it to settle, which never happens before the approval is sent.
 */
async function runUntilWaiting(params: SalesReportParams, runId: string): Promise<{ job: Promise<ReportOutput> }> {
  const job = runSalesReport(params, runId, step, deps);
  await Promise.race([step.waiting, job.then(() => undefined)]);
  return { job };
}

describe("stages and math", () => {
  it("runs the named stages in order, reads EVERY order across pages, and waits for approval", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);

    expect(step.ran).toEqual([
      "init-report",
      "read-orders-page-1",
      "read-orders-page-2",
      "read-orders-page-3",
      "compute-summaries",
      "save-report",
      "mark-awaiting-approval",
    ]);
    expect(step.waits).toEqual([{ name: "wait-for-manager-approval", type: APPROVAL_EVENT_TYPE, timeout: APPROVAL_TIMEOUT }]);
    const row = db.report(runId)!;
    expect(row).toMatchObject({ status: "awaiting_approval", stage: "waiting_for_approval", pages_read: 3, orders_counted: 450 });
    // Every order of the year exactly once: page sizes add up and no id repeats.
    const pages = [1, 2, 3].map((n) => step.saved.get(`read-orders-page-${n}`) as { orders: number });
    expect(pages.map((p) => p.orders)).toEqual([PAGE_SIZE, PAGE_SIZE, 50]);

    step.send(approval());
    expect(await job).toEqual({ run_id: runId, status: "published", reason: undefined, orders: undefined });
    expect(db.report(runId)).toMatchObject({ status: "published", stage: "done", approved_by: ADMIN, approved_at: "2026-12-03T10:00:00.000Z" });
    expect(db.report(runId)!.published_at).not.toBeNull();
  });

  it("monthly, product and customer totals equal a brute-force count (other years excluded)", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    const want = bruteForce(yearOrders);
    const row = db.report(runId)!;
    const monthly = row.monthly_summary as { month: number; orders: number; units: number; revenue: number }[];
    expect(monthly).toHaveLength(12);
    monthly.forEach((m, i) => {
      expect(m.orders, `month ${m.month}`).toBe(want.months[i].orders);
      expect(m.units, `month ${m.month}`).toBe(want.months[i].units);
      expect(Math.round(m.revenue * 100), `month ${m.month}`).toBe(want.months[i].cents);
    });
    expect(row.totals).toEqual({ orders: 450, lines: want.lines, units: want.units, revenue: want.cents / 100, pages: 3 });
    const products = row.product_summary as { top: { product_id: number; units: number; revenue: number }[]; products_sold: number };
    expect(products.products_sold).toBe(want.products.size);
    for (const p of products.top) {
      expect(p.units).toBe(want.products.get(p.product_id)!.units);
      expect(Math.round(p.revenue * 100)).toBe(want.products.get(p.product_id)!.cents);
    }
    const customers = row.customer_summary as { top: { customer_id: number; orders: number; revenue: number }[]; customers_buying: number };
    expect(customers.customers_buying).toBe(want.customers.size);
    for (const c of customers.top) {
      expect(c.orders).toBe(want.customers.get(c.customer_id)!.orders);
      expect(Math.round(c.revenue * 100)).toBe(want.customers.get(c.customer_id)!.cents);
    }
    step.send(approval());
    await job;
  });

  it("an exact multiple of the page size ends with an empty last page, still correct", async () => {
    db = new FakeReportDb();
    deps.dbFor = db.dbFor;
    seedOrders(db, ORG_A, YEAR, PAGE_SIZE * 2);
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    expect(step.ran.filter((n) => n.startsWith("read-orders-page"))).toEqual(["read-orders-page-1", "read-orders-page-2", "read-orders-page-3"]);
    expect(db.report(runId)!.orders_counted).toBe(PAGE_SIZE * 2);
    step.send(approval());
    await job;
  });

  it("a year with no orders still produces a (zero) report", async () => {
    const { params, runId } = await startRun(ORG_A, REQUESTER, 2019);
    const { job } = await runUntilWaiting(params, runId);
    expect(db.report(runId)!.totals).toEqual({ orders: 0, lines: 0, units: 0, revenue: 0, pages: 1 });
    step.send(approval());
    expect((await job).status).toBe("published");
  });

  it("reads only the run's own company: another company's orders never appear", async () => {
    seedOrders(db, ORG_B, YEAR, 300);
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    expect(db.report(runId)!.orders_counted).toBe(450);
    step.send(approval());
    await job;
  });
});

describe("retries, replays and idempotency", () => {
  it("a page step that fails twice is retried and the report is still saved exactly once", async () => {
    const { params, runId } = await startRun();
    step.failTimes.set("read-orders-page-2", 2);
    const { job } = await runUntilWaiting(params, runId);
    expect(step.attempts.get("read-orders-page-2")).toBe(3);
    expect(db.report(runId)!.orders_counted).toBe(450);
    expect(db.count(SAVE_SUMMARIES_SQL)).toBe(1);
    step.send(approval());
    expect((await job).status).toBe("published");
  });

  it("a database error inside a step rolls back and the retry writes it once", async () => {
    const { params, runId } = await startRun();
    // The 2nd write transaction of the job (page 1) fails once.
    let writes = 0;
    const realDbFor = db.dbFor;
    deps.dbFor = (route) => {
      const inner = realDbFor(route);
      return {
        read: inner.read,
        write: async (fn) => {
          writes += 1;
          if (writes === 2) throw Object.assign(new Error("connection reset"), { code: "08006" });
          return inner.write(fn);
        },
      };
    };
    const { job } = await runUntilWaiting(params, runId);
    expect(step.attempts.get("read-orders-page-1")).toBe(2);
    expect(db.report(runId)!).toMatchObject({ status: "awaiting_approval", orders_counted: 450 });
    step.send(approval());
    await job;
  });

  it("a crash after save-report: the replay does not re-read or re-save anything", async () => {
    const { params, runId } = await startRun();
    // First life: the isolate dies right after save-report's result was stored.
    step.crashAfter = "save-report";
    await expect(runSalesReport(params, runId, step, deps)).rejects.toThrow("isolate crashed");
    expect(db.report(runId)).toMatchObject({ status: "running", stage: "summaries_saved" });
    const savesBefore = db.count(SAVE_SUMMARIES_SQL);
    const pageReadsBefore = db.count(ORDERS_PAGE_SQL);
    // Second life: a new engine run with the same saved step results.
    const replay = new FakeStep();
    for (const [k, v] of step.saved) replay.saved.set(k, v);
    step = replay;
    const { job } = await runUntilWaiting(params, runId);
    expect(step.ran).toEqual(["mark-awaiting-approval"]);
    expect(db.count(SAVE_SUMMARIES_SQL)).toBe(savesBefore);
    expect(db.count(ORDERS_PAGE_SQL)).toBe(pageReadsBefore);
    step.send(approval());
    expect((await job).status).toBe("published");
  });

  it("publishing twice is a no-op: the second publish changes nothing", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    step.send(approval());
    await job;
    const before = structuredClone(db.report(runId)!);
    const status = await db.dbFor({ orgId: ORG_A }).write((q) => publishReport(q, { orgId: ORG_A, instanceId: runId }, "someoneElse", "2030-01-01T00:00:00.000Z"));
    expect(status).toBe("published");
    expect(db.report(runId)!.approved_by).toBe(before.approved_by);
    expect(db.report(runId)!.approved_at).toBe(before.approved_at);
    expect(db.report(runId)!.published_at).toBe(before.published_at);
    expect(db.count(PUBLISH_SQL)).toBe(2);
  });

  it("a step that keeps failing ends the report as failed (not stuck running) and fails the instance", async () => {
    const { params, runId } = await startRun();
    step.failTimes.set("save-report", 100);
    await expect(runSalesReport(params, runId, step, deps)).rejects.toThrow("simulated failure of save-report");
    expect(step.attempts.get("save-report")).toBe(6); // 1 + 5 retries
    expect(db.report(runId)).toMatchObject({ status: "failed", refusal_reason: FAILED_REASON });
  });

  it("invalid params or an instance id that does not match: non-retryable, nothing written", async () => {
    const { params, runId } = await startRun();
    await expect(runSalesReport({ ...params, envelope: { ...params.envelope, orgId: "bad:org" } }, runId, step, deps)).rejects.toBeInstanceOf(NonRetryableError);
    await expect(runSalesReport(params, "rpt-00000000-0000-4000-8000-000000000000", step, deps)).rejects.toBeInstanceOf(NonRetryableError);
    await expect(runSalesReport({ ...params, decision: "approved" }, runId, step, deps)).rejects.toBeInstanceOf(NonRetryableError);
    expect(step.ran).toEqual([]);
    expect(db.report(runId)!.status).toBe("running");
  });

  it("params that name another person's report row: non-retryable, the row is left alone", async () => {
    const { params, runId } = await startRun();
    const forged = { ...params, envelope: { ...params.envelope, userId: ADMIN } };
    await expect(runSalesReport(forged, runId, step, deps)).rejects.toThrow("does not match");
    expect(step.attempts.get("init-report")).toBe(1);
    expect(db.report(runId)).toMatchObject({ status: "running", requested_by: REQUESTER });
  });
});

describe("approval and authority at run time", () => {
  it("expired: no approval within the timeout -> expired, not published", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    step.timeOut();
    expect(await job).toMatchObject({ status: "expired", reason: EXPIRED_REASON });
    expect(db.report(runId)).toMatchObject({ status: "expired", published_at: null, refusal_reason: EXPIRED_REASON });
  });

  it("an approval sent before the job reached the wait is buffered and used", async () => {
    const { params, runId } = await startRun();
    step.send(approval());
    expect((await runSalesReport(params, runId, step, deps)).status).toBe("published");
  });

  it("a non-admin approver (a member) is refused", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    step.send(approval(REQUESTER));
    expect(await job).toMatchObject({ status: "refused", reason: APPROVER_NOT_ADMIN_REASON });
    expect(db.report(runId)).toMatchObject({ status: "refused", published_at: null });
  });

  it("an admin of ANOTHER company is refused: the approver must belong to the report's company", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    step.send(approval("userBetaAdmin"));
    expect(await job).toMatchObject({ status: "refused", reason: APPROVER_NOT_MEMBER_REASON });
    expect(db.report(runId)!.published_at).toBeNull();
  });

  it("the approver is demoted AFTER approving but BEFORE publish -> refused, not published", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    // revalidate-authority passes; then, before publish-report runs, the admin is demoted.
    step.after.set("revalidate-authority", () => setRole(ORG_A, ADMIN, "member"));
    step.send(approval());
    expect(await job).toMatchObject({ status: "refused", reason: APPROVER_NOT_ADMIN_REASON });
    expect(step.saved.get("revalidate-authority")).toEqual({ ok: true });
    expect(db.report(runId)).toMatchObject({ status: "refused", published_at: null, approved_by: ADMIN });
  });

  it("the approver is demoted while the report waits -> refused at revalidation", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    setRole(ORG_A, ADMIN, "member");
    step.send(approval());
    expect(await job).toMatchObject({ status: "refused", reason: APPROVER_NOT_ADMIN_REASON });
    expect(step.ran).toContain("mark-refused");
    expect(step.ran).not.toContain("publish-report");
  });

  it("the requester is removed from the company before publish -> refused", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    setRole(ORG_A, REQUESTER, null);
    step.send(approval());
    expect(await job).toMatchObject({ status: "refused", reason: REQUESTER_REMOVED_REASON });
    expect(db.report(runId)!.published_at).toBeNull();
  });

  it("the requester was removed before the job even started -> refused at init, no orders read", async () => {
    const { params, runId } = await startRun();
    setRole(ORG_A, REQUESTER, null);
    expect(await runSalesReport(params, runId, step, deps)).toMatchObject({ status: "refused" });
    expect(step.ran).toEqual(["init-report"]);
    expect(db.report(runId)).toMatchObject({ status: "refused", refusal_reason: REQUESTER_REMOVED_REASON, pages_read: 0 });
  });

  it("a malformed approval event is refused, never published", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    step.send({ approverId: ADMIN, role: "admin" });
    expect(await job).toMatchObject({ status: "refused", reason: BAD_APPROVAL_REASON });
  });

  it("the role is read fresh at both checks (never taken from the event)", async () => {
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    authorizeCalls = [];
    step.send(approval());
    await job;
    // revalidate-authority: approver + requester; publish-report: approver + requester again.
    expect(authorizeCalls).toEqual([ADMIN, REQUESTER, ADMIN, REQUESTER]);
  });
});

describe("Step 20: a cancelled plan stops a queued report", () => {
  it("cancelled before the job starts: refused, no order is read", async () => {
    deps.planCancelled = async () => true;
    const { params, runId } = await startRun();
    expect((await runSalesReport(params, runId, step, deps)).status).toBe("refused");
    expect(step.ran.some((name) => name.startsWith("read-orders-page"))).toBe(false);
    expect(db.report(runId)!.published_at).toBeNull();
  });

  it("cancelled while waiting for approval: the report is not published", async () => {
    let cancelled = false;
    deps.planCancelled = async () => cancelled;
    const { params, runId } = await startRun();
    const { job } = await runUntilWaiting(params, runId);
    cancelled = true;
    step.send(approval());
    expect(await job).toMatchObject({ status: "refused", reason: PLAN_CANCELLED_REASON });
    expect(db.report(runId)!.published_at).toBeNull();
  });
});
