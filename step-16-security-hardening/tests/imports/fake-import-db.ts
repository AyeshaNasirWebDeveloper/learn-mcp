// An in-memory stand-in for the Neon import tables, for the Workers-runtime
// unit tests. It answers ONLY the fixed SQL of src/imports/store.ts (matched by
// the exact text), keeps every company's rows apart by the company the
// TenantDb was opened for (as row-level security does), and imitates:
//   - SELECT ... FOR UPDATE: a per-import lock held until the transaction ends,
//     so concurrent deliveries really run one after another;
//   - ON CONFLICT DO NOTHING on the primary keys;
//   - rollback: a transaction that throws leaves no trace (snapshot restore;
//     only safe because tests never combine a failing write with concurrency).
// The real behaviour on Postgres is proven by tests/imports/import-db.integration.test.ts.
import type { Query, TenantDb } from "../../src/db";
import {
  CREATE_IMPORT_SQL,
  DONE_ROWS_SQL,
  FAILURES_SQL,
  INSERT_IMPORTED_LINES_SQL,
  INSERT_IMPORTED_ORDERS_SQL,
  KNOWN_CUSTOMERS_SQL,
  KNOWN_PRODUCTS_SQL,
  LOCK_IMPORT_SQL,
  RECORD_ROWS_SQL,
  REFRESH_IMPORT_SQL,
  STATUS_SQL,
  STOP_IMPORT_SQL,
} from "../../src/imports/store";

type ImportRow = {
  created_by: string;
  status: string;
  total_rows: number;
  batch_count: number;
  succeeded_rows: number;
  failed_rows: number;
  refused_rows: number;
  stop_reason: string | null;
  created_at: string;
  finished_at: string | null;
};
type RowOutcome = { outcome: string; order_id: string | null; reason: string | null };
type Company = {
  imports: Map<string, ImportRow>;
  rows: Map<string, RowOutcome>;
  orders: Map<string, { customer_id: number; order_date: string }>;
  lines: Map<string, number>;
  customers: Set<number>;
  products: Set<number>;
};

export class FakeImportDb {
  companies = new Map<string, Company>();
  /** Every company a TenantDb was opened for, in order. */
  opened: string[] = [];
  /** Errors thrown by the next write transactions (one per transaction). */
  failNext: unknown[] = [];
  private locks = new Map<string, Promise<void>>();

  company(orgId: string): Company {
    let c = this.companies.get(orgId);
    if (!c) {
      c = { imports: new Map(), rows: new Map(), orders: new Map(), lines: new Map(), customers: new Set(), products: new Set() };
      this.companies.set(orgId, c);
    }
    return c;
  }

  /** The TenantDb for one company, like the tenant router's. */
  dbFor = ({ orgId }: { orgId: string }): TenantDb => {
    this.opened.push(orgId);
    return {
      read: async (queries) => {
        const out: Record<string, unknown>[][] = [];
        const held: (() => void)[] = [];
        for (const q of queries) out.push(await this.run(orgId, q.text, q.params, held));
        return out;
      },
      write: async <T>(fn: (query: Query) => Promise<T>): Promise<T> => {
        const held: (() => void)[] = [];
        const snapshot = structuredClone([...this.companies.entries()]);
        try {
          if (this.failNext.length > 0) throw this.failNext.shift();
          return await fn((text, params = []) => this.run(orgId, text, params, held));
        } catch (error) {
          this.companies = new Map(snapshot);
          throw error;
        } finally {
          for (const release of held) release();
        }
      },
    };
  };

  private async run(orgId: string, text: string, p: unknown[], held: (() => void)[]): Promise<Record<string, unknown>[]> {
    // Row-level security: a query naming another company sees nothing.
    if (p[0] !== orgId) return [];
    const c = this.company(orgId);
    const importId = String(p[1]);
    switch (text) {
      case CREATE_IMPORT_SQL:
        if (c.imports.has(importId)) throw Object.assign(new Error("duplicate"), { code: "23505" });
        c.imports.set(importId, {
          created_by: String(p[2]), status: "queued", total_rows: Number(p[3]), batch_count: Number(p[4]),
          succeeded_rows: 0, failed_rows: 0, refused_rows: 0, stop_reason: null, created_at: new Date().toISOString(), finished_at: null,
        });
        return [];
      case LOCK_IMPORT_SQL: {
        const key = `${orgId}:${importId}`;
        while (this.locks.has(key)) await this.locks.get(key);
        let release!: () => void;
        this.locks.set(key, new Promise<void>((resolve) => (release = resolve)));
        held.push(() => {
          this.locks.delete(key);
          release();
        });
        const row = c.imports.get(importId);
        return row ? [{ ...row }] : [];
      }
      case DONE_ROWS_SQL:
        return (p[2] as number[]).filter((n) => c.rows.has(`${importId}:${n}`)).map((n) => ({ row_number: n }));
      case KNOWN_CUSTOMERS_SQL:
        return (p[1] as number[]).filter((id) => c.customers.has(id)).map((id) => ({ customer_id: id }));
      case KNOWN_PRODUCTS_SQL:
        return (p[1] as number[]).filter((id) => c.products.has(id)).map((id) => ({ product_id: id }));
      case INSERT_IMPORTED_ORDERS_SQL:
        (p[1] as string[]).forEach((id, i) => {
          if (!c.orders.has(id)) c.orders.set(id, { customer_id: (p[2] as number[])[i], order_date: (p[3] as string[])[i] });
        });
        return [];
      case INSERT_IMPORTED_LINES_SQL:
        (p[1] as string[]).forEach((id, i) => {
          const key = `${id}:${(p[2] as number[])[i]}`;
          if (c.products.has((p[2] as number[])[i]) && !c.lines.has(key)) c.lines.set(key, (p[3] as number[])[i]);
        });
        return [];
      case RECORD_ROWS_SQL:
        (p[2] as number[]).forEach((n, i) => {
          const key = `${importId}:${n}`;
          if (!c.rows.has(key)) c.rows.set(key, { outcome: (p[3] as string[])[i], order_id: (p[4] as (string | null)[])[i], reason: (p[5] as (string | null)[])[i] });
        });
        return [];
      case STOP_IMPORT_SQL: {
        const row = c.imports.get(importId);
        if (row && row.status !== "refused") Object.assign(row, { status: "refused", stop_reason: String(p[2]), finished_at: row.finished_at ?? new Date().toISOString() });
        return [];
      }
      case REFRESH_IMPORT_SQL: {
        const row = c.imports.get(importId);
        if (!row) return [];
        const mine = [...c.rows.entries()].filter(([k]) => k.startsWith(`${importId}:`)).map(([, v]) => v.outcome);
        const s = mine.filter((o) => o === "inserted").length;
        const f = mine.filter((o) => o === "failed").length;
        const r = mine.filter((o) => o === "refused").length;
        const done = s + f + r;
        const status =
          row.status === "refused" ? "refused" : done < row.total_rows ? (done === 0 ? "queued" : "processing") : f + r === 0 ? "completed" : s === 0 ? "failed" : "completed_with_errors";
        Object.assign(row, { succeeded_rows: s, failed_rows: f, refused_rows: r, status, finished_at: row.finished_at ?? (done >= row.total_rows ? new Date().toISOString() : null) });
        return [{ ...row }];
      }
      case STATUS_SQL: {
        const row = c.imports.get(importId);
        return row && row.created_by === p[2] ? [{ import_id: importId, ...row }] : [];
      }
      case FAILURES_SQL: {
        const row = c.imports.get(importId);
        if (!row || row.created_by !== p[2]) return [];
        return [...c.rows.entries()]
          .filter(([k, v]) => k.startsWith(`${importId}:`) && v.outcome !== "inserted")
          .map(([k, v]) => ({ row_number: Number(k.split(":")[1]), outcome: v.outcome, reason: v.reason }))
          .sort((a, b) => a.row_number - b.row_number)
          .slice(0, Number(p[3]));
      }
      default:
        throw new Error(`FakeImportDb: unexpected SQL: ${text.slice(0, 80)}`);
    }
  }
}
