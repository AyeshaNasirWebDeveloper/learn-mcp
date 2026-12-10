// The eleven business questions answer_business_question can run (Step 18
// added products_bought_together, the basket analysis the manual evals asked for).
//
// Each question is FIXED SQL that we wrote and reviewed. The model only picks a
// question by name and may set a date range and a row limit; it never sends SQL.
//
// Tenant rules, enforced in every query below:
// - $1 is ALWAYS the company (org_id) from the verified access token. It is
//   never taken from tool input.
// - Every table is filtered by org_id = $1, and every JOIN matches org_id as
//   well as the id (composite keys), so a row can only meet rows of its own
//   company. test/sales-tools.test.ts checks this statically.
// - Inputs are bound as $2, $3 (and $4 for a limit), never put into the SQL text.
//
// Dates come back as 'YYYY-MM-DD' text and money as numeric text, so the
// results are plain JSON for the model.
import type { ReadQuery } from "./db";

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "products_never_sold",
  "largest_orders",
  "category_share_by_month",
  "products_bought_together",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

export type Question = {
  /** One line for the model and for describe/answer text. */
  description: string;
  /** Whether the SQL uses $4 (row limit). Every question uses $1..$3. */
  usesLimit: boolean;
  sql: string;
};

// Revenue of one order line, used throughout.
const LINE_REVENUE = "i.quantity * i.unit_price";

// orders o JOIN order_items i, on the composite key (org_id, order_id).
const ORDERS_WITH_ITEMS = `
  FROM public.orders AS o
  JOIN public.order_items AS i
    ON i.org_id = o.org_id AND i.order_id = o.order_id`;

const IN_RANGE = `o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`;

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    description: "Revenue and number of orders per calendar month.",
    usesLimit: false,
    sql: `
SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
       count(DISTINCT o.order_id)                            AS orders,
       sum(${LINE_REVENUE})                                  AS revenue
${ORDERS_WITH_ITEMS}
WHERE ${IN_RANGE}
GROUP BY 1
ORDER BY 1`,
  },

  top_products: {
    description: "Products ranked by revenue, with units sold.",
    usesLimit: true,
    sql: `
SELECT p.name                AS product,
       c.name                AS category,
       sum(i.quantity)       AS units,
       sum(${LINE_REVENUE})  AS revenue
${ORDERS_WITH_ITEMS}
JOIN public.products AS p
  ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN public.categories AS c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE ${IN_RANGE}
GROUP BY p.product_id, p.name, c.name
ORDER BY revenue DESC, product
LIMIT $4::integer`,
  },

  best_customers: {
    description: "Customers ranked by revenue, with their number of orders.",
    usesLimit: true,
    sql: `
SELECT cu.name                     AS customer,
       cu.city                     AS city,
       count(DISTINCT o.order_id)  AS orders,
       sum(${LINE_REVENUE})        AS revenue
${ORDERS_WITH_ITEMS}
JOIN public.customers AS cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_RANGE}
GROUP BY cu.customer_id, cu.name, cu.city
ORDER BY revenue DESC, customer
LIMIT $4::integer`,
  },

  revenue_by_category: {
    description: "Revenue and units sold per product category.",
    usesLimit: false,
    sql: `
SELECT c.name                AS category,
       sum(i.quantity)       AS units,
       sum(${LINE_REVENUE})  AS revenue
${ORDERS_WITH_ITEMS}
JOIN public.products AS p
  ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN public.categories AS c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE ${IN_RANGE}
GROUP BY c.name
ORDER BY revenue DESC, category`,
  },

  revenue_by_city: {
    description: "Revenue per customer city (each customer's current city).",
    usesLimit: false,
    sql: `
SELECT cu.city                     AS city,
       count(DISTINCT cu.customer_id) AS customers,
       sum(${LINE_REVENUE})        AS revenue
${ORDERS_WITH_ITEMS}
JOIN public.customers AS cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_RANGE}
GROUP BY cu.city
ORDER BY revenue DESC, city`,
  },

  average_order_value: {
    description: "Number of orders, total revenue and the average order value.",
    usesLimit: false,
    sql: `
SELECT count(*)                    AS orders,
       coalesce(sum(total), 0)     AS revenue,
       round(avg(total), 2)        AS average_order_value
FROM (
  SELECT o.order_id, sum(${LINE_REVENUE}) AS total
  ${ORDERS_WITH_ITEMS}
  WHERE ${IN_RANGE}
  GROUP BY o.order_id
) AS per_order`,
  },

  repeat_customers: {
    description: "Customers with two or more orders, most orders first.",
    usesLimit: true,
    sql: `
SELECT cu.name                                      AS customer,
       count(*)                                     AS orders,
       to_char(min(o.order_date), 'YYYY-MM-DD')     AS first_order,
       to_char(max(o.order_date), 'YYYY-MM-DD')     AS last_order
FROM public.orders AS o
JOIN public.customers AS cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_RANGE}
GROUP BY cu.customer_id, cu.name
HAVING count(*) >= 2
ORDER BY orders DESC, customer
LIMIT $4::integer`,
  },

  products_never_sold: {
    description: "Catalog products with no sales in the date range.",
    usesLimit: false,
    sql: `
SELECT p.name        AS product,
       c.name        AS category,
       p.unit_price  AS unit_price
FROM public.products AS p
JOIN public.categories AS c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1
  AND NOT EXISTS (
    SELECT 1
    FROM public.order_items AS i
    JOIN public.orders AS o
      ON o.org_id = i.org_id AND o.order_id = i.order_id
    WHERE i.org_id = p.org_id
      AND i.product_id = p.product_id
      AND o.order_date >= $2::date AND o.order_date < $3::date
  )
ORDER BY product`,
  },

  largest_orders: {
    description: "The biggest orders by value, with customer and number of lines.",
    usesLimit: true,
    sql: `
SELECT o.order_id                              AS order_id,
       to_char(o.order_date, 'YYYY-MM-DD')     AS order_date,
       cu.name                                 AS customer,
       count(*)                                AS lines,
       sum(${LINE_REVENUE})                    AS total
${ORDERS_WITH_ITEMS}
JOIN public.customers AS cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_RANGE}
GROUP BY o.order_id, o.order_date, cu.name
ORDER BY total DESC, order_id
LIMIT $4::integer`,
  },

  category_share_by_month: {
    description: "Each category's share (%) of every month's revenue.",
    usesLimit: false,
    sql: `
SELECT month,
       category,
       revenue,
       round(100 * revenue / sum(revenue) OVER (PARTITION BY month), 1) AS share_pct
FROM (
  SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
         c.name                                                AS category,
         sum(${LINE_REVENUE})                                  AS revenue
  ${ORDERS_WITH_ITEMS}
  JOIN public.products AS p
    ON p.org_id = i.org_id AND p.product_id = i.product_id
  JOIN public.categories AS c
    ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE ${IN_RANGE}
  GROUP BY 1, 2
) AS per_category
ORDER BY month, revenue DESC, category`,
  },

  // Step 18: basket analysis. Each pair of DIFFERENT products in the same order
  // is counted once per order (b.product_id > a.product_id), and least/greatest
  // print every pair in the same alphabetical order.
  products_bought_together: {
    description: "Pairs of products most often bought in the same order, with how many orders contain both.",
    usesLimit: true,
    sql: `
SELECT least(pa.name, pb.name)     AS product_a,
       greatest(pa.name, pb.name)  AS product_b,
       count(DISTINCT o.order_id)  AS orders_together
FROM public.orders AS o
JOIN public.order_items AS a ON a.org_id = o.org_id AND a.order_id = o.order_id
JOIN public.order_items AS b ON b.org_id = a.org_id AND b.order_id = a.order_id AND b.product_id > a.product_id
JOIN public.products AS pa ON pa.org_id = a.org_id AND pa.product_id = a.product_id
JOIN public.products AS pb ON pb.org_id = b.org_id AND pb.product_id = b.product_id
WHERE ${IN_RANGE}
GROUP BY 1, 2
ORDER BY orders_together DESC, product_a, product_b
LIMIT $4::integer`,
  },
};

export type QuestionInput = { from: string; to: string; limit: number };

/**
 * Step 18: the dates the company's orders cover. Read only when a date range
 * returned nothing, so "this year" with no data can be explained ("your orders
 * run from ... to ...") instead of a bare empty answer.
 */
export const DATA_RANGE_SQL = `SELECT min(order_date)::text AS first_order_date, max(order_date)::text AS last_order_date, count(*)::int AS orders FROM public.orders WHERE org_id = $1`;

/** The sentence for an empty range, from one DATA_RANGE_SQL row. */
export function emptyRangeNote(span: Record<string, unknown> | undefined): string {
  const orders = Number(span?.orders ?? 0);
  if (orders === 0) return "Your company has no orders recorded yet.";
  return `No sales in this range. Your company's orders run from ${String(span?.first_order_date)} to ${String(span?.last_order_date)} (${orders} orders): tell the user, and offer that period instead.`;
}

/**
 * Builds the query for one question. orgId MUST be the verified company from
 * the token (identity.orgId); it is always parameter $1.
 */
export function buildQuestionQuery(name: QuestionName, orgId: string, input: QuestionInput): ReadQuery {
  const question = QUESTIONS[name];
  const params: unknown[] = [orgId, input.from, input.to];
  if (question.usesLimit) params.push(input.limit);
  return { text: question.sql, params };
}
