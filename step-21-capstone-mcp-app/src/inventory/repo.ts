// The inventory data layer: every fixed SQL statement the tools run, and the
// transactions that change stock or purchase orders.
//
// Rules every statement here follows:
// - Fixed text, with $1, $2, ... parameters. No tool input is ever written into
//   the SQL text. Search text is passed as a parameter, with LIKE wildcards escaped.
// - The company is $1 (the verified tenant id) in EVERY statement, and every
//   join matches org_id on both sides. Forced row-level security (migration 0002)
//   is the second lock: the database refuses a row from another company even if
//   a statement forgot the filter.
// - A missing row and a row of another company look the same: "not found".
// - Writes run in one transaction. Stock changes take a transaction-scoped
//   advisory lock per company and product, so two sales cannot both pass the
//   "not below zero" check. (FOR UPDATE on products is NOT used: it needs an
//   UPDATE privilege the connector role does not have.)
import type { Query, ReadQuery, TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import {
  checkPoTransition,
  onHandAfter,
  outstandingQuantity,
  poTotalMinor,
  proposeReorders,
  stockStatus,
  type MovementReason,
  type PoStatus,
  type StockStatus,
} from "./rules";
import type { PurchaseOrder, ProductRow } from "./schemas";
import { formatMinorAmount } from "./money";

/** A failure the user can act on. Its message is safe to show. Thrown inside a write to roll it back. */
export class InventoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryError";
  }
}

/** The company's playbook settings, with defaults when nothing is saved yet. */
export type Playbook = { low_stock_percent: number; staff_submit_limit_minor: number; reorder_notes: string; updated_by: string };
export const DEFAULT_PLAYBOOK: Playbook = { low_stock_percent: 100, staff_submit_limit_minor: 0, reorder_notes: "", updated_by: "" };

export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, (ch) => `\\${ch}`);

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value));
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const text = (value: unknown): string => String(value ?? "");

// ---------- fixed SQL ----------

export const PLAYBOOK_SQL = `
SELECT low_stock_percent, staff_submit_limit_minor, reorder_notes, updated_by
  FROM public.company_playbook WHERE org_id = $1`;

/** Product rows for a page, with on hand and inbound worked out from the ledger and open orders. */
export const PRODUCT_PAGE_SQL = `
SELECT p.product_id, p.sku, p.name, s.name AS supplier_name, p.reorder_level, p.reorder_quantity, p.unit_cost_minor,
       COALESCE(sm.on_hand, 0)::int AS on_hand,
       COALESCE(inb.inbound, 0)::int AS inbound
  FROM public.products AS p
  JOIN public.suppliers AS s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
  LEFT JOIN (
        SELECT org_id, product_id, SUM(quantity_change) AS on_hand
          FROM public.stock_movements WHERE org_id = $1 GROUP BY org_id, product_id) AS sm
    ON sm.org_id = p.org_id AND sm.product_id = p.product_id
  LEFT JOIN (
        SELECT i.org_id, i.product_id, SUM(i.quantity - i.received_quantity) AS inbound
          FROM public.purchase_order_items AS i
          JOIN public.purchase_orders AS po ON po.org_id = i.org_id AND po.po_id = i.po_id
         WHERE i.org_id = $1 AND po.status = 'submitted'
         GROUP BY i.org_id, i.product_id) AS inb
    ON inb.org_id = p.org_id AND inb.product_id = p.product_id
 WHERE p.org_id = $1
   AND p.product_id > $2
   AND ($3::text IS NULL OR p.name ILIKE $3 OR p.sku ILIKE $3)
   AND ($4::text = 'all'
        OR ($4::text = 'out' AND COALESCE(sm.on_hand, 0) <= 0)
        OR ($4::text = 'low' AND COALESCE(sm.on_hand, 0) <= FLOOR(p.reorder_level * $5::int / 100.0)))
 ORDER BY p.product_id
 LIMIT $6`;

/** The SKU of one product of the caller's company (used in confirmation phrases). */
export const PRODUCT_SKU_SQL = `SELECT sku FROM public.products WHERE org_id = $1 AND product_id = $2`;

export const ONE_PRODUCT_SQL = `
SELECT p.product_id, p.sku, p.name, p.supplier_id, s.name AS supplier_name, p.reorder_level, p.reorder_quantity, p.unit_cost_minor,
       (SELECT COALESCE(SUM(m.quantity_change), 0)::int FROM public.stock_movements AS m
         WHERE m.org_id = p.org_id AND m.product_id = p.product_id) AS on_hand,
       (SELECT COALESCE(SUM(i.quantity - i.received_quantity), 0)::int FROM public.purchase_order_items AS i
          JOIN public.purchase_orders AS po ON po.org_id = i.org_id AND po.po_id = i.po_id
         WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND po.status = 'submitted') AS inbound
  FROM public.products AS p
  JOIN public.suppliers AS s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
 WHERE p.org_id = $1 AND p.product_id = $2`;

export const RECENT_MOVEMENTS_FOR_PRODUCT_SQL = `
SELECT movement_id, quantity_change, reason, created_at::text AS created_at
  FROM public.stock_movements WHERE org_id = $1 AND product_id = $2
 ORDER BY movement_id DESC LIMIT 5`;

export const SUPPLIER_PAGE_SQL = `
SELECT s.supplier_id, s.name, COUNT(p.product_id)::int AS product_count
  FROM public.suppliers AS s
  LEFT JOIN public.products AS p ON p.org_id = s.org_id AND p.supplier_id = s.supplier_id
 WHERE s.org_id = $1 AND s.supplier_id > $2
 GROUP BY s.supplier_id, s.name
 ORDER BY s.supplier_id
 LIMIT $3`;

export const ONE_SUPPLIER_SQL = `
SELECT s.supplier_id, s.name, s.terms,
       (SELECT COUNT(*)::int FROM public.products AS p WHERE p.org_id = s.org_id AND p.supplier_id = s.supplier_id) AS product_count
  FROM public.suppliers AS s WHERE s.org_id = $1 AND s.supplier_id = $2`;

export const SUPPLIER_PRODUCTS_SQL = `
SELECT product_id, sku, name FROM public.products WHERE org_id = $1 AND supplier_id = $2 ORDER BY product_id LIMIT 200`;

export const PO_HEADER_SQL = `
SELECT po.po_id, po.po_number, po.supplier_id, s.name AS supplier_name, po.status, po.notes
  FROM public.purchase_orders AS po
  JOIN public.suppliers AS s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
 WHERE po.org_id = $1 AND po.po_id = $2`;

export const PO_LINES_SQL = `
SELECT i.product_id, p.sku, p.name, i.quantity, i.received_quantity, i.unit_cost_minor
  FROM public.purchase_order_items AS i
  JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
 WHERE i.org_id = $1 AND i.po_id = $2
 ORDER BY i.item_id`;

export const PO_PAGE_SQL = `
SELECT po.po_id, po.po_number, s.name AS supplier_name, po.status, COUNT(i.item_id)::int AS line_count
  FROM public.purchase_orders AS po
  JOIN public.suppliers AS s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
  LEFT JOIN public.purchase_order_items AS i ON i.org_id = po.org_id AND i.po_id = po.po_id
 WHERE po.org_id = $1 AND po.po_id > $2 AND ($3::text IS NULL OR po.status = $3)
 GROUP BY po.po_id, po.po_number, s.name, po.status
 ORDER BY po.po_id
 LIMIT $4`;

export const KPI_SQL = `
WITH stock AS (
  SELECT p.product_id, p.sku, p.unit_cost_minor, p.reorder_level,
         (SELECT COALESCE(SUM(m.quantity_change), 0) FROM public.stock_movements AS m
           WHERE m.org_id = p.org_id AND m.product_id = p.product_id) AS on_hand
    FROM public.products AS p WHERE p.org_id = $1
)
SELECT COUNT(*)::int AS total_products,
       COUNT(*) FILTER (WHERE on_hand <= 0)::int AS out_count,
       COUNT(*) FILTER (WHERE on_hand > 0 AND on_hand <= FLOOR(reorder_level * $2::int / 100.0))::int AS low_count,
       COUNT(*) FILTER (WHERE unit_cost_minor IS NULL)::int AS no_cost_count,
       CASE WHEN COUNT(unit_cost_minor) = 0 THEN NULL
            ELSE SUM(on_hand * unit_cost_minor) FILTER (WHERE unit_cost_minor IS NOT NULL) END::text AS inventory_value_minor
  FROM stock`;

export const OPEN_PO_COUNT_SQL = `
SELECT COUNT(*)::int AS open_count FROM public.purchase_orders WHERE org_id = $1 AND status IN ('draft', 'submitted')`;

export const RECENT_MOVEMENTS_SQL = `
SELECT p.sku AS product_sku, m.quantity_change, m.reason, m.created_at::text AS created_at
  FROM public.stock_movements AS m
  JOIN public.products AS p ON p.org_id = m.org_id AND p.product_id = m.product_id
 WHERE m.org_id = $1
 ORDER BY m.movement_id DESC LIMIT 5`;

export const REVIEW_CANDIDATES_SQL = `
SELECT p.product_id, p.sku, p.supplier_id, p.reorder_level, p.reorder_quantity,
       (SELECT COALESCE(SUM(m.quantity_change), 0)::int FROM public.stock_movements AS m
         WHERE m.org_id = p.org_id AND m.product_id = p.product_id) AS on_hand,
       (SELECT COALESCE(SUM(i.quantity - i.received_quantity), 0)::int FROM public.purchase_order_items AS i
          JOIN public.purchase_orders AS po ON po.org_id = i.org_id AND po.po_id = i.po_id
         WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND po.status = 'submitted') AS inbound
  FROM public.products AS p
 WHERE p.org_id = $1
 ORDER BY p.product_id
 LIMIT 2000`;

export const OPEN_PRODUCTS_FOR_FORM_SQL = `
SELECT p.product_id, p.sku, p.name, s.name AS supplier_name, p.reorder_quantity
  FROM public.products AS p
  JOIN public.suppliers AS s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
 WHERE p.org_id = $1
 ORDER BY p.product_id
 LIMIT 201`;

// ---------- reads ----------

export async function readPlaybook(db: TenantDb, ctx: Pick<TenantContext, "orgId">): Promise<Playbook> {
  const [rows] = await db.read([{ text: PLAYBOOK_SQL, params: [ctx.orgId] }]);
  const row = rows[0];
  if (!row) return { ...DEFAULT_PLAYBOOK };
  return {
    low_stock_percent: num(row.low_stock_percent),
    staff_submit_limit_minor: num(row.staff_submit_limit_minor),
    reorder_notes: text(row.reorder_notes),
    updated_by: text(row.updated_by),
  };
}

export function productRowFrom(row: Record<string, unknown>, lowStockPercent: number): ProductRow {
  const onHand = num(row.on_hand);
  const reorderLevel = num(row.reorder_level);
  return {
    product_id: num(row.product_id),
    sku: text(row.sku),
    name: text(row.name),
    supplier_name: text(row.supplier_name),
    on_hand: onHand,
    inbound: num(row.inbound),
    reorder_level: reorderLevel,
    reorder_quantity: num(row.reorder_quantity),
    unit_cost_minor: numOrNull(row.unit_cost_minor),
    stock_status: stockStatus(onHand, reorderLevel, lowStockPercent),
  };
}

export type ProductPage = { products: ProductRow[]; next_cursor: string | null };

/** One page of products. Keyset paging on product_id. */
export async function listProducts(
  db: TenantDb,
  ctx: Pick<TenantContext, "orgId">,
  args: { search?: string; stock_status: "all" | "low" | "out"; afterId: number; limit: number },
): Promise<ProductPage> {
  const playbook = await readPlaybook(db, ctx);
  const search = args.search && args.search.length > 0 ? `%${escapeLike(args.search)}%` : null;
  const [rows] = await db.read([
    {
      text: PRODUCT_PAGE_SQL,
      params: [ctx.orgId, args.afterId, search, args.stock_status, playbook.low_stock_percent, args.limit + 1],
    },
  ]);
  const page = rows.slice(0, args.limit).map((row) => productRowFrom(row, playbook.low_stock_percent));
  const hasMore = rows.length > args.limit;
  const last = page[page.length - 1];
  return { products: page, next_cursor: hasMore && last ? String(last.product_id) : null };
}

/** The product's SKU, or null when the company has no such product. */
export async function productSkuFor(db: TenantDb, ctx: Pick<TenantContext, "orgId">, productId: number): Promise<string | null> {
  const [rows] = await db.read([{ text: PRODUCT_SKU_SQL, params: [ctx.orgId, productId] }]);
  const row = rows?.[0];
  return row ? text(row.sku) : null;
}

export async function getProduct(db: TenantDb, ctx: Pick<TenantContext, "orgId">, productId: number) {
  const playbook = await readPlaybook(db, ctx);
  const [productRows, movementRows] = await db.read([
    { text: ONE_PRODUCT_SQL, params: [ctx.orgId, productId] },
    { text: RECENT_MOVEMENTS_FOR_PRODUCT_SQL, params: [ctx.orgId, productId] },
  ]);
  const row = productRows[0];
  if (!row) return null;
  return {
    ...productRowFrom(row, playbook.low_stock_percent),
    supplier_id: num(row.supplier_id),
    last_movements: movementRows.map((m) => ({
      movement_id: num(m.movement_id),
      quantity_change: num(m.quantity_change),
      reason: text(m.reason) as MovementReason,
      created_at: text(m.created_at),
    })),
  };
}

export async function listSuppliers(db: TenantDb, ctx: Pick<TenantContext, "orgId">, afterId: number, limit: number) {
  const [rows] = await db.read([{ text: SUPPLIER_PAGE_SQL, params: [ctx.orgId, afterId, limit + 1] }]);
  const page = rows.slice(0, limit).map((r) => ({ supplier_id: num(r.supplier_id), name: text(r.name), product_count: num(r.product_count) }));
  const last = page[page.length - 1];
  return { suppliers: page, next_cursor: rows.length > limit && last ? String(last.supplier_id) : null };
}

export async function getSupplier(db: TenantDb, ctx: Pick<TenantContext, "orgId">, supplierId: number) {
  const [headRows, productRows] = await db.read([
    { text: ONE_SUPPLIER_SQL, params: [ctx.orgId, supplierId] },
    { text: SUPPLIER_PRODUCTS_SQL, params: [ctx.orgId, supplierId] },
  ]);
  const row = headRows[0];
  if (!row) return null;
  return {
    supplier_id: num(row.supplier_id),
    name: text(row.name),
    terms: text(row.terms),
    product_count: num(row.product_count),
    products: productRows.map((p) => ({ product_id: num(p.product_id), sku: text(p.sku), name: text(p.name) })),
  };
}

/** A purchase order with its lines, its total and its notes, or null if it is not this company's. */
export async function getPurchaseOrder(db: TenantDb, ctx: Pick<TenantContext, "orgId">, poId: number): Promise<PurchaseOrder | null> {
  const [headRows, lineRows] = await db.read([
    { text: PO_HEADER_SQL, params: [ctx.orgId, poId] },
    { text: PO_LINES_SQL, params: [ctx.orgId, poId] },
  ]);
  const head = headRows[0];
  if (!head) return null;
  return buildPurchaseOrder(head, lineRows);
}

function buildPurchaseOrder(head: Record<string, unknown>, lineRows: Record<string, unknown>[]): PurchaseOrder {
  const lines = lineRows.map((l) => {
    const quantity = num(l.quantity);
    const unit = numOrNull(l.unit_cost_minor);
    return {
      product_id: num(l.product_id),
      sku: text(l.sku),
      name: text(l.name),
      quantity,
      received_quantity: num(l.received_quantity),
      unit_cost_minor: unit,
      line_total_minor: unit === null ? null : quantity * unit,
    };
  });
  return {
    po_id: num(head.po_id),
    po_number: text(head.po_number),
    supplier_id: num(head.supplier_id),
    supplier_name: text(head.supplier_name),
    status: text(head.status) as PoStatus,
    items: lines,
    total_minor: poTotalMinor(lines.map((l) => ({ quantity: l.quantity, unit_cost_minor: l.unit_cost_minor }))),
    notes: text(head.notes),
  };
}

export async function listPurchaseOrders(db: TenantDb, ctx: Pick<TenantContext, "orgId">, args: { afterId: number; status?: PoStatus; limit: number }) {
  const [rows] = await db.read([{ text: PO_PAGE_SQL, params: [ctx.orgId, args.afterId, args.status ?? null, args.limit + 1] }]);
  const page = rows.slice(0, args.limit).map((r) => ({
    po_id: num(r.po_id),
    po_number: text(r.po_number),
    supplier_name: text(r.supplier_name),
    status: text(r.status) as PoStatus,
    line_count: num(r.line_count),
  }));
  const last = page[page.length - 1];
  return { purchase_orders: page, next_cursor: rows.length > args.limit && last ? String(last.po_id) : null };
}

export async function stockStatusFor(db: TenantDb, ctx: Pick<TenantContext, "orgId">, productId: number) {
  const product = await getProduct(db, ctx, productId);
  if (!product) return null;
  return { product_id: product.product_id, sku: product.sku, on_hand: product.on_hand, inbound: product.inbound, stock_status: product.stock_status as StockStatus };
}

export async function kpis(db: TenantDb, ctx: Pick<TenantContext, "orgId">) {
  const playbook = await readPlaybook(db, ctx);
  const [kpiRows, openRows, movementRows] = await db.read([
    { text: KPI_SQL, params: [ctx.orgId, playbook.low_stock_percent] },
    { text: OPEN_PO_COUNT_SQL, params: [ctx.orgId] },
    { text: RECENT_MOVEMENTS_SQL, params: [ctx.orgId] },
  ]);
  const k = kpiRows[0] ?? {};
  const value = k.inventory_value_minor === null || k.inventory_value_minor === undefined ? null : Number(k.inventory_value_minor);
  return {
    total_products: num(k.total_products),
    low_stock_items: num(k.low_count),
    out_of_stock_items: num(k.out_count),
    inventory_value_minor: value,
    inventory_value: formatMinorAmount(value),
    products_without_cost: num(k.no_cost_count),
    open_purchase_orders: num(openRows[0]?.open_count),
    recent_movements: movementRows.map((m) => ({
      product_sku: text(m.product_sku),
      quantity_change: num(m.quantity_change),
      reason: text(m.reason) as MovementReason,
      created_at: text(m.created_at),
    })),
  };
}

export async function weeklyReviewCandidates(db: TenantDb, ctx: Pick<TenantContext, "orgId">) {
  const playbook = await readPlaybook(db, ctx);
  const [rows] = await db.read([{ text: REVIEW_CANDIDATES_SQL, params: [ctx.orgId] }]);
  const candidates = rows.map((r) => ({
    product_id: num(r.product_id),
    sku: text(r.sku),
    supplier_id: num(r.supplier_id),
    on_hand: num(r.on_hand),
    inbound: num(r.inbound),
    reorder_level: num(r.reorder_level),
    reorder_quantity: num(r.reorder_quantity),
  }));
  return { lowStockPercent: playbook.low_stock_percent, proposals: proposeReorders(candidates, playbook.low_stock_percent), truncated: rows.length >= 2000 };
}

export async function openReorderFormOptions(db: TenantDb, ctx: Pick<TenantContext, "orgId">) {
  const [rows] = await db.read([{ text: OPEN_PRODUCTS_FOR_FORM_SQL, params: [ctx.orgId] }]);
  return {
    products: rows.slice(0, 200).map((r) => ({ product_id: num(r.product_id), sku: text(r.sku), name: text(r.name), supplier_name: text(r.supplier_name), reorder_quantity: num(r.reorder_quantity) })),
    truncated: rows.length > 200,
  };
}

// ---------- writes (one transaction each) ----------

type MovementInput = { productId: number; reason: MovementReason; change: number; note: string };

/** Records one stock movement. Locks the product row so two changes cannot race. */
export function recordMovement(db: TenantDb, ctx: TenantContext, input: MovementInput) {
  return db.write(async (query: Query) => {
    // Serialise stock changes for ONE product of ONE company. A transaction-scoped
    // advisory lock needs no table privilege (FOR UPDATE on products needs UPDATE,
    // which the connector role does not have). It is released at COMMIT or ROLLBACK.
    // The key includes the company, so one company's sales never wait on another's.
    await query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`stock:${ctx.orgId}:${input.productId}`]);
    // Read AFTER taking the lock, so the stock sum includes any sale that committed first.
    const [product] = await query(
      `SELECT product_id, sku FROM public.products WHERE org_id = $1 AND product_id = $2`,
      [ctx.orgId, input.productId],
    );
    if (!product) throw new InventoryError("No product with that id in your company. Call list_products to find the right id.");
    const [sum] = await query(
      `SELECT COALESCE(SUM(quantity_change), 0)::int AS on_hand FROM public.stock_movements WHERE org_id = $1 AND product_id = $2`,
      [ctx.orgId, input.productId],
    );
    const before = num(sum?.on_hand);
    const after = onHandAfter(before, input.change);
    if (after === null) {
      throw new InventoryError(`That sale would take stock below zero (on hand ${before}). Check the quantity, or record a count adjustment first (manager only).`);
    }
    const [inserted] = await query(
      `INSERT INTO public.stock_movements (org_id, product_id, quantity_change, reason, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING movement_id`,
      [ctx.orgId, input.productId, input.change, input.reason, input.note, ctx.userId],
    );
    return { product_id: num(product.product_id), sku: text(product.sku), movement_id: num(inserted?.movement_id), on_hand_before: before, on_hand_after: after };
  });
}

/** Creates a DRAFT purchase order. Every line must be a product of the supplier. */
export function createDraftOrder(
  db: TenantDb,
  ctx: TenantContext,
  input: { supplierId: number; lines: { productId: number; quantity: number }[]; notes: string },
): Promise<PurchaseOrder> {
  return db.write(async (query: Query) => {
    const [supplier] = await query(`SELECT supplier_id FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2`, [ctx.orgId, input.supplierId]);
    if (!supplier) throw new InventoryError("No supplier with that id in your company. Call list_suppliers to find the right id.");

    const productIds = input.lines.map((l) => l.productId);
    const products = await query(
      `SELECT product_id, supplier_id FROM public.products WHERE org_id = $1 AND product_id = ANY($2::bigint[])`,
      [ctx.orgId, productIds],
    );
    const bySupplier = new Map(products.map((p) => [num(p.product_id), num(p.supplier_id)]));
    for (const line of input.lines) {
      const owner = bySupplier.get(line.productId);
      if (owner === undefined) throw new InventoryError(`No product with id ${line.productId} in your company.`);
      if (owner !== input.supplierId) throw new InventoryError(`Product ${line.productId} is not sold by this supplier. Choose products from one supplier per order.`);
    }
    if (new Set(productIds).size !== productIds.length) throw new InventoryError("Each product can appear only once in an order. Combine the quantities into one line.");

    const [po] = await query(
      `INSERT INTO public.purchase_orders (org_id, po_number, supplier_id, status, notes, created_by, updated_by)
       VALUES ($1, 'PO-' || nextval('public.purchase_order_number_seq'), $2, 'draft', $3, $4, $4)
       RETURNING po_id`,
      [ctx.orgId, input.supplierId, input.notes, ctx.userId],
    );
    const poId = num(po?.po_id);
    for (const line of input.lines) {
      await query(
        `INSERT INTO public.purchase_order_items (org_id, po_id, product_id, quantity, unit_cost_minor)
         SELECT $1::text, $2::bigint, p.product_id, $4::integer, p.unit_cost_minor
           FROM public.products AS p WHERE p.org_id = $1::text AND p.product_id = $3::bigint`,
        [ctx.orgId, poId, line.productId, line.quantity],
      );
    }
    const [head] = await query(PO_HEADER_SQL, [ctx.orgId, poId]);
    const lines = await query(PO_LINES_SQL, [ctx.orgId, poId]);
    return buildPurchaseOrder(head, lines);
  });
}

/**
 * Moves a purchase order along its state machine. A manager's move to
 * "received" books stock: one receipt movement per outstanding line, in the
 * same transaction as the status change.
 */
export function moveOrder(
  db: TenantDb,
  ctx: TenantContext,
  input: { poId: number; to: PoStatus; staffSubmitLimitMinor: number },
): Promise<PurchaseOrder> {
  return db.write(async (query: Query) => {
    const [head] = await query(`SELECT po_id, po_number, status FROM public.purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE`, [ctx.orgId, input.poId]);
    if (!head) throw new InventoryError("No purchase order with that id in your company. Call list_purchase_orders to find the right id.");
    const lines = await query(
      `SELECT i.item_id, i.product_id, i.quantity, i.received_quantity, i.unit_cost_minor FROM public.purchase_order_items AS i
        WHERE i.org_id = $1 AND i.po_id = $2 ORDER BY i.item_id`,
      [ctx.orgId, input.poId],
    );
    const check = checkPoTransition({
      from: text(head.status) as PoStatus,
      to: input.to,
      role: ctx.role,
      totalMinor: poTotalMinor(lines.map((l) => ({ quantity: num(l.quantity), unit_cost_minor: numOrNull(l.unit_cost_minor) }))),
      staffSubmitLimitMinor: input.staffSubmitLimitMinor,
    });
    if (!check.ok) throw new InventoryError(check.reason);

    if (input.to === "received") {
      for (const line of lines) {
        const outstanding = outstandingQuantity({ quantity: num(line.quantity), received_quantity: num(line.received_quantity) });
        if (outstanding === 0) continue;
        await query(
          `INSERT INTO public.stock_movements (org_id, product_id, quantity_change, reason, po_id, note, created_by)
           VALUES ($1, $2, $3, 'receipt', $4, $5, $6)`,
          [ctx.orgId, num(line.product_id), outstanding, input.poId, `Received on ${text(head.po_number)}`, ctx.userId],
        );
        await query(
          `UPDATE public.purchase_order_items SET received_quantity = quantity WHERE org_id = $1 AND item_id = $2`,
          [ctx.orgId, num(line.item_id)],
        );
      }
    }
    await query(
      `UPDATE public.purchase_orders SET status = $3, updated_by = $4, updated_at = now() WHERE org_id = $1 AND po_id = $2`,
      [ctx.orgId, input.poId, input.to, ctx.userId],
    );
    const [after] = await query(PO_HEADER_SQL, [ctx.orgId, input.poId]);
    const afterLines = await query(PO_LINES_SQL, [ctx.orgId, input.poId]);
    return buildPurchaseOrder(after, afterLines);
  });
}

/** Saves the company's playbook, merged onto what is already saved. Manager only (checked by the caller). */
export function savePlaybook(db: TenantDb, ctx: TenantContext, change: Partial<Playbook>): Promise<Playbook> {
  return db.write(async (query: Query) => {
    const [current] = await query(PLAYBOOK_SQL, [ctx.orgId]);
    const base: Playbook = current
      ? { low_stock_percent: num(current.low_stock_percent), staff_submit_limit_minor: num(current.staff_submit_limit_minor), reorder_notes: text(current.reorder_notes), updated_by: text(current.updated_by) }
      : { ...DEFAULT_PLAYBOOK };
    const next = {
      low_stock_percent: change.low_stock_percent ?? base.low_stock_percent,
      staff_submit_limit_minor: change.staff_submit_limit_minor ?? base.staff_submit_limit_minor,
      reorder_notes: change.reorder_notes ?? base.reorder_notes,
    };
    await query(
      `INSERT INTO public.company_playbook (org_id, low_stock_percent, staff_submit_limit_minor, reorder_notes, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (org_id) DO UPDATE
         SET low_stock_percent = EXCLUDED.low_stock_percent,
             staff_submit_limit_minor = EXCLUDED.staff_submit_limit_minor,
             reorder_notes = EXCLUDED.reorder_notes,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
      [ctx.orgId, next.low_stock_percent, next.staff_submit_limit_minor, next.reorder_notes, ctx.userId],
    );
    return { ...next, updated_by: ctx.userId };
  });
}

/** Re-exported so the tools and the tests name the same read statements. */
export type { ReadQuery };
