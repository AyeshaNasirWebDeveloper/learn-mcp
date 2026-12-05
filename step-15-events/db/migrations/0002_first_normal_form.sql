-- Migration 0002: FIRST NORMAL FORM (1NF).
--
-- Rule: every cell holds ONE value, and there are no repeating groups.
-- What breaks it in staging.flat_sales: five rows put a whole order in one row,
-- with lists in product_name, category_name, unit_price and quantity
-- ('Tea Rusk 200g; Fresh Milk 1L', '2; 1', ...). Because of those lists the
-- columns also had to be text, so prices and quantities could not be numbers.
--
-- Fix: staging.sales_lines_1nf has one row per product per order. The lists are
-- split with string_to_array and "zipped" by position with a multi-argument
-- unnest(...) WITH ORDINALITY: the 1st product goes with the 1st category, the
-- 1st price and the 1st quantity, and so on. Prices and quantities become real
-- numeric and integer columns with CHECK constraints.
--
-- staging.flat_sales is only READ here; its original values are never changed.
-- source_row_id + line_no trace every 1NF row back to the sheet row it came from.

CREATE TABLE staging.sales_lines_1nf (
  source_row_id   integer       NOT NULL REFERENCES staging.flat_sales (row_id),
  line_no         integer       NOT NULL,   -- position inside the original cell (1 for normal rows)
  org_id          text          NOT NULL,
  order_id        text          NOT NULL,
  order_date      date          NOT NULL,
  customer_name   text          NOT NULL,
  customer_email  text          NOT NULL,
  customer_city   text          NOT NULL,
  category_name   text          NOT NULL,
  product_name    text          NOT NULL,
  unit_price      numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity        integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (source_row_id, line_no)
);

-- Guard: every list in a row must have the same number of items, or zipping by
-- position would pair the wrong values. Stop the migration if any row is uneven.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM staging.flat_sales
    WHERE cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(category_name, ';'))
       OR cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(unit_price, ';'))
       OR cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(quantity, ';'))
  ) THEN
    RAISE EXCEPTION '1NF: a flat_sales row has lists of different lengths';
  END IF;
END $$;

INSERT INTO staging.sales_lines_1nf
  (source_row_id, line_no, org_id, order_id, order_date, customer_name, customer_email,
   customer_city, category_name, product_name, unit_price, quantity)
SELECT f.row_id,
       item.line_no::integer,
       f.org_id,
       f.order_id,
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       trim(item.category),
       trim(item.product),
       trim(item.price)::numeric(12,2),
       trim(item.qty)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
       string_to_array(f.product_name, ';'),
       string_to_array(f.category_name, ';'),
       string_to_array(f.unit_price, ';'),
       string_to_array(f.quantity, ';')
     ) WITH ORDINALITY AS item(product, category, price, qty, line_no);

-- Guard: every sheet row must produce at least one line. A NULL list would make
-- string_to_array return NULL, slip past the length check above and unnest to
-- nothing, so the row would silently disappear. Stop if any row is missing.
DO $$
BEGIN
  IF (SELECT count(*) FROM staging.flat_sales)
     <> (SELECT count(DISTINCT source_row_id) FROM staging.sales_lines_1nf) THEN
    RAISE EXCEPTION '1NF: some sheet rows produced no lines (NULL or empty list)';
  END IF;
END $$;

-- Guard: splitting must not change any money. Each sheet row's line_total must
-- equal the sum of its 1NF lines (price x quantity).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM staging.flat_sales AS f
    JOIN (
      SELECT source_row_id, sum(unit_price * quantity) AS total
      FROM staging.sales_lines_1nf
      GROUP BY source_row_id
    ) AS l ON l.source_row_id = f.row_id
    WHERE l.total <> f.line_total
  ) THEN
    RAISE EXCEPTION '1NF: split lines do not add up to the sheet''s line_total';
  END IF;
END $$;
