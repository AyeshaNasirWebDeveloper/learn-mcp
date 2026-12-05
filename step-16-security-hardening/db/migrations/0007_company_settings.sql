-- 0007: per-company settings (Step 07), on EVERY tenant database.
--
-- One row per company: currency, the month its fiscal year starts, and the
-- sales threshold it watches. Business data, so it lives in Neon (not D1)
-- under the same forced row-level security as every other company table.
-- The Worker caches it in Workers KV under org:<orgId>:settings and clears
-- that entry on every update (src/company-settings.ts).
--
-- The connector stockroom_app gets SELECT, INSERT and UPDATE here (an upsert
-- needs all three) and nothing else: no DELETE, no TRUNCATE.
-- A company with no row uses the defaults in the code.
--
-- Runs as the owner, in the runner's transaction (the whole file and its
-- schema_migrations row commit together, or nothing does). Requires 0005/0006.
-- Applied to every tenant database by `npm run db:migrate:all`.

-- 1. Preconditions: 0006 ran here, and the connector exists without BYPASSRLS.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0006') THEN
    RAISE EXCEPTION '0007: run 0006 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND NOT rolbypassrls) THEN
    RAISE EXCEPTION '0007: stockroom_app is missing or has BYPASSRLS';
  END IF;
END $$;

-- 2. The table.
CREATE TABLE public.company_settings (
  org_id                  text PRIMARY KEY CHECK (org_id <> ''),
  currency                text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(14,2) NOT NULL CHECK (sales_threshold >= 0 AND sales_threshold <= 1000000000),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user id of the admin who last changed it (from the token).
  updated_by              text NOT NULL CHECK (updated_by <> '')
);

-- 3. Exactly what the code uses.
REVOKE ALL ON public.company_settings FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;

-- 4. Forced row-level security with the same policy as every company table (0006).
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- 5. TRUNCATE ignores row-level security: same two layers as 0005.
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_app;
DO $$ BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.company_settings FROM %I', current_user);
END $$;
CREATE TRIGGER refuse_truncate BEFORE TRUNCATE ON public.company_settings
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_truncate();

-- 6. Guard: every company table (now eleven) has RLS enabled and forced and
--    exactly the one reviewed policy; the connector's rights on the new table
--    are exactly SELECT, INSERT, UPDATE.
DO $$
DECLARE
  me         constant oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  want_expr  constant text :=
    '(org_id = NULLIF(current_setting(''app.tenant_id''::text, true), ''''::text))';
  want_roles constant oid[] := ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'stockroom_app')];
  obj        record;
  pol        record;
  priv       text;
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
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = obj.oid) <> 1 THEN
      problems := problems || format('%s: expected exactly 1 policy', obj.name);
      CONTINUE;
    END IF;
    SELECT polname, polcmd, polpermissive, polroles AS roles,
           pg_get_expr(polqual, polrelid) AS using_expr,
           pg_get_expr(polwithcheck, polrelid) AS check_expr
      INTO pol FROM pg_policy WHERE polrelid = obj.oid;
    IF pol.polname <> 'tenant_isolation' OR pol.polcmd <> '*' OR NOT pol.polpermissive
       OR pol.roles IS DISTINCT FROM want_roles
       OR pol.using_expr IS DISTINCT FROM want_expr
       OR pol.check_expr IS DISTINCT FROM want_expr THEN
      problems := problems || format('%s: policy differs from the reviewed tenant_isolation', obj.name);
    END IF;
  END LOOP;
  IF n_tables <> 11 THEN
    problems := problems || format('%s company tables checked, expected 11', n_tables);
  END IF;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                              'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
    IF has_table_privilege('stockroom_app', 'public.company_settings', priv)
       <> (priv IN ('SELECT', 'INSERT', 'UPDATE')) THEN
      problems := problems || format('stockroom_app %s privilege is wrong on company_settings', priv);
    END IF;
  END LOOP;
  IF has_table_privilege(me, 'public.company_settings', 'TRUNCATE') THEN
    problems := problems || 'owner can still TRUNCATE company_settings'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0007 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
