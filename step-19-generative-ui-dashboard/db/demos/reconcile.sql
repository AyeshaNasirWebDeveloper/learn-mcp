-- Demo: prove the normalized tables hold exactly the same sales as the sheet.
-- Run with: npm run db:demo:reconcile
-- READ ONLY: the transaction cannot change anything, and it ends in ROLLBACK.
BEGIN;
SET TRANSACTION READ ONLY;

-- 1. How many rows each design has.
SELECT (SELECT count(*) FROM staging.flat_sales      WHERE org_id = 'demo') AS sheet_rows,
       (SELECT count(*) FROM staging.sales_lines_1nf WHERE org_id = 'demo') AS lines_1nf,
       (SELECT count(*) FROM public.categories       WHERE org_id = 'demo') AS categories,
       (SELECT count(*) FROM public.customers        WHERE org_id = 'demo') AS customers,
       (SELECT count(*) FROM public.products         WHERE org_id = 'demo') AS products,
       (SELECT count(*) FROM public.orders           WHERE org_id = 'demo') AS orders,
       (SELECT count(*) FROM public.order_items      WHERE org_id = 'demo') AS order_items;

-- 2. The grand total must be the same in both designs.
SELECT (SELECT sum(line_total) FROM staging.flat_sales WHERE org_id = 'demo')            AS sheet_total,
       (SELECT sum(quantity * unit_price) FROM public.order_items WHERE org_id = 'demo') AS normalized_total;

-- 3. And so must every single order's total: count the orders that differ.
SELECT count(*) AS orders_with_different_totals
FROM (
  SELECT order_id, sum(line_total) AS total
  FROM staging.flat_sales WHERE org_id = 'demo' GROUP BY order_id
) AS sheet
FULL JOIN (
  SELECT order_id, sum(quantity * unit_price) AS total
  FROM public.order_items WHERE org_id = 'demo' GROUP BY order_id
) AS normalized USING (order_id)
WHERE sheet.total IS DISTINCT FROM normalized.total;

-- 3b. And so must every single LINE (order, product, quantity, price), in both
--     directions: a swapped quantity or price could keep an order total equal.
--     0 and 0 means the two designs hold exactly the same lines.
SELECT
  (SELECT count(*) FROM (
     SELECT order_id, product_name, quantity, unit_price
     FROM staging.sales_lines_1nf WHERE org_id = 'demo'
     EXCEPT
     SELECT i.order_id, p.name, i.quantity, i.unit_price
     FROM public.order_items AS i
     JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = 'demo'
  ) AS a) AS lines_missing_in_normalized,
  (SELECT count(*) FROM (
     SELECT i.order_id, p.name, i.quantity, i.unit_price
     FROM public.order_items AS i
     JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = 'demo'
     EXCEPT
     SELECT order_id, product_name, quantity, unit_price
     FROM staging.sales_lines_1nf WHERE org_id = 'demo'
  ) AS b) AS lines_extra_in_normalized;

-- 4. The conflicts were resolved by the documented rule (latest order / sale).
SELECT name, city FROM public.customers
WHERE org_id = 'demo' AND email = 'orders@mehran-retail.example';

SELECT name, unit_price FROM public.products
WHERE org_id = 'demo' AND name = 'Green Tea 100g';

-- 5. ... while the sheet still shows BOTH original values.
SELECT DISTINCT customer_city FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_email = 'orders@mehran-retail.example'
ORDER BY customer_city;

SELECT DISTINCT unit_price FROM staging.flat_sales
WHERE org_id = 'demo' AND product_name = 'Green Tea 100g'
ORDER BY unit_price;

-- 6. The product that was never sold exists in the catalog (insertion anomaly fixed).
SELECT p.name, c.name AS category, p.unit_price
FROM public.products AS p
JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = 'demo'
  AND NOT EXISTS (
    SELECT 1 FROM public.order_items AS i
    WHERE i.org_id = p.org_id AND i.product_id = p.product_id
  );

ROLLBACK;
