-- Migration 0004: THIRD NORMAL FORM (3NF), the final business tables.
--
-- Rule: no column may depend on another NON-key column; each fact is stored
-- once, in the table it describes.
-- What still breaks it after 2NF:
--   staging.orders_2nf:   customer_name and customer_city depend on
--                         customer_email (a non-key column), not on the order
--                         -> customers table; orders keep only customer_id
--   staging.products_2nf: the category's name is a fact about the category,
--                         repeated per product
--                         -> categories table; products keep only category_id
--
-- Tenancy (book lesson 19.7): every table carries org_id, every PRIMARY KEY
-- starts with org_id, and every FOREIGN KEY includes org_id. So a row can only
-- point at a row of the SAME company: (org_id, customer_id) must exist together.
--
-- A copy kept on purpose: order_items.unit_price repeats a price, which 3NF would
-- normally forbid. It is the price at the time of sale and must not change when
-- the catalog price (products.unit_price) changes later.
--
-- Resolving conflicting values in the sheet, deterministically:
--   - A customer's name and city both come from that customer's LATEST order
--     (latest order_date; on a tie, the highest order_id). Mehran Retail moved
--     from Karachi to Hyderabad, so its city is Hyderabad.
--   - A product's current catalog price is the price on its LATEST sale (same
--     tie-break). Green Tea 100g went from 450.00 to 495.00, so it is 495.00.
--   The original conflicting values are untouched in staging.flat_sales, and every
--   old sale keeps its own price in order_items.unit_price.
--
-- Rose Water 250ml is in the catalog but was never sold, so the sheet could not
-- hold it (the insertion anomaly). Here it is simply a product row.

CREATE TABLE public.categories (
  org_id       text   NOT NULL CHECK (org_id <> ''),
  category_id  bigint GENERATED ALWAYS AS IDENTITY,
  name         text   NOT NULL CHECK (name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.customers (
  org_id       text   NOT NULL CHECK (org_id <> ''),
  customer_id  bigint GENERATED ALWAYS AS IDENTITY,
  name         text   NOT NULL CHECK (name <> ''),
  email        text   NOT NULL CHECK (email LIKE '%_@_%'),
  city         text   NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.products (
  org_id       text          NOT NULL CHECK (org_id <> ''),
  product_id   bigint        GENERATED ALWAYS AS IDENTITY,
  category_id  bigint        NOT NULL,
  name         text          NOT NULL CHECK (name <> ''),
  unit_price   numeric(12,2) NOT NULL CHECK (unit_price >= 0),   -- current catalog price
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id       text   NOT NULL CHECK (org_id <> ''),
  order_id     text   NOT NULL CHECK (order_id <> ''),
  customer_id  bigint NOT NULL,
  order_date   date   NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id       text          NOT NULL,
  order_id     text          NOT NULL,
  product_id   bigint        NOT NULL,
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(12,2) NOT NULL CHECK (unit_price >= 0),   -- price at the time of sale (copy on purpose)
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Indexes for the foreign keys that are not already the leading columns of a
-- primary key (order_items (org_id, order_id) is covered by its primary key).
CREATE INDEX products_category_idx    ON public.products (org_id, category_id);
CREATE INDEX orders_customer_idx      ON public.orders (org_id, customer_id);
CREATE INDEX orders_date_idx          ON public.orders (org_id, order_date);
CREATE INDEX order_items_product_idx  ON public.order_items (org_id, product_id);

-- ---------- Data, moved from the 2NF staging tables ----------

-- Categories: every distinct category name. ORDER BY keeps the ids stable.
INSERT INTO public.categories (org_id, name)
SELECT DISTINCT org_id, category_name
FROM staging.products_2nf
ORDER BY org_id, category_name;

-- Customers: one row per email, name and city from the latest order.
INSERT INTO public.customers (org_id, name, email, city)
SELECT org_id, customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_email)
         org_id, customer_name, customer_email, customer_city
  FROM staging.orders_2nf
  ORDER BY org_id, customer_email, order_date DESC, order_id DESC
) AS latest
ORDER BY org_id, customer_email;

-- Products: category by id, current price from the latest sale.
INSERT INTO public.products (org_id, category_id, name, unit_price)
SELECT p.org_id, c.category_id, p.product_name, latest.unit_price
FROM staging.products_2nf AS p
JOIN public.categories AS c
  ON c.org_id = p.org_id AND c.name = p.category_name
JOIN (
  SELECT DISTINCT ON (i.org_id, i.product_name)
         i.org_id, i.product_name, i.unit_price
  FROM staging.order_items_2nf AS i
  JOIN staging.orders_2nf AS o
    ON o.org_id = i.org_id AND o.order_id = i.order_id
  ORDER BY i.org_id, i.product_name, o.order_date DESC, o.order_id DESC
) AS latest
  ON latest.org_id = p.org_id AND latest.product_name = p.product_name
ORDER BY p.org_id, p.product_name;

-- The catalog product that was never sold.
INSERT INTO public.products (org_id, category_id, name, unit_price)
SELECT 'demo', c.category_id, 'Rose Water 250ml', 380.00
FROM public.categories AS c
WHERE c.org_id = 'demo' AND c.name = 'Personal Care';

-- Guard: the INSERT ... SELECT above inserts nothing (and raises no error) if the
-- category is missing, so check that Rose Water really is in the catalog.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.products WHERE org_id = 'demo' AND name = 'Rose Water 250ml') THEN
    RAISE EXCEPTION '3NF: Rose Water 250ml was not inserted (category Personal Care missing)';
  END IF;
END $$;

-- Orders: the customer by id (looked up by email within the same company).
INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT o.org_id, o.order_id, cu.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN public.customers AS cu
  ON cu.org_id = o.org_id AND cu.email = o.customer_email
ORDER BY o.org_id, o.order_id;

-- Order items: the product by id, keeping the price charged on that sale.
INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT i.org_id, i.order_id, p.product_id, i.quantity, i.unit_price
FROM staging.order_items_2nf AS i
JOIN public.products AS p
  ON p.org_id = i.org_id AND p.name = i.product_name
ORDER BY i.org_id, i.order_id, p.product_id;
