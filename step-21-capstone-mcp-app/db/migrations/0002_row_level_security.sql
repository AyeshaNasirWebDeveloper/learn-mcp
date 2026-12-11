-- 0002: least-privilege connector role and forced row-level security (step 21).
--
-- WHY: the table owner (the Neon owner role) has BYPASSRLS, so row-level
-- security protects us only when the Worker connects as a DIFFERENT role. This
-- file creates that role, stockroom_inventory_app, and gives it exactly what the
-- tools use. It has NO BYPASSRLS, no CREATE, no membership of other roles.
--
-- The company is set per transaction by forTenant() (src/db.ts):
--   set_config('app.tenant_id', $1, true)   -- true = this transaction only
-- The value comes only from the verified token, never from tool input.
-- NULLIF(..., ''): a pooled connection that once had a company reads back ''
-- after its transaction ends. Both mean "no company", and org_id = NULL is never
-- true, so a statement with no company sees no rows and writes none (fail closed).
--
-- Re-runnable: the role is created only if missing, policies are dropped and
-- recreated inside this transaction, and grants are idempotent.
-- The password is NOT in this file: set it per Neon branch from a git-ignored
-- secret (see NOTES.md, "Environment and migration").

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_inventory_app') THEN
    CREATE ROLE stockroom_inventory_app
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_inventory_app' AND rolbypassrls) THEN
    RAISE EXCEPTION '0002: stockroom_inventory_app must not have BYPASSRLS';
  END IF;
END $$;

-- Only the tables that hold company rows.
DO $$
DECLARE
  t text;
  company_tables text[] := ARRAY[
    'public.suppliers', 'public.products', 'public.stock_movements',
    'public.purchase_orders', 'public.purchase_order_items', 'public.company_playbook'];
BEGIN
  FOREACH t IN ARRAY company_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         AS PERMISSIVE FOR ALL TO stockroom_inventory_app
         USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))
         WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))', t);
  END LOOP;
END $$;

-- Grants: the connector may read and write only what the tools need.
GRANT USAGE ON SCHEMA public TO stockroom_inventory_app;
GRANT SELECT ON public.suppliers, public.products, public.stock_movements,
                public.purchase_orders, public.purchase_order_items, public.company_playbook
  TO stockroom_inventory_app;
GRANT INSERT ON public.suppliers, public.products, public.stock_movements,
                public.purchase_orders, public.purchase_order_items
  TO stockroom_inventory_app;
-- Purchase orders change status; lines record what was received; the playbook is saved.
GRANT UPDATE (status, notes, updated_by, updated_at) ON public.purchase_orders TO stockroom_inventory_app;
GRANT UPDATE (received_quantity) ON public.purchase_order_items TO stockroom_inventory_app;
GRANT INSERT, UPDATE ON public.company_playbook TO stockroom_inventory_app;
-- Identity columns need their sequences for INSERT. No DELETE is granted anywhere.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_inventory_app;
