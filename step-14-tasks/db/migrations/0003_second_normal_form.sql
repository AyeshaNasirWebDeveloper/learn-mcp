-- Migration 0003: SECOND NORMAL FORM (2NF).
--
-- Rule: in a table whose key has several columns, every other column must
-- depend on the WHOLE key, not on part of it.
-- In staging.sales_lines_1nf one sale line is identified by (org_id, order_id,
-- product_name). Checking each column against that key:
--   order_date, customer_name, customer_email, customer_city
--       depend only on (org_id, order_id): the order, not the product
--       -> PARTIAL dependency, moved to staging.orders_2nf
--   category_name
--       depends only on (org_id, product_name): the product, not the order
--       -> PARTIAL dependency, moved to staging.products_2nf
--   quantity, unit_price
--       depend on the whole key: how many of THIS product in THIS order, at the
--       price charged on THAT sale -> stay in staging.order_items_2nf
--
-- These staging tables are kept for the walkthrough in NOTES.md. Like 0002, this
-- migration only reads earlier tables. The PRIMARY KEYs double as checks: if an
-- order had two different dates or customers, or a product two categories, the
-- INSERT would fail with a duplicate-key error instead of silently picking one.

CREATE TABLE staging.orders_2nf (
  org_id          text NOT NULL,
  order_id        text NOT NULL,
  order_date      date NOT NULL,
  customer_name   text NOT NULL,
  customer_email  text NOT NULL,
  customer_city   text NOT NULL,   -- still copied per order: the 3NF step fixes this
  PRIMARY KEY (org_id, order_id)
);

INSERT INTO staging.orders_2nf (org_id, order_id, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_lines_1nf;

CREATE TABLE staging.products_2nf (
  org_id         text NOT NULL,
  product_name   text NOT NULL,
  category_name  text NOT NULL,   -- still a name per product: the 3NF step fixes this
  PRIMARY KEY (org_id, product_name)
);

INSERT INTO staging.products_2nf (org_id, product_name, category_name)
SELECT DISTINCT org_id, product_name, category_name
FROM staging.sales_lines_1nf;

CREATE TABLE staging.order_items_2nf (
  org_id        text          NOT NULL,
  order_id      text          NOT NULL,
  product_name  text          NOT NULL,
  quantity      integer       NOT NULL CHECK (quantity > 0),
  unit_price    numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_items_2nf (org_id, order_id, product_name, quantity, unit_price)
SELECT org_id, order_id, product_name, quantity, unit_price
FROM staging.sales_lines_1nf;
