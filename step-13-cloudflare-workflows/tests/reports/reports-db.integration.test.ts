// Step 13: the report SQL (src/reports/store.ts) on the REAL Neon databases of
// the step-13 branch, through the Worker's own tenant helper forTenant() and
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
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantDb } from "../../src/db";
import { START_CURSOR, summarize, type Cursor, type PagePartial } from "../../src/reports/aggregate";
import { runIdFor } from "../../src/reports/schemas";
import {
  INSERT_REPORT_SQL,
  REPORT_BY_RUN_SQL,
  initReport,
  markAwaitingApproval,
  markRefused,
  publishReport,
  readOrdersPage,
  saveSummaries,
  type RunRef,
} from "../../src/reports/store";

const enabled = Boolean(process.env.RUN_DB_TESTS && process.env.APP_DATABASE_URL && process.env.DATABASE_URL);
const PROTECTED = new Set(["br-falling-night-be9z9405", "br-sparkling-credit-be934jer", "br-dry-math-beut1k6m", "br-aged-band-bervnmpj", "br-blue-fire-bea8l9q8", "br-blue-paper-bezjtnxm", "br-shy-wind-beetwosf", "br-crimson-bonus-be5odyek"]);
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

async function newReport(c: Company, year = c.year): Promise<RunRef & { reportId: string }> {
  const reportId = crypto.randomUUID();
  const runId = runIdFor(reportId);
  created.push({ orgId: c.orgId, runId });
  await c.db.write((q) => q(INSERT_REPORT_SQL, [c.orgId, reportId, runId, c.userId, year]));
  return { orgId: c.orgId, instanceId: runId, reportId };
}

async function pgCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "ok";
  } catch (error) {
    return String((error as { code?: string }).code ?? "unknown");
  }
}

describe.skipIf(!enabled)("sales report SQL on the real step-13 databases (as stockroom_app)", () => {
  beforeAll(async () => {
    owner = new Client({ connectionString: process.env.DATABASE_URL });
    await owner.connect();
    const [{ branch }] = (await owner.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    if (branch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED.has(branch)) throw new Error("not the step-13 branch: refusing to run");
    const app = new Client({ connectionString: process.env.APP_DATABASE_URL });
    await app.connect();
    const [{ who, br }] = (await app.query("SELECT current_user AS who, current_setting('neon.branch_id', true) AS br")).rows;
    await app.end();
    if (who !== "stockroom_app" || br !== branch) throw new Error("connector is not stockroom_app on the step-13 branch");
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
    await owner.query(`UPDATE public.reports SET status = 'failed', stage = 'done', refusal_reason = 'test cleanup' WHERE requested_by LIKE 'reportTestUser%' AND status IN ('running', 'awaiting_approval')`);
  });

  afterAll(async () => {
    for (const { orgId, runId } of created) {
      await owner.query("DELETE FROM public.reports WHERE org_id = $1 AND workflow_instance_id = $2", [orgId, runId]);
    }
    await owner?.end().catch(() => {});
  });

  it("pages through the year (small pages) reading every order once; totals equal one SQL aggregate", async () => {
    const run = await newReport(A);
    expect(await A.db.write((q) => initReport(q, { ...run, requestedBy: A.userId, year: A.year }))).toEqual({ kind: "ok", status: "running" });
    const partials: PagePartial[] = [];
    let cursor: Cursor | null = START_CURSOR;
    let before = 0;
    let page = 0;
    while (cursor !== null) {
      page += 1;
      const from: Cursor = cursor;
      const result = await A.db.write((q) => readOrdersPage(q, { ...run, year: A.year, cursor: from, page, ordersBefore: before, pageSize: 25 }));
      partials.push(result.partial);
      before += result.orders;
      cursor = result.next;
      if (page > 200) throw new Error("runaway pagination");
    }
    const summary = summarize(partials);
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
    expect(await pgCode(() => A.db.write((q) => q(INSERT_REPORT_SQL, [A.orgId, duplicateId, runIdFor(duplicateId), A.userId, 2001])))).toBe("23505");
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
    expect(await pgCode(() => B.db.write((q) => q(INSERT_REPORT_SQL, [A.orgId, forged, runIdFor(forged), B.userId, 2004])))).toBe("42501");
    // init-report from B with A's run id: the UNIQUE instance id makes B's insert
    // do nothing, and B cannot see A's row, so it is a mismatch (the Workflow
    // then stops with a NonRetryableError) and A's row is unchanged.
    expect(await B.db.write((q) => initReport(q, { orgId: B.orgId, instanceId: run.instanceId, reportId: run.reportId, requestedBy: B.userId, year: 2003 }))).toEqual({ kind: "mismatch" });
    expect((await A.db.read([{ text: REPORT_BY_RUN_SQL, params: [A.orgId, run.instanceId] }]))[0][0]).toMatchObject({ status: "running", requested_by: A.userId });
    // B's order pages never contain A's orders.
    const page = await B.db.write((q) => readOrdersPage(q, { orgId: A.orgId, instanceId: run.instanceId, year: A.year, cursor: START_CURSOR, page: 1, ordersBefore: 0 }));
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

  it("both tenant databases have the reports table with forced RLS and the reviewed policy", async () => {
    for (const database of ["neondb", "stockroom_enterprise"]) {
      const c = new Client({ connectionString: urlFor(process.env.DATABASE_URL, database) });
      await c.connect();
      try {
        const rows = (
          await c.query(
            `SELECT c.relrowsecurity, c.relforcerowsecurity, p.polname, pg_get_expr(p.polqual, p.polrelid) AS using_expr,
                    pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr,
                    (SELECT version FROM public.schema_migrations WHERE version = '0012') AS migrated
               FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
              WHERE c.oid = 'public.reports'::regclass`,
          )
        ).rows;
        expect(rows, database).toEqual([
          { relrowsecurity: true, relforcerowsecurity: true, polname: "tenant_isolation", using_expr: WANT_EXPR, check_expr: WANT_EXPR, migrated: "0012" },
        ]);
      } finally {
        await c.end();
      }
    }
  });
});
