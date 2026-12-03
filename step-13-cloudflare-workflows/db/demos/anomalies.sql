-- Demo: the three anomalies of the flat sales sheet (staging.flat_sales).
-- Run with: npm run db:demo:anomalies
-- Everything runs inside ONE transaction that ends in ROLLBACK, so no change
-- made here is kept: the staging table is exactly the same afterwards.
BEGIN;

-- 0. The anomaly that is ALREADY in the data. Mehran Retail's city is stored on
--    every row, and the sheet says two different things, so "where is Mehran
--    Retail?" has no single answer.
SELECT customer_city, COUNT(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_email = 'orders@mehran-retail.example'
GROUP BY customer_city
ORDER BY customer_city;

-- 1. UPDATE ANOMALY. Indus Mart moves from Sukkur to Larkana. The city is a
--    fact about the customer, but it is copied onto every one of its rows, so a
--    fix that reaches only some rows (here: the Q1 rows a clerk had filtered)
--    leaves the customer in two cities at once.
UPDATE staging.flat_sales
SET customer_city = 'Larkana'
WHERE org_id = 'demo'
  AND customer_email = 'buying@indus-mart.example'
  AND order_date < '2025-04-01';

SELECT customer_city, COUNT(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_email = 'buying@indus-mart.example'
GROUP BY customer_city
ORDER BY customer_city;

-- 2. INSERTION ANOMALY. Stockroom adds Rose Water 250ml to its catalog before
--    anyone buys it. A sales sheet only has rows for sales, so the only way to
--    record the product is a fake "sale" with no order, date or customer.
INSERT INTO staging.flat_sales (org_id, category_name, product_name, unit_price)
VALUES ('demo', 'Personal Care', 'Rose Water 250ml', '380.00');

--    The fake row now distorts simple questions such as "how many sales rows?".
SELECT COUNT(*)                 AS all_rows,
       COUNT(order_id)          AS rows_with_an_order,
       COUNT(DISTINCT order_id) AS orders
FROM staging.flat_sales
WHERE org_id = 'demo';

-- 3. DELETION ANOMALY. Saffron Threads 2g was sold once, in order SO-2025-0137.
--    Its category and price exist only on that sale's row.
SELECT product_name, category_name, unit_price
FROM staging.flat_sales
WHERE org_id = 'demo' AND product_name = 'Saffron Threads 2g';

--    The customer cancels that order and its row is deleted ...
DELETE FROM staging.flat_sales
WHERE org_id = 'demo' AND order_id = 'SO-2025-0137';

--    ... and the product's facts are gone with it: no category, no price.
SELECT product_name, category_name, unit_price
FROM staging.flat_sales
WHERE org_id = 'demo' AND product_name = 'Saffron Threads 2g';

-- Undo everything above.
ROLLBACK;
