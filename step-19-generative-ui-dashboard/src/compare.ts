// compare_designs: runs ONE of the eleven business questions twice, once on the
// normalized tables (the same fixed query as answer_business_question) and once
// on the original flat spreadsheet (staging.flat_sales), for the caller's
// company only, and reports where the flat design gives a wrong, split or
// impossible answer.
//
// The flat versions are what someone would write against the sheet: group by
// its text columns and add up line_total. They show the anomalies directly:
// a customer with two cities becomes two "customers", a cell with two products
// becomes a "product" called 'A; B', and a product that was never sold cannot
// be found at all.
//
// Tenant rules are the same as questions.ts: $1 is ALWAYS the verified company,
// every table is filtered by org_id = $1 and every JOIN matches org_id; inputs
// are only $2/$3 (dates) and $4 (limit). A company sees its own flat sheet only:
// the demo sheet is org 'demo', and scripts/seed-company.mjs copies it into a
// real company. A company with no sheet gets empty flat results and says so.
import type { ReadQuery } from "./db";
import { QUESTIONS, buildQuestionQuery, type QuestionInput, type QuestionName } from "./questions";

export type Row = Record<string, string | number | null>;

export const ANOMALY_KINDS = ["customer_cities", "product_prices", "multi_product_cells"] as const;
export type AnomalyKind = (typeof ANOMALY_KINDS)[number];

const FLAT_IN_RANGE = `f.org_id = $1 AND f.order_date >= $2::date AND f.order_date < $3::date`;

type FlatQuestion = {
  sql: string;
  /** Which anomaly details are relevant to this question. */
  anomalies: AnomalyKind[];
  /** What the flat answer gets wrong (or right) for this question. */
  note: string;
};

export const FLAT_QUESTIONS: Record<QuestionName, FlatQuestion> = {
  monthly_revenue: {
    anomalies: [],
    note: "Monthly totals come out the same: the sheet's line_total is correct, it is only stored in an unnormalized way.",
    sql: `
SELECT to_char(date_trunc('month', f.order_date), 'YYYY-MM') AS month,
       count(DISTINCT f.order_id)                            AS orders,
       sum(f.line_total)                                     AS revenue
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE}
GROUP BY 1
ORDER BY 1`,
  },

  top_products: {
    anomalies: ["multi_product_cells", "product_prices"],
    note: "Rows with several products in one cell appear as a single 'product' named 'A; B', so their revenue is credited to neither real product, and units cannot be added up because quantity is text like '2; 1'.",
    sql: `
SELECT f.product_name       AS product,
       f.category_name      AS category,
       count(*)             AS sheet_rows,
       sum(f.line_total)    AS revenue
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE}
GROUP BY f.product_name, f.category_name
ORDER BY revenue DESC, product
LIMIT $4::integer`,
  },

  best_customers: {
    anomalies: ["customer_cities"],
    note: "Grouping the sheet by customer name and city splits a customer who moved into two 'customers', so their total is divided between two rows.",
    sql: `
SELECT f.customer_name               AS customer,
       f.customer_city               AS city,
       count(DISTINCT f.order_id)    AS orders,
       sum(f.line_total)             AS revenue
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE}
GROUP BY f.customer_name, f.customer_city
ORDER BY revenue DESC, customer
LIMIT $4::integer`,
  },

  revenue_by_category: {
    anomalies: ["multi_product_cells"],
    note: "Rows with several products in one cell create combined 'categories' such as 'Beverages; Household'.",
    sql: `
SELECT f.category_name    AS category,
       count(*)           AS sheet_rows,
       sum(f.line_total)  AS revenue
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE}
GROUP BY f.category_name
ORDER BY revenue DESC, category`,
  },

  revenue_by_city: {
    anomalies: ["customer_cities"],
    note: "The sheet counts a customer who moved in every city they were ever recorded in; the normalized answer uses each customer's one current city.",
    sql: `
SELECT f.customer_city                  AS city,
       count(DISTINCT f.customer_email) AS customers,
       sum(f.line_total)                AS revenue
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE}
GROUP BY f.customer_city
ORDER BY revenue DESC, city`,
  },

  average_order_value: {
    anomalies: [],
    note: "Order counts and totals agree; the sheet just repeats the order and customer on every row.",
    sql: `
SELECT count(DISTINCT f.order_id)                                       AS orders,
       coalesce(sum(f.line_total), 0)                                   AS revenue,
       round(sum(f.line_total) / nullif(count(DISTINCT f.order_id), 0), 2) AS average_order_value
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE}`,
  },

  repeat_customers: {
    anomalies: ["customer_cities"],
    note: "Grouping the sheet by customer name and city splits a customer who moved, so their orders are counted in two rows.",
    sql: `
SELECT f.customer_name                              AS customer,
       f.customer_city                              AS city,
       count(DISTINCT f.order_id)                   AS orders,
       to_char(min(f.order_date), 'YYYY-MM-DD')     AS first_order,
       to_char(max(f.order_date), 'YYYY-MM-DD')     AS last_order
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE}
GROUP BY f.customer_name, f.customer_city
HAVING count(DISTINCT f.order_id) >= 2
ORDER BY orders DESC, customer
LIMIT $4::integer`,
  },

  products_never_sold: {
    anomalies: [],
    note: "Insertion anomaly: a sales sheet only has rows for sales, so it cannot list a product that was never sold. The only way would be a fake row with no order, which this query looks for.",
    // Fake "sale" rows without an order are the only place an unsold product
    // could appear in the sheet. Rows without a date count as in range.
    sql: `
SELECT f.product_name  AS product,
       f.category_name AS category,
       f.unit_price    AS unit_price
FROM staging.flat_sales AS f
WHERE f.org_id = $1
  AND f.order_id IS NULL
  AND coalesce(f.order_date, $2::date) >= $2::date
  AND coalesce(f.order_date, $2::date) < $3::date
ORDER BY product`,
  },

  largest_orders: {
    anomalies: ["multi_product_cells"],
    note: "Order totals agree, but the sheet's row count per order is wrong where one row holds several products.",
    sql: `
SELECT f.order_id                              AS order_id,
       to_char(f.order_date, 'YYYY-MM-DD')     AS order_date,
       f.customer_name                         AS customer,
       count(*)                                AS sheet_rows,
       sum(f.line_total)                       AS total
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE}
GROUP BY f.order_id, f.order_date, f.customer_name
ORDER BY total DESC, order_id
LIMIT $4::integer`,
  },

  category_share_by_month: {
    anomalies: ["multi_product_cells"],
    note: "Rows with several products in one cell create combined 'categories', so each real category's share is understated.",
    sql: `
SELECT month,
       category,
       revenue,
       round(100 * revenue / sum(revenue) OVER (PARTITION BY month), 1) AS share_pct
FROM (
  SELECT to_char(date_trunc('month', f.order_date), 'YYYY-MM') AS month,
         f.category_name                                       AS category,
         sum(f.line_total)                                     AS revenue
  FROM staging.flat_sales AS f
  WHERE ${FLAT_IN_RANGE}
  GROUP BY 1, 2
) AS per_category
ORDER BY month, revenue DESC, category`,
  },

  // Step 18: pairs from sheet rows of the same order. A cell holding several
  // products is one "product" to the sheet, so its real pair is never counted.
  products_bought_together: {
    anomalies: ["multi_product_cells"],
    note: "A cell holding several products (for example two products separated by ';') counts as one fake product, so the sheet misses those real pairs and lists odd combined names instead.",
    sql: `
SELECT least(f.product_name, g.product_name)     AS product_a,
       greatest(f.product_name, g.product_name)  AS product_b,
       count(DISTINCT f.order_id)                AS orders_together
FROM staging.flat_sales AS f
JOIN staging.flat_sales AS g ON g.org_id = f.org_id AND g.order_id = f.order_id AND g.product_name > f.product_name
WHERE ${FLAT_IN_RANGE}
GROUP BY 1, 2
ORDER BY orders_together DESC, product_a, product_b
LIMIT $4::integer`,
  },
};

/** Anomaly details, each scoped to the company and the date range ($1..$3). */
export const ANOMALY_QUERIES: Record<AnomalyKind, string> = {
  // A customer recorded with more than one city, and the one city kept now.
  customer_cities: `
SELECT f.customer_name                                             AS customer,
       string_agg(DISTINCT f.customer_city, ', ' ORDER BY f.customer_city) AS cities_in_sheet,
       cu.city                                                     AS city_now
FROM staging.flat_sales AS f
LEFT JOIN public.customers AS cu
  ON cu.org_id = f.org_id AND cu.email = f.customer_email
WHERE ${FLAT_IN_RANGE}
GROUP BY f.customer_email, f.customer_name, cu.city
HAVING count(DISTINCT f.customer_city) > 1
ORDER BY customer
LIMIT 20`,

  // A product sold at more than one price, and its current catalog price.
  product_prices: `
SELECT f.product_name                                              AS product,
       string_agg(DISTINCT f.unit_price, ', ' ORDER BY f.unit_price) AS prices_in_sheet,
       p.unit_price                                                AS current_price
FROM staging.flat_sales AS f
LEFT JOIN public.products AS p
  ON p.org_id = f.org_id AND p.name = f.product_name
WHERE ${FLAT_IN_RANGE} AND f.product_name NOT LIKE '%;%'
GROUP BY f.product_name, p.unit_price
HAVING count(DISTINCT f.unit_price) > 1
ORDER BY product
LIMIT 20`,

  // Rows that hold several products in one cell (a first normal form violation).
  multi_product_cells: `
SELECT f.order_id      AS order_id,
       f.product_name  AS products_in_one_cell,
       f.quantity      AS quantities_in_one_cell
FROM staging.flat_sales AS f
WHERE ${FLAT_IN_RANGE} AND f.product_name LIKE '%;%'
ORDER BY order_id
LIMIT 10`,
};

export type ComparePlan = {
  queries: ReadQuery[];
  anomalyKinds: AnomalyKind[];
};

/**
 * All queries for one comparison, in order: [normalized answer, flat answer,
 * ...relevant anomaly details]. orgId MUST be the verified company (always $1).
 */
export function buildComparePlan(name: QuestionName, orgId: string, input: QuestionInput): ComparePlan {
  const flat = FLAT_QUESTIONS[name];
  const rangeParams = [orgId, input.from, input.to];
  return {
    anomalyKinds: flat.anomalies,
    queries: [
      buildQuestionQuery(name, orgId, input),
      { text: flat.sql, params: QUESTIONS[name].usesLimit ? [...rangeParams, input.limit] : rangeParams },
      ...flat.anomalies.map((kind) => ({ text: ANOMALY_QUERIES[kind], params: rangeParams })),
    ],
  };
}

const MONEY_COLUMNS = ["revenue", "total"];

/** Sums the first money column both answers have (null if none). */
function moneyTotal(rows: Row[]): { column: string; cents: number } | null {
  const column = MONEY_COLUMNS.find((name) => rows.some((row) => row[name] !== undefined && row[name] !== null));
  if (!column) return null;
  return { column, cents: rows.reduce((sum, row) => sum + Math.round(Number(row[column] ?? 0) * 100), 0) };
}

const money = (cents: number): string => (cents / 100).toFixed(2);

/** Plain-English findings for the model, from the two answers and the anomaly rows. */
export function compareFindings(
  name: QuestionName,
  flatRows: Row[],
  normalizedRows: Row[],
  anomalies: Partial<Record<AnomalyKind, Row[]>>,
  sheetIsEmpty: boolean,
): string[] {
  if (sheetIsEmpty) {
    return ["Your company has no flat sales sheet in this date range, so there is nothing to compare."];
  }
  const findings = [
    `Flat sheet: ${flatRows.length} row(s); normalized tables: ${normalizedRows.length} row(s).`,
    FLAT_QUESTIONS[name].note,
  ];
  const flatTotal = moneyTotal(flatRows);
  const normalizedTotal = moneyTotal(normalizedRows);
  if (flatTotal && normalizedTotal && flatTotal.column === normalizedTotal.column && !QUESTIONS[name].usesLimit) {
    findings.push(
      flatTotal.cents === normalizedTotal.cents
        ? `Total ${flatTotal.column} is the same in both designs: ${money(flatTotal.cents)}.`
        : `Total ${flatTotal.column} differs: sheet ${money(flatTotal.cents)}, normalized ${money(normalizedTotal.cents)}.`,
    );
  }
  for (const row of anomalies.customer_cities ?? []) {
    findings.push(
      `Update anomaly: the sheet records ${JSON.stringify(row.customer)} in more than one city (${row.cities_in_sheet}); the customers table keeps one city${row.city_now ? `, ${row.city_now}` : ""}, from the latest order.`,
    );
  }
  for (const row of anomalies.product_prices ?? []) {
    findings.push(
      `The sheet shows ${JSON.stringify(row.product)} at more than one price (${row.prices_in_sheet}) with no way to tell which is current; products keeps the current price${row.current_price ? ` (${row.current_price})` : ""}, and each sale keeps its own price in order_items.unit_price.`,
    );
  }
  const cells = anomalies.multi_product_cells ?? [];
  if (cells.length > 0) {
    // Step 18: every such order (up to the query's 10), not only the first, so
    // a client can show them all without guessing.
    findings.push(
      `First normal form: ${cells.length} sheet row(s) in range hold several products in one cell: ${cells
        .map((cell) => `order ${cell.order_id}: ${JSON.stringify(cell.products_in_one_cell)}`)
        .join("; ")}.`,
    );
  }
  return findings;
}
