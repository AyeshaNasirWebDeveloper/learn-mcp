-- 0006: forced row-level security on every table that holds company rows.
--
-- The ten company tables (all with org_id text, confirmed on step-06-dev):
--   public.categories, customers, products, orders, order_items
--   staging.flat_sales, sales_lines_1nf, orders_2nf, order_items_2nf, products_2nf
--
-- The company is set per transaction by forTenant() (src/db.ts, next phase):
--   set_config('app.tenant_id', $1, true)       -- true = local to the transaction
-- The value comes only from the verified token, never from tool input.
-- NULLIF(..., ''): once a pooled connection has had the setting, it reads back as
-- '' (not NULL) after that transaction ends. Both mean "no company", and
-- org_id = NULL is never true, so a query with no company sees no rows and
-- cannot write any (it fails closed).
--
-- The policy is TO stockroom_app ONLY (the Worker's role). No policy for any
-- other role is created or changed. neondb_owner has BYPASSRLS, so it is not
-- restricted (migrations, seeds and demos keep working); its isolation guarantee
-- comes from never being used by the Worker. FORCE ROW LEVEL SECURITY still makes
-- the policy apply to a table owner that does not bypass RLS.
--
-- Runs as the owner, in the runner's transaction (the whole file and its
-- schema_migrations row commit together, or nothing does). Requires 0005.
-- Re-runnable by hand: ENABLE and FORCE are idempotent; each policy is dropped
-- and recreated inside the same transaction, so there is no moment without it.
--
-- Rollback (manual, owner role, only if needed), per company table:
--   DROP POLICY tenant_isolation ON <table>;
--   ALTER TABLE <table> NO FORCE ROW LEVEL SECURITY;
--   ALTER TABLE <table> DISABLE ROW LEVEL SECURITY;
--   then DELETE FROM public.schema_migrations WHERE version = '0006';

-- 1. Same discovery and comparison as 0005 (the database may have changed since).
DO $$
DECLARE
  me       constant oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  expected constant text[] := ARRAY[
    'public.categories', 'public.customers', 'public.order_items', 'public.orders',
    'public.products', 'staging.flat_sales', 'staging.order_items_2nf',
    'staging.orders_2nf', 'staging.products_2nf', 'staging.sales_lines_1nf'];
  found    text[];
BEGIN
  found := ARRAY(
    SELECT format('%I.%I', n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND c.relowner = me
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                  AND a.attname = 'org_id' AND NOT a.attisdropped));
  IF NOT (found @> expected AND found <@ expected) THEN
    RAISE EXCEPTION '0006: company tables % differ from the reviewed list %', found, expected;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND NOT rolbypassrls) THEN
    RAISE EXCEPTION '0006: run 0005 first (stockroom_app is missing or has BYPASSRLS)';
  END IF;
  -- The policy compares org_id with a text setting; every org_id must be text.
  IF EXISTS (
    SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    WHERE c.relowner = me AND c.relkind IN ('r', 'p') AND a.attname = 'org_id'
      AND NOT a.attisdropped AND a.atttypid <> 'text'::regtype) THEN
    RAISE EXCEPTION '0006: an org_id column is not of type text';
  END IF;
END $$;

-- 2. Enable, force, and one policy per discovered table.
DO $$
DECLARE
  me constant oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  t  text;
BEGIN
  FOR t IN
    SELECT format('%I.%I', n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND c.relowner = me
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                  AND a.attname = 'org_id' AND NOT a.attisdropped)
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO stockroom_app '
      'USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) '
      'WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      t);
  END LOOP;
END $$;

-- 3. Guard: verify the policies themselves, not just that one exists.
DO $$
DECLARE
  me         constant oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  -- How PostgreSQL 18.7 prints the expression back (pg_get_expr). Confirmed on
  -- step-06-dev (br-sparkling-credit-be934jer) on 2026-12-01 with a throwaway
  -- table and policy that were rolled back; the output was exactly this text.
  want_expr  constant text :=
    '(org_id = NULLIF(current_setting(''app.tenant_id''::text, true), ''''::text))';
  want_roles constant oid[] := ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'stockroom_app')];
  obj        record;
  pol        record;
  n_pol      int;
  n_tables   int := 0;
  problems   text[] := '{}';
BEGIN
  FOR obj IN
    SELECT c.oid, format('%I.%I', n.nspname, c.relname) AS name,
           c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND c.relowner = me
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                  AND a.attname = 'org_id' AND NOT a.attisdropped)
  LOOP
    n_tables := n_tables + 1;
    IF NOT obj.relrowsecurity OR NOT obj.relforcerowsecurity THEN
      problems := problems || format('%s: RLS not enabled and forced', obj.name);
    END IF;

    -- Exactly one policy: an extra PERMISSIVE policy would widen access (they are ORed).
    SELECT count(*) INTO n_pol FROM pg_policy WHERE polrelid = obj.oid;
    IF n_pol <> 1 THEN
      problems := problems || format('%s: %s policies, expected exactly 1', obj.name, n_pol);
      CONTINUE;
    END IF;

    SELECT polname, polcmd, polpermissive, polroles AS roles,
           pg_get_expr(polqual, polrelid)      AS using_expr,
           pg_get_expr(polwithcheck, polrelid) AS check_expr
      INTO pol FROM pg_policy WHERE polrelid = obj.oid;

    IF pol.polname <> 'tenant_isolation' THEN
      problems := problems || format('%s: policy is named %s', obj.name, pol.polname);
    END IF;
    IF pol.polcmd <> '*' THEN
      problems := problems || format('%s: policy command is %s, expected ALL', obj.name, pol.polcmd);
    END IF;
    IF NOT pol.polpermissive THEN
      problems := problems || format('%s: policy is not PERMISSIVE', obj.name);
    END IF;
    IF pol.roles IS DISTINCT FROM want_roles THEN   -- also catches PUBLIC (oid 0)
      problems := problems || format('%s: policy roles are %s', obj.name, pol.roles::text);
    END IF;
    IF pol.using_expr IS DISTINCT FROM want_expr THEN
      problems := problems || format('%s: USING is %s', obj.name, coalesce(pol.using_expr, 'missing'));
    END IF;
    IF pol.check_expr IS DISTINCT FROM want_expr THEN
      problems := problems || format('%s: WITH CHECK is %s', obj.name, coalesce(pol.check_expr, 'missing'));
    END IF;
  END LOOP;

  IF n_tables <> 10 THEN
    problems := problems || format('%s company tables checked, expected 10', n_tables);
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0006 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
