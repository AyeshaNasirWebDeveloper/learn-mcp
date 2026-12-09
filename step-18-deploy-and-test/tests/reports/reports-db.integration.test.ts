// Step 13: the report SQL (src/reports/store.ts) on the REAL Neon databases of
// the step-14 branch, through the Worker's own tenant helper forTenant() and
// connected AS stockroom_app (no BYPASSRLS). Run with `npm run test:db`.
//
// These transactions COMMIT (a guarded UPDATE can only be proven idempotent
// across real transactions). Every report row they create has a fresh random
// id, and afterAll deletes exactly those rows (owner role). Safety: the
// connection must be on NEON_DEV_BRANCH_ID, never an earlier step's branch.
// Company ids are read from the data and never printed.
//
// Proves on real Postgres with forced row-level security:
// - paging a year of orders with the keyset query reads every order exactly
//   once, and the totals equal one plain SQL aggregate over the same year;
// - the lifecycle running -> awaiting_approval -> published, and a second
//   publish changes nothing;
// - at most one open report per company and year (the partial unique index);
// - another company cannot see, publish, refuse, or create a report in it;
// - stockroom_app cannot DELETE or TRUNCATE reports;
// - the dedicated (enterprise) database has the same table and policy.
// Step 14 adds (migration 0013):
// - a period of whole months (period_start/period_end), one open report per
//   company and period, a multi-year period paged across the year boundary;
// - awaiting_confirmation: an answer is recorded ONCE, resume, cancel; the
//   CHECKs that tie a cancelled status to its cancelled_at;
// - another company cannot answer, resume or cancel a report.
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantDb } from "../../src/db";
import { START_CURSOR, summarize, yearPeriod, type Cursor, type PagePartial, type Period } from "../../src/reports/aggregate";
import { runIdFor, yearOfPeriod } from "../../src/reports/schemas";
import {
  INSERT_REPORT_SQL,
  REPORT_BY_RUN_SQL,
  countOrders,
  currentStatus,
  initReport,
  markAwaitingApproval,
  markAwaitingConfirmation,
  markCancelled,
  markConfirmationAnswered,
  markRefused,
  resumeAfterConfirmation,
  publishReport,
  readOrdersPage,
  saveSummaries,
  type RunRef,
} from "../../src/reports/store";

const enabled = Boolean(process.env.RUN_DB_TESTS && process.env.APP_DATABASE_URL && process.env.DATABASE_URL);
const PROTECTED = new Set(["br-falling-night-be9z9405", "br-sparkling-credit-be934jer", "br-dry-math-beut1k6m", "br-aged-band-bervnmpj", "br-blue-fire-bea8l9q8", "br-blue-paper-bezjtnxm", "br-shy-wind-beetwosf", "br-crimson-bonus-be5odyek", "br-autumn-firefly-bespm01r", "br-noisy-cherry-bevm0gk7", "br-misty-shape-beunk2x4"]);
const WANT_EXPR = "(org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text))";

function urlFor(base: string | undefined, database: string): string {
  const url = new URL(base ?? "postgresql://invalid");
  url.pathname = `/${database}`;
  return url.toString();
}

let owner: Client;
type Company = { orgId: string; userId: string; db: TenantDb; year: number };
let A: Company;
let B: Company;
const created: { orgId: string; runId: string }[] = [];

async function newReport(c: Company, yearOrPeriod: number | Period = c.year): Promise<RunRef & { reportId: string; period: Period }> {
  const period = typeof yearOrPeriod === "number" ? yearPeriod(yearOrPeriod) : yearOrPeriod;
  const reportId = crypto.randomUUID();
  const runId = runIdFor(reportId);
  created.push({ orgId: c.orgId, runId });
  await c.db.write((q) => q(INSERT_REPORT_SQL, [c.orgId, reportId, runId, c.userId, yearOfPeriod(period), period.start, period.end]));
  return { orgId: c.orgId, instanceId: runId, reportId, period };
}

async function pgCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "ok";
  } catch (error) {
    return String((error as { code?: string }).code ?? "unknown");
  }
}

describe.skipIf(!enabled)("sales report SQL on the real step-14 databases (as stockroom_app)", () => {
  beforeAll(async () => {
    owner = new Client({ connectionString: process.env.DATABASE_URL });
    await owner.connect();
    const [{ branch }] = (await owner.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    if (branch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED.has(branch)) throw new Error("not the step-14 branch: refusing to run");
    const app = new Client({ connectionString: process.env.APP_DATABASE_URL });
    await app.connect();
    const [{ who, br }] = (await app.query("SELECT current_user AS who, current_setting('neon.branch_id', true) AS br")).rows;
    await app.end();
    if (who !== "stockroom_app" || br !== branch) throw new Error("connector is not stockroom_app on the step-14 branch");
    // Two companies with orders, and the busiest year of each.
    const orgs = (
      await owner.query(
        `SELECT org_id, (SELECT extract(year FROM order_date)::int FROM public.orders o2 WHERE o2.org_id = o.org_id
                          GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1) AS year
           FROM public.orders o GROUP BY org_id HAVING count(*) > 0 ORDER BY org_id LIMIT 2`,
      )
    ).rows as { org_id: string; year: number }[];
    if (orgs.length < 2) throw new Error("the shared database needs two companies with orders");
    A = { orgId: orgs[0].org_id, userId: "reportTestUserA", db: forTenant(process.env.APP_DATABASE_URL!, orgs[0].org_id), year: orgs[0].year };
    B = { orgId: orgs[1].org_id, userId: "reportTestUserB", db: forTenant(process.env.APP_DATABASE_URL!, orgs[1].org_id), year: orgs[1].year };
    // Leftover open reports of earlier runs would block "one open per year".
    await owner.query(`UPDATE public.reports SET status = 'failed', stage = 'done', refusal_reason = 'test cleanup' WHERE requested_by LIKE 'reportTestUser%' AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`);
  });

  afterAll(async () => {
    for (const { orgId, runId } of created) {
      await owner.query("DELETE FROM public.reports WHERE org_id = $1 AND workflow_instance_id = $2", [orgId, runId]);
    }
    await owner?.end().catch(() => {});
  });

  it("pages through the year (small pages) reading every order once; totals equal one SQL aggregate", async () => {
    const run = await newReport(A);
    expect(await A.db.write((q) => initReport(q, { ...run, requestedBy: A.userId, year: A.year, period: run.period }))).toEqual({ kind: "ok", status: "running" });
    const partials: PagePartial[] = [];
    let cursor: Cursor | null = START_CURSOR;
    let before = 0;
    let page = 0;
    while (cursor !== null) {
      page += 1;
      const from: Cursor = cursor;
      const result = await A.db.write((q) => readOrdersPage(q, { ...run, period: run.period, cursor: from, page, ordersBefore: before, pageSize: 25 }));
      partials.push(result.partial);
      before += result.orders;
      cursor = result.next;
      if (page > 200) throw new Error("runaway pagination");
    }
    const summary = summarize(partials, run.period);
    const want = (
      await owner.query(
        `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity), 0)::int AS units,
                coalesce(sum(i.quantity * i.unit_price), 0)::text AS revenue, count(i.product_id)::int AS lines
           FROM public.orders o LEFT JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = $1 AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1)`,
        [A.orgId, A.year],
      )
    ).rows[0];
    expect(summary.totals.orders).toBe(want.orders);
    expect(summary.totals.units).toBe(want.units);
    expect(summary.totals.lines).toBe(want.lines);
    expect(summary.totals.revenue).toBe(Number(want.revenue));
    expect(want.orders).toBeGreaterThan(25); // more than one page really was read
    const byMonth = (await owner.query(
      `SELECT extract(month FROM order_date)::int AS m, count(*)::int AS n FROM public.orders
        WHERE org_id = $1 AND order_date >= make_date($2, 1, 1) AND order_date < make_date($2 + 1, 1, 1) GROUP BY 1`,
      [A.orgId, A.year],
    )).rows as { m: number; n: number }[];
    for (const { m, n } of byMonth) expect(summary.monthly[m - 1].orders, `month ${m}`).toBe(n);

    // Lifecycle: save, await, publish; a second publish changes nothing.
    expect(await A.db.write((q) => saveSummaries(q, run, summary))).toBe("running");
    expect(await A.db.write((q) => markAwaitingApproval(q, run))).toBe("awaiting_approval");
    expect(await A.db.write((q) => publishReport(q, run, "approverA", "2026-12-03T10:00:00.000Z"))).toBe("published");
    const [first] = (await A.db.read([{ text: REPORT_BY_RUN_SQL, params: [A.orgId, run.instanceId] }]))[0];
    expect(first).toMatchObject({ status: "published", approved_by: "approverA", pages_read: page, orders_counted: want.orders });
    expect(await A.db.write((q) => publishReport(q, run, "someoneElse", "2030-01-01T00:00:00.000Z"))).toBe("published");
    expect(await A.db.write((q) => markRefused(q, run, "late refusal"))).toBe("published");
    const [second] = (await A.db.read([{ text: REPORT_BY_RUN_SQL, params: [A.orgId, run.instanceId] }]))[0];
    expect(second.approved_by).toBe("approverA");
    expect(String(second.published_at)).toBe(String(first.published_at));
  });

  it("at most one open report per company and year; another year or company is independent", async () => {
    const open = await newReport(A, 2001);
    const duplicateId = crypto.randomUUID();
    expect(await pgCode(() => A.db.write((q) => q(INSERT_REPORT_SQL, [A.orgId, duplicateId, runIdFor(duplicateId), A.userId, 2001, "2001-01-01", "2002-01-01"])))).toBe("23505");
    await newReport(A, 2002);
    await newReport(B, 2001);
    // Once the first one ends, the year is free again.
    expect(await A.db.write((q) => markRefused(q, open, "test"))).toBe("refused");
    await newReport(A, 2001);
  });

  it("another company cannot see, publish, refuse or create a report in it (row-level security)", async () => {
    const run = await newReport(A, 2003);
    // B's connection, A's run id: not visible.
    expect((await B.db.read([{ text: REPORT_BY_RUN_SQL, params: [B.orgId, run.instanceId] }]))[0]).toEqual([]);
    expect((await B.db.read([{ text: REPORT_BY_RUN_SQL, params: [A.orgId, run.instanceId] }]))[0]).toEqual([]);
    // B cannot move it, even naming A's company in the parameters.
    expect(await B.db.write((q) => publishReport(q, { orgId: A.orgId, instanceId: run.instanceId }, "x", "2026-12-03T10:00:00.000Z"))).toBeNull();
    expect(await B.db.write((q) => markRefused(q, { orgId: A.orgId, instanceId: run.instanceId }, "x"))).toBeNull();
    const [row] = (await A.db.read([{ text: REPORT_BY_RUN_SQL, params: [A.orgId, run.instanceId] }]))[0];
    expect(row.status).toBe("running");
    // B cannot create a row for A (WITH CHECK).
    const forged = crypto.randomUUID();
    expect(await pgCode(() => B.db.write((q) => q(INSERT_REPORT_SQL, [A.orgId, forged, runIdFor(forged), B.userId, 2004, "2004-01-01", "2005-01-01"])))).toBe("42501");
    // init-report from B with A's run id: the UNIQUE instance id makes B's insert
    // do nothing, and B cannot see A's row, so it is a mismatch (the Workflow
    // then stops with a NonRetryableError) and A's row is unchanged.
    expect(await B.db.write((q) => initReport(q, { orgId: B.orgId, instanceId: run.instanceId, reportId: run.reportId, requestedBy: B.userId, year: 2003, period: yearPeriod(2003) }))).toEqual({ kind: "mismatch" });
    expect((await A.db.read([{ text: REPORT_BY_RUN_SQL, params: [A.orgId, run.instanceId] }]))[0][0]).toMatchObject({ status: "running", requested_by: A.userId });
    // B's order pages never contain A's orders.
    const page = await B.db.write((q) => readOrdersPage(q, { orgId: A.orgId, instanceId: run.instanceId, period: yearPeriod(A.year), cursor: START_CURSOR, page: 1, ordersBefore: 0 }));
    expect(page.orders).toBe(0);
  });

  it("the connector cannot DELETE or TRUNCATE reports", async () => {
    const run = await newReport(A, 2005);
    expect(await pgCode(() => A.db.write((q) => q("DELETE FROM public.reports WHERE org_id = $1 AND workflow_instance_id = $2", [A.orgId, run.instanceId])))).toBe("42501");
    expect(await pgCode(() => A.db.write((q) => q("TRUNCATE public.reports")))).toBe("42501");
  });

  it("a report cannot be published without summaries (CHECK), even by a direct UPDATE", async () => {
    const run = await newReport(A, 2006);
    // markAwaitingApproval needs saved summaries, so it leaves the row running.
    expect(await A.db.write((q) => markAwaitingApproval(q, run))).toBe("running");
    expect(
      await pgCode(() =>
        A.db.write((q) => q("UPDATE public.reports SET status = 'published', published_at = now(), approved_by = 'x', approved_at = now() WHERE org_id = $1 AND workflow_instance_id = $2", [A.orgId, run.instanceId])),
      ),
    ).toBe("23514");
  });

  // ---------- Step 14 ----------

  it("a multi-year period pages across the year boundary; months are keyed YYYY-MM and match SQL", async () => {
    const period = { start: `${A.year - 1}-07-01`, end: `${A.year}-07-01` };
    const run = await newReport(A, period);
    expect(await A.db.write((q) => initReport(q, { ...run, requestedBy: A.userId, year: null, period }))).toEqual({ kind: "ok", status: "running" });
    const partials: PagePartial[] = [];
    let cursor: Cursor | null = START_CURSOR;
    let before = 0;
    for (let page = 1; cursor !== null; page++) {
      const from: Cursor = cursor;
      const result = await A.db.write((q) => readOrdersPage(q, { ...run, period, cursor: from, page, ordersBefore: before, pageSize: 50 }));
      expect(result.status).toBe("running");
      partials.push(result.partial);
      before += result.orders;
      cursor = result.next;
      if (page > 400) throw new Error("runaway pagination");
    }
    const summary = summarize(partials, period);
    expect(summary.monthly.map((m) => m.period)[0]).toBe(`${A.year - 1}-07`);
    expect(summary.monthly).toHaveLength(12);
    const byMonth = (await owner.query(
      `SELECT to_char(order_date, 'YYYY-MM') AS k, count(*)::int AS n FROM public.orders
        WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date GROUP BY 1`,
      [A.orgId, period.start, period.end],
    )).rows as { k: string; n: number }[];
    for (const { k, n } of byMonth) expect(summary.monthly.find((m) => m.period === k)?.orders, k).toBe(n);
    expect(summary.totals.orders).toBe(await A.db.write((q) => countOrders(q, A.orgId, period)));
    expect(await A.db.write((q) => markCancelled(q, run, "test done", A.userId))).toBe("cancelled");
  });

  it("one open report per company and PERIOD: the same months twice is refused, other months are not", async () => {
    const period = { start: "2001-03-01", end: "2003-03-01" };
    await newReport(A, period);
    const dup = crypto.randomUUID();
    expect(await pgCode(() => A.db.write((q) => q(INSERT_REPORT_SQL, [A.orgId, dup, runIdFor(dup), A.userId, null, period.start, period.end])))).toBe("23505");
    await newReport(A, { start: "2001-03-01", end: "2003-04-01" });
    // A year column that does not match the period is refused (CHECK).
    const bad = crypto.randomUUID();
    expect(await pgCode(() => A.db.write((q) => q(INSERT_REPORT_SQL, [A.orgId, bad, runIdFor(bad), A.userId, 2001, "2001-03-01", "2002-03-01"])))).toBe("23514");
    // More than 36 months is refused (CHECK).
    const long = crypto.randomUUID();
    expect(await pgCode(() => A.db.write((q) => q(INSERT_REPORT_SQL, [A.orgId, long, runIdFor(long), A.userId, null, "2001-01-01", "2004-02-01"])))).toBe("23514");
  });

  it("confirmation: waiting, an answer recorded once, resume; then cancel is final and recorded", async () => {
    const run = await newReport(A, { start: "2005-01-01", end: "2006-07-01" });
    expect(await A.db.write((q) => markAwaitingConfirmation(q, run, 42))).toBe("awaiting_confirmation");
    expect(await A.db.write((q) => markConfirmationAnswered(q, run))).toBe(true);
    // A second answer is not outstanding any more: ignored.
    expect(await A.db.write((q) => markConfirmationAnswered(q, run))).toBe(false);
    expect(await A.db.write((q) => resumeAfterConfirmation(q, run))).toBe("running");
    // Once a page was read, it can never go back to waiting.
    await A.db.write((q) => readOrdersPage(q, { ...run, period: run.period, cursor: START_CURSOR, page: 1, ordersBefore: 0 }));
    expect(await A.db.write((q) => markAwaitingConfirmation(q, run, 1))).toBe("running");
    expect(await A.db.write((q) => markCancelled(q, run, "Cancelled by test.", A.userId))).toBe("cancelled");
    const [row] = (await A.db.read([{ text: REPORT_BY_RUN_SQL, params: [A.orgId, run.instanceId] }]))[0];
    expect(row).toMatchObject({ status: "cancelled", cancelled_by: A.userId, confirm_orders: 42, refusal_reason: "Cancelled by test." });
    expect(row.cancelled_at).not.toBeNull();
    // Final: nothing moves a cancelled report.
    expect(await A.db.write((q) => resumeAfterConfirmation(q, run))).toBe("cancelled");
    expect(await A.db.write((q) => markAwaitingApproval(q, run))).toBe("cancelled");
    expect(await A.db.write((q) => publishReport(q, run, "x", "2026-12-03T10:00:00.000Z"))).toBe("cancelled");
    // A direct UPDATE to cancelled without cancelled_at breaks the CHECK.
    const other = await newReport(A, { start: "2005-01-01", end: "2005-02-01" });
    expect(await pgCode(() => A.db.write((q) => q("UPDATE public.reports SET status = 'cancelled', stage = 'done', refusal_reason = 'x' WHERE org_id = $1 AND workflow_instance_id = $2", [A.orgId, other.instanceId])))).toBe("23514");
  });

  it("another company cannot answer, resume or cancel a report (row-level security)", async () => {
    const run = await newReport(A, { start: "2007-01-01", end: "2008-07-01" });
    expect(await A.db.write((q) => markAwaitingConfirmation(q, run, 5))).toBe("awaiting_confirmation");
    const foreign = { orgId: A.orgId, instanceId: run.instanceId };
    expect(await B.db.write((q) => markConfirmationAnswered(q, foreign))).toBe(false);
    expect(await B.db.write((q) => resumeAfterConfirmation(q, foreign))).toBeNull();
    expect(await B.db.write((q) => markCancelled(q, foreign, "x", B.userId))).toBeNull();
    expect(await B.db.write((q) => currentStatus(q, foreign))).toBeNull();
    expect(await A.db.write((q) => currentStatus(q, run))).toBe("awaiting_confirmation");
    const [row] = (await A.db.read([{ text: REPORT_BY_RUN_SQL, params: [A.orgId, run.instanceId] }]))[0];
    expect(row.confirm_answered_at).toBeNull();
    expect(await A.db.write((q) => markCancelled(q, run, "test done", A.userId))).toBe("cancelled");
  });

  it("both tenant databases have the reports table with forced RLS and the reviewed policy", async () => {
    for (const database of ["neondb", "stockroom_enterprise"]) {
      const c = new Client({ connectionString: urlFor(process.env.DATABASE_URL, database) });
      await c.connect();
      try {
        const rows = (
          await c.query(
            `SELECT c.relrowsecurity, c.relforcerowsecurity, p.polname, pg_get_expr(p.polqual, p.polrelid) AS using_expr,
                    pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr,
                    (SELECT version FROM public.schema_migrations WHERE version = '0013') AS migrated
               FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
              WHERE c.oid = 'public.reports'::regclass`,
          )
        ).rows;
        // Step 14: the 0013 columns and CHECKs exist in every tenant database.
        const checks = (await c.query(
          `SELECT conname FROM pg_constraint WHERE conrelid = 'public.reports'::regclass AND contype = 'c' AND conname = ANY($1) ORDER BY 1`,
          [["reports_cancel_recorded", "reports_confirmation_recorded", "reports_period_valid", "reports_reason_required", "reports_status_valid", "reports_year_matches_period"]],
        )).rows.map((r) => r.conname);
        expect(checks, database).toHaveLength(6);
        expect(rows, database).toEqual([
          { relrowsecurity: true, relforcerowsecurity: true, polname: "tenant_isolation", using_expr: WANT_EXPR, check_expr: WANT_EXPR, migrated: "0013" },
        ]);
      } finally {
        await c.end();
      }
    }
  });
});
