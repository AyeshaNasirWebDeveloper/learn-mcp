-- Demo: composite foreign keys stop a row from pointing at ANOTHER company's row.
-- Run with: npm run db:demo:cross-org
-- Everything ends in ROLLBACK, so nothing is kept.
--
-- A failed statement would abort the rest of a multi-statement script, so each
-- attempt runs inside its own BEGIN ... EXCEPTION block in a DO statement, and
-- the outcome is written to a temporary table we read at the end:
--   - "accepted (N row(s))" with the real row count (GET DIAGNOSTICS), so an
--     INSERT that matched nothing shows "0 row(s)" instead of looking like success;
--   - "refused: foreign key (23503)" only for a foreign-key violation;
--   - "UNEXPECTED error, SQLSTATE x" for any other error, so it is never
--     mistaken for the refusal we want to prove.
BEGIN;

CREATE TEMP TABLE fk_demo (step integer, attempt text, outcome text) ON COMMIT DROP;

-- A second company, 'other', with one customer, category and product.
INSERT INTO public.customers (org_id, name, email, city)
VALUES ('other', 'Other Company Buyer', 'buyer@other-company.example', 'Lahore');
INSERT INTO public.categories (org_id, name) VALUES ('other', 'Other Category');
INSERT INTO public.products (org_id, category_id, name, unit_price)
SELECT 'other', category_id, 'Other Product', 99.00
FROM public.categories WHERE org_id = 'other' AND name = 'Other Category';

DO $$
DECLARE
  n integer;
BEGIN
  -- 1. Control: a 'demo' order for a 'demo' customer is accepted.
  BEGIN
    INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
    SELECT 'demo', 'DEMO-FK-OK', customer_id, DATE '2025-12-31'
    FROM public.customers WHERE org_id = 'demo' AND email = 'orders@mehran-retail.example';
    GET DIAGNOSTICS n = ROW_COUNT;
    INSERT INTO fk_demo VALUES (1, 'demo order -> demo customer', format('accepted (%s row(s))', n));
  EXCEPTION
    WHEN foreign_key_violation THEN
      INSERT INTO fk_demo VALUES (1, 'demo order -> demo customer', 'refused: foreign key (23503)');
    WHEN OTHERS THEN
      INSERT INTO fk_demo VALUES (1, 'demo order -> demo customer', 'UNEXPECTED error, SQLSTATE ' || SQLSTATE);
  END;

  -- 2. A 'demo' order that points at the OTHER company's customer id.
  --    (demo, that id) does not exist in customers, so the foreign key refuses it.
  BEGIN
    INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
    SELECT 'demo', 'DEMO-FK-BAD', customer_id, DATE '2025-12-31'
    FROM public.customers WHERE org_id = 'other' AND email = 'buyer@other-company.example';
    GET DIAGNOSTICS n = ROW_COUNT;
    INSERT INTO fk_demo VALUES (2, 'demo order -> OTHER company''s customer', format('accepted (%s row(s))', n));
  EXCEPTION
    WHEN foreign_key_violation THEN
      INSERT INTO fk_demo VALUES (2, 'demo order -> OTHER company''s customer', 'refused: foreign key (23503)');
    WHEN OTHERS THEN
      INSERT INTO fk_demo VALUES (2, 'demo order -> OTHER company''s customer', 'UNEXPECTED error, SQLSTATE ' || SQLSTATE);
  END;

  -- 3. A 'demo' order line that points at the OTHER company's product id.
  BEGIN
    INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
    SELECT 'demo', 'SO-2025-0001', product_id, 1, 99.00
    FROM public.products WHERE org_id = 'other' AND name = 'Other Product';
    GET DIAGNOSTICS n = ROW_COUNT;
    INSERT INTO fk_demo VALUES (3, 'demo order line -> OTHER company''s product', format('accepted (%s row(s))', n));
  EXCEPTION
    WHEN foreign_key_violation THEN
      INSERT INTO fk_demo VALUES (3, 'demo order line -> OTHER company''s product', 'refused: foreign key (23503)');
    WHEN OTHERS THEN
      INSERT INTO fk_demo VALUES (3, 'demo order line -> OTHER company''s product', 'UNEXPECTED error, SQLSTATE ' || SQLSTATE);
  END;

  -- 4. Control: a 'demo' order line for a 'demo' product is accepted
  --    (Rose Water into the control order from step 1).
  BEGIN
    INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
    SELECT 'demo', 'DEMO-FK-OK', product_id, 1, unit_price
    FROM public.products WHERE org_id = 'demo' AND name = 'Rose Water 250ml';
    GET DIAGNOSTICS n = ROW_COUNT;
    INSERT INTO fk_demo VALUES (4, 'demo order line -> demo product', format('accepted (%s row(s))', n));
  EXCEPTION
    WHEN foreign_key_violation THEN
      INSERT INTO fk_demo VALUES (4, 'demo order line -> demo product', 'refused: foreign key (23503)');
    WHEN OTHERS THEN
      INSERT INTO fk_demo VALUES (4, 'demo order line -> demo product', 'UNEXPECTED error, SQLSTATE ' || SQLSTATE);
  END;
END $$;

SELECT step, attempt, outcome FROM fk_demo ORDER BY step;

ROLLBACK;
