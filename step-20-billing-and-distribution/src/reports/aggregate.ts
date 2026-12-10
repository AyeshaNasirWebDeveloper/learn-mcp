// Step 13: the arithmetic of the sales report, as PURE functions.
// Step 14: a report covers a PERIOD of whole months (1 to 36), not only one
// calendar year, so months are keyed "YYYY-MM" (January 2024 and January 2025
// are different months) and summarize() lists every month of the period.
//
// The Workflow reads the period's orders in pages (one durable step per page) and
// never keeps raw rows: each page step turns its rows into a small PARTIAL
// (per month, per product, per customer), and only that partial is saved as the
// step's result. A step result must stay under 1 MiB, and a page of at most
// PAGE_SIZE orders gives a partial far below that. At the end the partials are
// merged into the report's summaries.
//
// Money is counted in whole CENTS (integers), never in floating-point rupees,
// so adding thousands of lines can never drift by a fraction of a cent.
//
// No Workers imports: the Node-run Neon tests and the Workers unit tests both
// load this file.

/** Orders read per page step. */
export const PAGE_SIZE = 200;
/** A safety stop: more pages than this means something is wrong (200 x 200 = 40,000 orders). */
export const MAX_PAGES = 200;
/** How many products and customers the saved summaries keep (ranked by revenue). */
export const TOP_N = 10;

/** Keyset cursor: the last (order_date, order_id) of the previous page. */
export type Cursor = { date: string; orderId: string };
/** Before every real order: the year filter keeps the page inside the year anyway. */
export const START_CURSOR: Cursor = { date: "0001-01-01", orderId: "" };

/** One order line as the page query returns it (numeric columns arrive as strings). */
export type PageRow = {
  order_id: unknown;
  order_date: unknown;
  customer_id: unknown;
  customer_name: unknown;
  product_id: unknown;
  product_name: unknown;
  quantity: unknown;
  unit_price: unknown;
};

type MonthTotals = { orders: number; units: number; revenue_cents: number };
type ProductTotals = { name: string; units: number; revenue_cents: number };
type CustomerTotals = { name: string; orders: number; revenue_cents: number };

/** The saved result of ONE page step. Plain JSON, so the Workflow engine can store it. */
export type PagePartial = {
  orders: number;
  /** Set of order_ids seen in this page (for cross-page deduplication in summarize). */
  orderIds: Set<string>;
  lines: number;
  /** "YYYY-MM" (Step 14; Step 13 keyed only "01" to "12"). */
  months: Record<string, MonthTotals>;
  /** Keyed by product id (as text). */
  products: Record<string, ProductTotals>;
  /** Keyed by customer id (as text). */
  customers: Record<string, CustomerTotals>;
};

/** "12.50" -> 1250. Prices are numeric(12,2), so two decimals at most. */
export function toCents(value: unknown): number {
  const text = String(value);
  if (!/^-?\d+(\.\d{1,2})?$/.test(text)) throw new Error("toCents: not a money amount with at most 2 decimals");
  const [whole, fraction = ""] = text.replace("-", "").split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return text.startsWith("-") ? -cents : cents;
}

export const fromCents = (cents: number): number => Math.round(cents) / 100;

/**
 * Turns the rows of ONE page into a partial. Rows are order lines; an order
 * with no lines arrives as one row with a null product (counted as an order
 * with no revenue). Each order is counted once per month and once per customer.
 */
export function aggregatePage(rows: readonly PageRow[]): PagePartial {
  const partial: PagePartial = { orders: 0, orderIds: new Set(), lines: 0, months: {}, products: {}, customers: {} };
  const seenOrders = new Set<string>();
  for (const row of rows) {
    const orderId = String(row.order_id);
    const month = String(row.order_date).slice(0, 7);
    const customerKey = String(row.customer_id);
    const m = (partial.months[month] ??= { orders: 0, units: 0, revenue_cents: 0 });
    const c = (partial.customers[customerKey] ??= { name: String(row.customer_name), orders: 0, revenue_cents: 0 });
    if (!seenOrders.has(orderId)) {
      seenOrders.add(orderId);
      partial.orderIds.add(orderId);
      partial.orders += 1;
      m.orders += 1;
      c.orders += 1;
    }
    if (row.product_id === null || row.product_id === undefined) continue;
    const quantity = Number(row.quantity);
    const lineCents = quantity * toCents(row.unit_price);
    partial.lines += 1;
    m.units += quantity;
    m.revenue_cents += lineCents;
    c.revenue_cents += lineCents;
    const p = (partial.products[String(row.product_id)] ??= { name: String(row.product_name), units: 0, revenue_cents: 0 });
    p.units += quantity;
    p.revenue_cents += lineCents;
  }
  return partial;
}

/** The cursor after this page, or null when the page was the last one. */
export function nextCursor(rows: readonly PageRow[], ordersInPage: number, pageSize = PAGE_SIZE): Cursor | null {
  if (ordersInPage < pageSize || rows.length === 0) return null;
  const last = rows[rows.length - 1];
  return { date: String(last.order_date), orderId: String(last.order_id) };
}

/** One entry per month of the period, in date order. `month` is 1-12, `period` "YYYY-MM". */
export type MonthlySummary = { period: string; year: number; month: number; orders: number; units: number; revenue: number }[];

/** A report period: whole months, start inclusive, end EXCLUSIVE, both "YYYY-MM-01". */
export type Period = { start: string; end: string };

const MONTH_START = /^(\d{4})-(\d{2})-01$/;

/** Every "YYYY-MM" of a period, in order. Throws on a period that is not whole months. */
export function monthsOf(period: Period): string[] {
  const a = MONTH_START.exec(period.start);
  const b = MONTH_START.exec(period.end);
  if (!a || !b) throw new Error("monthsOf: a period starts and ends on the first day of a month");
  let index = Number(a[1]) * 12 + Number(a[2]) - 1;
  const end = Number(b[1]) * 12 + Number(b[2]) - 1;
  if (end <= index) throw new Error("monthsOf: the period must end after it starts");
  const out: string[] = [];
  for (; index < end; index++) out.push(`${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`);
  return out;
}

/** The calendar year as a period. */
export const yearPeriod = (year: number): Period => ({ start: `${year}-01-01`, end: `${year + 1}-01-01` });
export type ProductSummary = {
  top: { product_id: number; name: string; units: number; revenue: number }[];
  products_sold: number;
};
export type CustomerSummary = {
  top: { customer_id: number; name: string; orders: number; revenue: number }[];
  customers_buying: number;
};
export type ReportTotals = { orders: number; lines: number; units: number; revenue: number; pages: number };
export type ReportSummary = {
  monthly: MonthlySummary;
  products: ProductSummary;
  customers: CustomerSummary;
  totals: ReportTotals;
};

// Ranked by revenue, then by id, so the same data always gives the same order.
const byRevenueThenId = <T extends { revenue_cents: number }>(a: [string, T], b: [string, T]): number =>
  b[1].revenue_cents - a[1].revenue_cents || Number(a[0]) - Number(b[0]);

/** Merges every page's partial into the report's summaries (deterministic). */
export function summarize(partials: readonly PagePartial[], period: Period, topN = TOP_N): ReportSummary {
  // Every month of the period is listed, with zeros where there were no orders.
  const months = new Map<string, MonthTotals>();
  for (const key of monthsOf(period)) months.set(key, { orders: 0, units: 0, revenue_cents: 0 });
  const products = new Map<string, ProductTotals>();
  const customers = new Map<string, CustomerTotals>();
  let orders = 0;
  let lines = 0;
  const allOrderIds = new Set<string>();
  for (const part of partials) {
    // Cross-page deduplication: only count orders not seen in previous pages
    if (!(part.orderIds instanceof Set)) {
      // Old partial without orderIds field: count all orders without dedup
      orders += part.orders;
      lines += part.lines;
      for (const [key, value] of Object.entries(part.months)) {
        const m = months.get(key);
        if (!m) continue;
        m.orders += value.orders;
        m.units += value.units;
        m.revenue_cents += value.revenue_cents;
      }
      for (const [key, value] of Object.entries(part.products)) {
        const p = products.get(key);
        if (p) {
          p.units += value.units;
          p.revenue_cents += value.revenue_cents;
        } else products.set(key, { ...value });
      }
      for (const [key, value] of Object.entries(part.customers)) {
        const c = customers.get(key);
        if (c) {
          c.orders += value.orders;
          c.revenue_cents += value.revenue_cents;
        } else customers.set(key, { ...value });
      }
      continue;
    }
    const orderIds = part.orderIds;
    const newOrderIds = new Set<string>(orderIds);
    for (const oid of allOrderIds) {
      newOrderIds.delete(oid);
    }
    for (const oid of orderIds) allOrderIds.add(oid);
    orders += newOrderIds.size;
    lines += part.lines;
    for (const [key, value] of Object.entries(part.months)) {
      const m = months.get(key);
      if (!m) continue;
      m.orders += value.orders;
      m.units += value.units;
      m.revenue_cents += value.revenue_cents;
    }
    for (const [key, value] of Object.entries(part.products)) {
      const p = products.get(key);
      if (p) {
        p.units += value.units;
        p.revenue_cents += value.revenue_cents;
      } else products.set(key, { ...value });
    }
    // The same customer can appear on several pages; their orders never repeat
    // across pages (each order is on exactly one page), so plain sums are right.
    for (const [key, value] of Object.entries(part.customers)) {
      const c = customers.get(key);
      if (c) {
        c.orders += value.orders;
        c.revenue_cents += value.revenue_cents;
      } else customers.set(key, { ...value });
    }
  }
  const monthly: MonthlySummary = [...months.entries()].map(([key, m]) => ({
    period: key,
    year: Number(key.slice(0, 4)),
    month: Number(key.slice(5, 7)),
    orders: m.orders,
    units: m.units,
    revenue: fromCents(m.revenue_cents),
  }));
  const totalCents = [...months.values()].reduce((sum, m) => sum + m.revenue_cents, 0);
  const units = [...months.values()].reduce((sum, m) => sum + m.units, 0);
  return {
    monthly,
    products: {
      top: [...products.entries()]
        .sort(byRevenueThenId)
        .slice(0, topN)
        .map(([id, p]) => ({ product_id: Number(id), name: p.name, units: p.units, revenue: fromCents(p.revenue_cents) })),
      products_sold: products.size,
    },
    customers: {
      top: [...customers.entries()]
        .sort(byRevenueThenId)
        .slice(0, topN)
        .map(([id, c]) => ({ customer_id: Number(id), name: c.name, orders: c.orders, revenue: fromCents(c.revenue_cents) })),
      customers_buying: customers.size,
    },
    totals: { orders, lines, units, revenue: fromCents(totalCents), pages: partials.length },
  };
}
