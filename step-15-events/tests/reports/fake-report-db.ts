// An in-memory stand-in for the Neon tables the sales report uses, for the
// Workers-runtime unit tests. It answers ONLY the fixed SQL of
// src/reports/store.ts (matched by the exact text), keeps every company's rows
// apart by the company the TenantDb was opened for (as row-level security
// does), and imitates:
//   - the UNIQUE workflow_instance_id and the partial unique index
//     reports_one_open_per_period (a duplicate throws Postgres code 23505);
//   - Step 14: the confirmation and cancellation statements (guarded exactly
//     like the SQL: only open reports change, an answer is recorded once);
//   - ON CONFLICT (workflow_instance_id) DO NOTHING;
//   - keyset pagination over orders ordered by (order_date, order_id);
//   - rollback: a write transaction that throws leaves no trace.
// The real behaviour on Postgres is proven by tests/reports/reports-db.integration.test.ts.
import type { Query, TenantDb } from "../../src/db";
import {
  CLEAR_CONFIRMATION_ANSWERED_SQL,
  COUNT_ORDERS_SQL,
  CURRENT_STATUS_SQL,
  INIT_REPORT_SQL,
  INSERT_REPORT_SQL,
  MARK_AWAITING_CONFIRMATION_SQL,
  MARK_AWAITING_SQL,
  MARK_CANCELLED_SQL,
  MARK_CONFIRMATION_ANSWERED_SQL,
  MARK_EXPIRED_SQL,
  MARK_FAILED_SQL,
  MARK_REFUSED_SQL,
  OPEN_REPORT_FOR_PERIOD_SQL,
  ORDERS_PAGE_SQL,
  PAGE_PROGRESS_SQL,
  PUBLISH_SQL,
  REPORT_BY_RUN_SQL,
  RESUME_AFTER_CONFIRMATION_SQL,
  SAVE_SUMMARIES_SQL,
  START_READING_SQL,
} from "../../src/reports/store";

export type ReportRow = {
  org_id: string;
  report_id: string;
  workflow_instance_id: string;
  requested_by: string;
  year: number | null;
  period_start: string;
  period_end: string;
  status: string;
  stage: string;
  pages_read: number;
  orders_counted: number;
  monthly_summary: unknown;
  product_summary: unknown;
  customer_summary: unknown;
  totals: unknown;
  approved_by: string | null;
  approved_at: string | null;
  published_at: string | null;
  refusal_reason: string | null;
  confirm_orders: number | null;
  confirm_requested_at: string | null;
  confirm_answered_at: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
};
export type FakeOrder = { order_id: string; order_date: string; customer_id: number; lines: { product_id: number; quantity: number; unit_price: string }[] };
type Company = {
  orders: FakeOrder[];
  customers: Map<number, string>;
  products: Map<number, string>;
};

class PgError extends Error {
  constructor(readonly code: string) {
    super(`fake postgres error ${code}`);
  }
}

const OPEN = new Set(["running", "awaiting_confirmation", "awaiting_approval"]);

export class FakeReportDb {
  /** Every report row of every company (the WHERE org_id filter is the "RLS"). */
  reports: ReportRow[] = [];
  companies = new Map<string, Company>();
  /** Errors thrown by the next write transactions (one per transaction). */
  failNext: unknown[] = [];
  /** How many times each SQL statement ran (by its first words), for idempotency checks. */
  counts = new Map<string, number>();
  writes = 0;

  company(orgId: string): Company {
    let c = this.companies.get(orgId);
    if (!c) {
      c = { orders: [], customers: new Map(), products: new Map() };
      this.companies.set(orgId, c);
    }
    return c;
  }

  report(instanceId: string): ReportRow | undefined {
    return this.reports.find((r) => r.workflow_instance_id === instanceId);
  }

  count(sql: string): number {
    return this.counts.get(sql) ?? 0;
  }

  dbFor = ({ orgId }: { orgId: string }): TenantDb => ({
    read: async (queries) => {
      const out: Record<string, unknown>[][] = [];
      for (const q of queries) out.push(this.run(orgId, q.text, q.params));
      return out;
    },
    write: async <T>(fn: (query: Query) => Promise<T>): Promise<T> => {
      this.writes += 1;
      const snapshot = structuredClone(this.reports);
      try {
        if (this.failNext.length > 0) throw this.failNext.shift();
        return await fn(async (text, params = []) => this.run(orgId, text, params));
      } catch (error) {
        this.reports = snapshot;
        throw error;
      }
    },
  });

  private visible(orgId: string): ReportRow[] {
    return this.reports.filter((r) => r.org_id === orgId);
  }

  private find(orgId: string, params: unknown[]): ReportRow | undefined {
    // Every statement filters WHERE org_id = $1 AND workflow_instance_id = $2.
    if (params[0] !== orgId) return undefined;
    return this.visible(orgId).find((r) => r.workflow_instance_id === params[1]);
  }

  private insert(orgId: string, params: unknown[], onConflictDoNothing: boolean): void {
    const [org, reportId, instanceId, requestedBy, year, start, end] = params as [string, string, string, string, number | null, string, string];
    if (org !== orgId) throw new PgError("42501"); // WITH CHECK
    if (this.reports.some((r) => r.workflow_instance_id === instanceId)) {
      if (onConflictDoNothing) return;
      throw new PgError("23505");
    }
    if (this.reports.some((r) => r.org_id === org && r.period_start === start && r.period_end === end && OPEN.has(r.status))) throw new PgError("23505");
    const now = new Date().toISOString();
    this.reports.push({
      org_id: org,
      report_id: reportId,
      workflow_instance_id: instanceId,
      requested_by: requestedBy,
      year,
      period_start: start,
      period_end: end,
      status: "running",
      stage: "queued",
      pages_read: 0,
      orders_counted: 0,
      monthly_summary: null,
      product_summary: null,
      customer_summary: null,
      totals: null,
      approved_by: null,
      approved_at: null,
      published_at: null,
      refusal_reason: null,
      confirm_orders: null,
      confirm_requested_at: null,
      confirm_answered_at: null,
      cancelled_by: null,
      cancelled_at: null,
      created_at: now,
      updated_at: now,
    });
  }

  private run(orgId: string, text: string, params: unknown[]): Record<string, unknown>[] {
    this.counts.set(text, (this.counts.get(text) ?? 0) + 1);
    const touch = (r: ReportRow) => (r.updated_at = new Date().toISOString());
    switch (text) {
      case OPEN_REPORT_FOR_PERIOD_SQL: {
        const r = this.visible(orgId).find((x) => params[0] === orgId && x.period_start === params[1] && x.period_end === params[2] && OPEN.has(x.status));
        return r ? [{ workflow_instance_id: r.workflow_instance_id, status: r.status }] : [];
      }
      case INSERT_REPORT_SQL:
        this.insert(orgId, params, false);
        return [];
      case INIT_REPORT_SQL:
        this.insert(orgId, params, true);
        return [];
      case REPORT_BY_RUN_SQL: {
        const r = this.find(orgId, params);
        return r ? [{ ...r }] : [];
      }
      case CURRENT_STATUS_SQL: {
        const r = this.find(orgId, params);
        return r
          ? [{ status: r.status, requested_by: r.requested_by, year: r.year, report_id: r.report_id, period_start: r.period_start, period_end: r.period_end }]
          : [];
      }
      case START_READING_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "running" && r.stage === "queued") (r.stage = "reading_orders"), touch(r);
        return [];
      }
      case ORDERS_PAGE_SQL: {
        const [org, from, to, afterDate, afterId, limit] = params as [string, string, string, string, string, number];
        if (org !== orgId) return [];
        const c = this.company(orgId);
        const page = [...c.orders]
          .filter((o) => o.order_date >= from && o.order_date < to)
          .filter((o) => o.order_date > afterDate || (o.order_date === afterDate && o.order_id > afterId))
          .sort((a, b) => (a.order_date === b.order_date ? (a.order_id < b.order_id ? -1 : 1) : a.order_date < b.order_date ? -1 : 1))
          .slice(0, limit);
        const rows: Record<string, unknown>[] = [];
        for (const o of page) {
          const base = { order_id: o.order_id, order_date: o.order_date, customer_id: String(o.customer_id), customer_name: c.customers.get(o.customer_id) ?? "?" };
          if (o.lines.length === 0) rows.push({ ...base, product_id: null, product_name: null, quantity: null, unit_price: null });
          for (const l of [...o.lines].sort((a, b) => a.product_id - b.product_id)) {
            rows.push({ ...base, product_id: String(l.product_id), product_name: c.products.get(l.product_id) ?? "?", quantity: l.quantity, unit_price: l.unit_price });
          }
        }
        return rows;
      }
      case PAGE_PROGRESS_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "running") {
          r.pages_read = Math.max(r.pages_read, Number(params[2]));
          r.orders_counted = Math.max(r.orders_counted, Number(params[3]));
          touch(r);
        }
        return [];
      }
      case SAVE_SUMMARIES_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "running") {
          r.monthly_summary = JSON.parse(String(params[2]));
          r.product_summary = JSON.parse(String(params[3]));
          r.customer_summary = JSON.parse(String(params[4]));
          r.totals = JSON.parse(String(params[5]));
          r.orders_counted = Number(params[6]);
          r.stage = "summaries_saved";
          touch(r);
        }
        return [];
      }
      case MARK_AWAITING_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "running" && r.monthly_summary !== null) (r.status = "awaiting_approval"), (r.stage = "waiting_for_approval"), touch(r);
        return [];
      }
      case PUBLISH_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "awaiting_approval") {
          r.status = "published";
          r.stage = "done";
          r.approved_by = String(params[2]);
          r.approved_at = String(params[3]);
          r.published_at = new Date().toISOString();
          touch(r);
        }
        return [];
      }
      case MARK_REFUSED_SQL: {
        const r = this.find(orgId, params);
        if (r && OPEN.has(r.status)) {
          r.status = "refused";
          r.stage = "done";
          r.refusal_reason = String(params[2]);
          r.approved_by = r.approved_by ?? (params[3] as string | null);
          touch(r);
        }
        return [];
      }
      case MARK_EXPIRED_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "awaiting_approval") (r.status = "expired"), (r.stage = "done"), (r.refusal_reason = String(params[2])), touch(r);
        return [];
      }
      case COUNT_ORDERS_SQL: {
        const [org, from, to] = params as [string, string, string];
        if (org !== orgId) return [{ orders: 0 }];
        return [{ orders: this.company(orgId).orders.filter((o) => o.order_date >= from && o.order_date < to).length }];
      }
      case MARK_AWAITING_CONFIRMATION_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "running" && r.pages_read === 0) {
          r.status = "awaiting_confirmation";
          r.stage = "waiting_for_confirmation";
          r.confirm_orders = Number(params[2]);
          r.confirm_requested_at = r.confirm_requested_at ?? new Date().toISOString();
          touch(r);
        }
        return [];
      }
      case MARK_CONFIRMATION_ANSWERED_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "awaiting_confirmation" && r.confirm_answered_at === null) {
          r.confirm_answered_at = new Date().toISOString();
          touch(r);
          return [{ workflow_instance_id: r.workflow_instance_id }];
        }
        return [];
      }
      case CLEAR_CONFIRMATION_ANSWERED_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "awaiting_confirmation") (r.confirm_answered_at = null), touch(r);
        return [];
      }
      case RESUME_AFTER_CONFIRMATION_SQL: {
        const r = this.find(orgId, params);
        if (r && r.status === "awaiting_confirmation") (r.status = "running"), (r.stage = "reading_orders"), touch(r);
        return [];
      }
      case MARK_CANCELLED_SQL: {
        const r = this.find(orgId, params);
        if (r && OPEN.has(r.status)) {
          r.status = "cancelled";
          r.stage = "done";
          r.refusal_reason = String(params[2]);
          r.cancelled_by = (params[3] as string | null) ?? null;
          r.cancelled_at = new Date().toISOString();
          touch(r);
        }
        return [];
      }
      case MARK_FAILED_SQL: {
        const r = this.find(orgId, params);
        if (r && OPEN.has(r.status)) (r.status = "failed"), (r.stage = "done"), (r.refusal_reason = String(params[2])), touch(r);
        return [];
      }
      default:
        throw new Error(`FakeReportDb: unexpected SQL: ${text.slice(0, 80)}`);
    }
  }
}

/** Builds `n` orders spread over a year (two lines each, a few with none), deterministic. */
export function seedOrders(db: FakeReportDb, orgId: string, year: number, n: number): FakeOrder[] {
  const c = db.company(orgId);
  for (let i = 1; i <= 5; i++) c.customers.set(100 + i, `Customer ${i}`);
  for (let i = 1; i <= 4; i++) c.products.set(200 + i, `Product ${i}`);
  const orders: FakeOrder[] = [];
  for (let i = 0; i < n; i++) {
    const month = String((i % 12) + 1).padStart(2, "0");
    const day = String((i % 28) + 1).padStart(2, "0");
    const lines =
      i % 17 === 0
        ? []
        : [
            { product_id: 201 + (i % 4), quantity: 1 + (i % 3), unit_price: `${10 + (i % 5)}.25` },
            { product_id: 201 + ((i + 1) % 4), quantity: 2, unit_price: "3.10" },
          ];
    // Several orders share a date, so the order id tie-break of the cursor matters.
    orders.push({ order_id: `ORD-${String(i).padStart(5, "0")}`, order_date: `${year}-${month}-${day}`, customer_id: 101 + (i % 5), lines });
  }
  // Orders of other years must never be counted.
  orders.push({ order_id: "OLD-1", order_date: `${year - 1}-12-31`, customer_id: 101, lines: [{ product_id: 201, quantity: 99, unit_price: "1.00" }] });
  orders.push({ order_id: "NEW-1", order_date: `${year + 1}-01-01`, customer_id: 101, lines: [{ product_id: 201, quantity: 99, unit_price: "1.00" }] });
  c.orders.push(...orders);
  return orders.filter((o) => o.order_date.startsWith(String(year)));
}

/** The expected report, computed the slow obvious way (for checking the real code). */
export function bruteForce(orders: FakeOrder[]) {
  const months = Array.from({ length: 12 }, () => ({ orders: 0, units: 0, cents: 0 }));
  const products = new Map<number, { units: number; cents: number }>();
  const customers = new Map<number, { orders: number; cents: number }>();
  let cents = 0;
  let units = 0;
  let lines = 0;
  for (const o of orders) {
    const m = months[Number(o.order_date.slice(5, 7)) - 1];
    m.orders += 1;
    const c = customers.get(o.customer_id) ?? { orders: 0, cents: 0 };
    c.orders += 1;
    for (const l of o.lines) {
      const lc = l.quantity * Math.round(Number(l.unit_price) * 100);
      m.units += l.quantity;
      m.cents += lc;
      c.cents += lc;
      cents += lc;
      units += l.quantity;
      lines += 1;
      const p = products.get(l.product_id) ?? { units: 0, cents: 0 };
      p.units += l.quantity;
      p.cents += lc;
      products.set(l.product_id, p);
    }
    customers.set(o.customer_id, c);
  }
  return { months, products, customers, cents, units, lines, orders: orders.length };
}
