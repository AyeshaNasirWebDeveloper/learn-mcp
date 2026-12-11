-- 0001: Stockroom Inventory core business tables (Neon, step 21).
--
-- Normalised to third normal form (3NF):
--   suppliers 1---* products 1---* stock_movements
--   suppliers 1---* purchase_orders 1---* purchase_order_items *---1 products
-- Stock on hand is NOT stored anywhere. It is the SUM of stock_movements for a
-- product, so it can never drift from the movement history.
--
-- Every business row carries org_id (the company). Composite foreign keys
-- (org_id, id) make a row from one company impossible to link to another
-- company's row, even if the application had a bug: the database refuses it.
--
-- Money is stored as integer minor units (cents), never floating point.
-- Runs in the migration runner's transaction (scripts/migrate.mjs), so this
-- file and its schema_migrations row commit together, or nothing does.

-- 1. Suppliers. `terms` is free text written by people: it is DATA, and the
--    tools return it marked as untrusted.
CREATE TABLE IF NOT EXISTS public.suppliers (
  supplier_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  terms       text NOT NULL DEFAULT '' CHECK (length(terms) <= 1000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, supplier_id),
  UNIQUE (org_id, name)
);

-- 2. Products (the catalogue). unit_cost_minor is NULL when the company has no
--    reliable cost yet; the KPI dashboard counts only products that have one.
CREATE TABLE IF NOT EXISTS public.products (
  product_id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id           text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  sku              text NOT NULL CHECK (sku ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$'),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  supplier_id      bigint NOT NULL,
  unit_cost_minor  bigint CHECK (unit_cost_minor IS NULL OR unit_cost_minor >= 0),
  reorder_level    integer NOT NULL DEFAULT 0 CHECK (reorder_level >= 0 AND reorder_level <= 100000),
  reorder_quantity integer NOT NULL DEFAULT 1 CHECK (reorder_quantity BETWEEN 1 AND 100000),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, supplier_id)
);

-- PO numbers come from one sequence, so two concurrent orders never share a number.
CREATE SEQUENCE IF NOT EXISTS public.purchase_order_number_seq AS bigint START 1000;

-- 3. Purchase orders (the header). Status moves only along the rules in
--    src/inventory/rules.ts: draft -> submitted -> received, or -> cancelled.
CREATE TABLE IF NOT EXISTS public.purchase_orders (
  po_id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  po_number   text NOT NULL CHECK (po_number ~ '^PO-[0-9]{1,12}$'),
  supplier_id bigint NOT NULL,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'received', 'cancelled')),
  notes       text NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
  created_by  text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 64),
  updated_by  text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, po_id),
  UNIQUE (org_id, po_number),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, supplier_id)
);

-- 4. Stock movements: the ledger. Positive for receipts and returns, negative
--    for sales, either sign for a manager's count adjustment. Never updated
--    or deleted (the grants in 0002 allow INSERT and SELECT only).
CREATE TABLE IF NOT EXISTS public.stock_movements (
  movement_id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id          text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  product_id      bigint NOT NULL,
  quantity_change integer NOT NULL CHECK (quantity_change <> 0 AND quantity_change BETWEEN -100000 AND 100000),
  reason          text NOT NULL CHECK (reason IN ('receipt', 'return', 'sale', 'count_adjustment')),
  po_id           bigint,
  note            text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  created_by      text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 64),
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- A receipt that comes from a purchase order names that order; nothing else does.
  CHECK (po_id IS NULL OR reason = 'receipt'),
  -- The sign must match the reason.
  CHECK (
    (reason IN ('receipt', 'return') AND quantity_change > 0)
    OR (reason = 'sale' AND quantity_change < 0)
    OR reason = 'count_adjustment'
  ),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES public.purchase_orders (org_id, po_id)
);

-- 5. Purchase-order lines. One row per product per order. received_quantity
--    can never exceed what was ordered.
CREATE TABLE IF NOT EXISTS public.purchase_order_items (
  item_id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id            text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  po_id             bigint NOT NULL,
  product_id        bigint NOT NULL,
  quantity          integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  unit_cost_minor   bigint CHECK (unit_cost_minor IS NULL OR unit_cost_minor >= 0),
  received_quantity integer NOT NULL DEFAULT 0,
  UNIQUE (po_id, product_id),
  CHECK (received_quantity BETWEEN 0 AND quantity),
  FOREIGN KEY (org_id, po_id) REFERENCES public.purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- A purchase-order line must buy from the order's own supplier. Foreign keys
-- cannot express this (it spans two tables), so a trigger checks it on every
-- insert and every change of product or order.
CREATE OR REPLACE FUNCTION public.check_po_item_supplier() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM public.purchase_orders po
      JOIN public.products p ON p.org_id = po.org_id AND p.supplier_id = po.supplier_id
     WHERE po.org_id = NEW.org_id AND po.po_id = NEW.po_id AND p.product_id = NEW.product_id
  ) THEN
    RAISE EXCEPTION 'purchase order line does not match the order supplier' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS purchase_order_items_supplier_check ON public.purchase_order_items;
CREATE TRIGGER purchase_order_items_supplier_check
  BEFORE INSERT OR UPDATE OF po_id, product_id ON public.purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION public.check_po_item_supplier();

-- Indexes for the queries the tools run (every one starts with org_id).
CREATE INDEX IF NOT EXISTS products_org_supplier_idx ON public.products (org_id, supplier_id);
CREATE INDEX IF NOT EXISTS stock_movements_org_product_idx ON public.stock_movements (org_id, product_id);
CREATE INDEX IF NOT EXISTS purchase_orders_org_status_idx ON public.purchase_orders (org_id, status, po_id);
CREATE INDEX IF NOT EXISTS purchase_order_items_org_po_idx ON public.purchase_order_items (org_id, po_id);

-- 6. The company's reorder playbook (Extra 2: Skills over MCP). One row per
--    company. Each value is a bounded setting, so the rules the server applies
--    are structured numbers, and the free-text notes are DATA, not instructions.
--    low_stock_percent: a product is "low" when on hand <= reorder_level * this / 100.
--    staff_submit_limit_minor: staff may submit an order whose total is at or
--    below this amount (in minor units); above it, a manager must submit it.
--    0 means staff can never submit.
CREATE TABLE IF NOT EXISTS public.company_playbook (
  org_id                   text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 64),
  low_stock_percent        integer NOT NULL DEFAULT 100 CHECK (low_stock_percent BETWEEN 50 AND 300),
  staff_submit_limit_minor bigint NOT NULL DEFAULT 0 CHECK (staff_submit_limit_minor >= 0),
  reorder_notes            text NOT NULL DEFAULT '' CHECK (length(reorder_notes) <= 1000),
  updated_by               text NOT NULL DEFAULT '' CHECK (length(updated_by) <= 64),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
