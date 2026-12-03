-- 0010: per-company playbook (Step 10), on EVERY tenant database.
--
-- One row per company: its sales targets, product terms and sign-off steps, as
-- PLAIN TEXT written by a company admin through the update_company_playbook
-- tool. The Worker builds the company's `company-playbook` skill from this row
-- (src/skills/playbook.ts) and shows these three texts to the model as quoted
-- DATA, never as instructions. A company with no row gets a playbook whose
-- three settings read "not set".
--
-- Business data, so it lives in Neon under the same forced row-level security
-- as every other company table (0006): the company is set per transaction with
-- set_config('app.tenant_id', ..., true) by the tenant helper, and this
-- policy is the same USING and WITH CHECK expression as the others.
--
-- The connector stockroom_app gets SELECT, INSERT and UPDATE (an upsert needs
-- all three) and nothing else: no DELETE, no TRUNCATE.
--
-- Additive only: no existing table is changed. Runs as the owner in the runner's
-- transaction (the file and its schema_migrations row commit together, or not
-- at all). Requires 0009. Applied to every tenant database by
-- `npm run db:migrate:all`.
-- Rollback (manual): DROP TABLE public.company_playbook;
--   DELETE FROM public.schema_migrations WHERE version = '0010';
-- (the guard below expects fourteen company tables, so roll back before 0011.)

-- 1. Preconditions: 0009 ran here, and the connector exists without BYPASSRLS.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0009') THEN
    RAISE EXCEPTION '0010: run 0009 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND NOT rolbypassrls) THEN
    RAISE EXCEPTION '0010: stockroom_app is missing or has BYPASSRLS';
  END IF;
END $$;

-- 2. The table. Each text is limited to 1,000 characters here AND in the tool's
--    Zod schema (src/playbook-schemas.ts), so a bypassed tool still cannot store more.
CREATE TABLE public.company_playbook (
  org_id         text PRIMARY KEY CHECK (org_id <> ''),
  sales_targets  text NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 1000),
  product_terms  text NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 1000),
  signoff_steps  text NOT NULL DEFAULT '' CHECK (char_length(signoff_steps) <= 1000),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user id of the admin who last changed it (from the token).
  updated_by     text NOT NULL CHECK (updated_by <> '')
);

-- 3. Exactly what the code uses.
REVOKE ALL ON public.company_playbook FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.company_playbook TO stockroom_app;

-- 4. Forced row-level security with the same policy as every company table (0006).
ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbook AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- 5. TRUNCATE ignores row-level security: same two layers as 0005, 0007 and 0008.
REVOKE TRUNCATE ON public.company_playbook FROM PUBLIC, stockroom_app;
DO $$ BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.company_playbook FROM %I', current_user);
END $$;
CREATE TRIGGER refuse_truncate BEFORE TRUNCATE ON public.company_playbook
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_truncate();

-- 6. Guard: every company table (now fourteen) has RLS enabled and forced and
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
  IF n_tables <> 14 THEN
    problems := problems || format('%s company tables checked, expected 14', n_tables);
  END IF;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                              'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
    IF has_table_privilege('stockroom_app', 'public.company_playbook', priv)
       <> (priv IN ('SELECT', 'INSERT', 'UPDATE')) THEN
      problems := problems || format('stockroom_app %s privilege is wrong on company_playbook', priv);
    END IF;
  END LOOP;
  IF has_table_privilege(me, 'public.company_playbook', 'TRUNCATE') THEN
    problems := problems || 'owner can still TRUNCATE company_playbook'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0010 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
