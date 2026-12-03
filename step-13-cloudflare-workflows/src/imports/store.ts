// Step 12: every SQL statement of the order import, in one file.
//
// All functions take a `Query` that runs inside ONE transaction opened by the
// tenant helper (db.ts forTenant), so app.tenant_id is already set and forced
// row-level security applies. They also put the company in every WHERE clause
// ($1), the same two layers as every other tool.
//
// No Workers imports, so the Node-run Neon integration tests load this file
// directly (tests/imports/import-db.integration.test.ts).
import type { Query } from "../db";
import { validateRow } from "./csv";
import { importedOrderId, type ImportMessage } from "./messages";

export const IMPORT_STATUSES = ["queued", "processing", "completed", "completed_with_errors", "refused", "failed"] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];
export const FINISHED_STATUSES: ReadonlySet<ImportStatus> = new Set(["completed", "completed_with_errors", "refused", "failed"]);

export const CREATE_IMPORT_SQL = `
INSERT INTO public.imports (org_id, import_id, created_by, status, total_rows, batch_count)
VALUES ($1, $2::uuid, $3, 'queued', $4, $5)`;

// Taken FIRST in every batch transaction. FOR UPDATE makes batches of the same
// import run one after another, so two deliveries of one message (or two
// batches finishing together) can never both miss each other's rows.
export const LOCK_IMPORT_SQL = `
SELECT created_by, status, total_rows, stop_reason
FROM public.imports
WHERE org_id = $1 AND import_id = $2::uuid
FOR UPDATE`;

export const DONE_ROWS_SQL = `
SELECT row_number FROM public.import_rows
WHERE org_id = $1 AND import_id = $2::uuid AND row_number = ANY($3::int[])`;

export const KNOWN_CUSTOMERS_SQL = `SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = ANY($2::bigint[])`;
export const KNOWN_PRODUCTS_SQL = `SELECT product_id FROM public.products WHERE org_id = $1 AND product_id = ANY($2::bigint[])`;

// ON CONFLICT DO NOTHING is the SECOND guard against duplicates: the order id is
// deterministic (IMP-<import>-<row>), so even a row that somehow slipped past
// the import_rows check could not create a second order.
export const INSERT_IMPORTED_ORDERS_SQL = `
INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT $1, u.order_id, u.customer_id, u.order_date
FROM unnest($2::text[], $3::bigint[], $4::date[]) AS u(order_id, customer_id, order_date)
ON CONFLICT (org_id, order_id) DO NOTHING`;

// The price is copied from the company's catalog in the same transaction, as
// create_order does (order_items.unit_price = price at the time of sale).
export const INSERT_IMPORTED_LINES_SQL = `
INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT $1, u.order_id, p.product_id, u.quantity, p.unit_price
FROM unnest($2::text[], $3::bigint[], $4::int[]) AS u(order_id, product_id, quantity)
JOIN public.products AS p ON p.org_id = $1 AND p.product_id = u.product_id
ON CONFLICT (org_id, order_id, product_id) DO NOTHING`;

export const RECORD_ROWS_SQL = `
INSERT INTO public.import_rows (org_id, import_id, row_number, outcome, order_id, reason)
SELECT $1, $2::uuid, u.row_number, u.outcome, u.order_id, u.reason
FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) AS u(row_number, outcome, order_id, reason)
ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;

export const STOP_IMPORT_SQL = `
UPDATE public.imports SET status = 'refused', stop_reason = $3, finished_at = coalesce(finished_at, now()), updated_at = now()
WHERE org_id = $1 AND import_id = $2::uuid AND status <> 'refused'`;

// Counters are RECOMPUTED from import_rows, never incremented, so a repeated
// batch can never inflate them. The status follows from the counts.
export const REFRESH_IMPORT_SQL = `
WITH c AS (
  SELECT count(*) FILTER (WHERE outcome = 'inserted')::int AS s,
         count(*) FILTER (WHERE outcome = 'failed')::int   AS f,
         count(*) FILTER (WHERE outcome = 'refused')::int  AS r
  FROM public.import_rows WHERE org_id = $1 AND import_id = $2::uuid
)
UPDATE public.imports AS i
SET succeeded_rows = c.s, failed_rows = c.f, refused_rows = c.r,
    status = CASE
      WHEN i.status = 'refused' THEN 'refused'
      WHEN c.s + c.f + c.r < i.total_rows THEN CASE WHEN c.s + c.f + c.r = 0 THEN 'queued' ELSE 'processing' END
      WHEN c.f + c.r = 0 THEN 'completed'
      WHEN c.s = 0 THEN 'failed'
      ELSE 'completed_with_errors'
    END,
    finished_at = CASE
      WHEN i.finished_at IS NOT NULL THEN i.finished_at
      WHEN c.s + c.f + c.r >= i.total_rows THEN now()
      ELSE NULL
    END,
    updated_at = now()
FROM c
WHERE i.org_id = $1 AND i.import_id = $2::uuid
RETURNING i.status, i.total_rows, i.succeeded_rows, i.failed_rows, i.refused_rows`;

export const STATUS_SQL = `
SELECT import_id::text AS import_id, status, total_rows, batch_count, succeeded_rows, failed_rows, refused_rows,
       stop_reason, created_at, finished_at
FROM public.imports
WHERE org_id = $1 AND import_id = $2::uuid AND created_by = $3`;

export const FAILURES_SQL = `
SELECT r.row_number, r.outcome, r.reason
FROM public.import_rows AS r
JOIN public.imports AS i ON i.org_id = r.org_id AND i.import_id = r.import_id
WHERE r.org_id = $1 AND r.import_id = $2::uuid AND i.created_by = $3 AND r.outcome <> 'inserted'
ORDER BY r.row_number
LIMIT $4`;

/** Creates the import row (status queued) for the verified caller. */
export async function createImport(
  query: Query,
  input: { orgId: string; importId: string; userId: string; totalRows: number; batchCount: number },
): Promise<void> {
  await query(CREATE_IMPORT_SQL, [input.orgId, input.importId, input.userId, input.totalRows, input.batchCount]);
}

/**
 * What to do with the rows of one message:
 *   import  validate and insert (the normal consumer, after authorization)
 *   refuse  record every row as refused and stop the import (authority revoked)
 *   fail    record every row as failed with `reason` (dead-letter queue, or
 *           a batch that could not be queued)
 */
export type BatchMode = { kind: "import"; today: string } | { kind: "refuse"; reason: string } | { kind: "fail"; reason: string };

export type BatchOutcome =
  | { kind: "unknown-import" }
  | { kind: "wrong-owner" }
  | {
      kind: "done";
      /** Rows recorded by THIS call (0 when the message was a redelivery). */
      recorded: number;
      inserted: number;
      status: ImportStatus;
      totals: { total: number; succeeded: number; failed: number; refused: number };
    };

type RowResult = { n: number; outcome: "inserted" | "failed" | "refused"; orderId: string | null; reason: string | null };

/**
 * Processes ONE message's rows in the caller's open transaction. Idempotent:
 * rows already recorded for this import are skipped, so running the same
 * message twice (at-least-once delivery) writes nothing the second time.
 */
export async function processBatch(
  query: Query,
  message: Pick<ImportMessage, "importId" | "rows"> & { orgId: string; userId: string },
  mode: BatchMode,
): Promise<BatchOutcome> {
  const { orgId, userId, importId } = message;
  const [locked] = await query(LOCK_IMPORT_SQL, [orgId, importId]);
  // Not found = no such import in THIS company (row-level security hides
  // other companies' imports), so a message can never touch another company.
  if (!locked) return { kind: "unknown-import" };
  if (String(locked.created_by) !== userId) return { kind: "wrong-owner" };

  // An import already stopped (authority revoked earlier): its later batches
  // are refused too, with the same reason, and never imported.
  let effective: BatchMode = mode;
  if (mode.kind === "import" && String(locked.status) === "refused") {
    effective = { kind: "refuse", reason: String(locked.stop_reason ?? "The import was stopped.") };
  }

  const numbers = message.rows.map((r) => r.n);
  const done = new Set((await query(DONE_ROWS_SQL, [orgId, importId, numbers])).map((r) => Number(r.row_number)));
  const pending = message.rows.filter((r) => !done.has(r.n));

  const results: RowResult[] = [];
  let inserted = 0;
  if (effective.kind !== "import") {
    for (const row of pending) results.push({ n: row.n, outcome: effective.kind === "refuse" ? "refused" : "failed", orderId: null, reason: effective.reason });
  } else if (pending.length > 0) {
    const valid: { n: number; order_date: string; customer_id: number; product_id: number; quantity: number }[] = [];
    for (const row of pending) {
      const check = validateRow(row.f, effective.today);
      if (check.ok) valid.push({ n: row.n, ...check.row });
      else results.push({ n: row.n, outcome: "failed", orderId: null, reason: check.reason });
    }
    if (valid.length > 0) {
      const customers = new Set(
        (await query(KNOWN_CUSTOMERS_SQL, [orgId, [...new Set(valid.map((v) => v.customer_id))]])).map((r) => Number(r.customer_id)),
      );
      const products = new Set(
        (await query(KNOWN_PRODUCTS_SQL, [orgId, [...new Set(valid.map((v) => v.product_id))]])).map((r) => Number(r.product_id)),
      );
      const good: (typeof valid)[number][] = [];
      for (const v of valid) {
        // Same sentence whether the id does not exist or is another company's.
        if (!customers.has(v.customer_id)) results.push({ n: v.n, outcome: "failed", orderId: null, reason: `No customer with id ${v.customer_id} in your company.` });
        else if (!products.has(v.product_id)) results.push({ n: v.n, outcome: "failed", orderId: null, reason: `No product with id ${v.product_id} in your company.` });
        else good.push(v);
      }
      if (good.length > 0) {
        const ids = good.map((g) => importedOrderId(importId, g.n));
        await query(INSERT_IMPORTED_ORDERS_SQL, [orgId, ids, good.map((g) => g.customer_id), good.map((g) => g.order_date)]);
        await query(INSERT_IMPORTED_LINES_SQL, [orgId, ids, good.map((g) => g.product_id), good.map((g) => g.quantity)]);
        good.forEach((g, i) => results.push({ n: g.n, outcome: "inserted", orderId: ids[i], reason: null }));
        inserted = good.length;
      }
    }
  }

  if (results.length > 0) {
    results.sort((a, b) => a.n - b.n);
    await query(RECORD_ROWS_SQL, [
      orgId,
      importId,
      results.map((r) => r.n),
      results.map((r) => r.outcome),
      results.map((r) => r.orderId),
      results.map((r) => (r.reason === null ? null : r.reason.slice(0, 300))),
    ]);
  }
  if (effective.kind === "refuse") await query(STOP_IMPORT_SQL, [orgId, importId, effective.reason.slice(0, 300)]);
  const [fresh] = await query(REFRESH_IMPORT_SQL, [orgId, importId]);
  return {
    kind: "done",
    recorded: results.length,
    inserted,
    status: String(fresh.status) as ImportStatus,
    totals: {
      total: Number(fresh.total_rows),
      succeeded: Number(fresh.succeeded_rows),
      failed: Number(fresh.failed_rows),
      refused: Number(fresh.refused_rows),
    },
  };
}
