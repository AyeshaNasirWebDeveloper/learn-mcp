-- 0012: year-end sales reports built by a Cloudflare Workflow (Step 13), on
-- EVERY tenant database.
--
-- One row per report run (one Workflow instance). The start_sales_report tool
-- inserts it with status 'running' BEFORE it creates the Workflow instance, and
-- the Workflow's steps move it on:
--
--   running -> awaiting_approval -> published
--                                -> refused   (approver or requester lost the right)
--                                -> expired   (no approval within the timeout)
--   running -> failed                         (a step ran out of retries)
--
-- Idempotency (Workflow steps can run more than once):
--   - workflow_instance_id is UNIQUE; the Workflow's first step upserts by it.
--   - Every status change is a guarded UPDATE (... WHERE status = '<from>'),
--     so a repeated step changes nothing the second time, and a published
--     report can never be published again or moved back.
--   - The partial unique index reports_one_open_per_year allows at most ONE
--     open (running or awaiting_approval) report per company and year, so two
--     start_sales_report calls can never build the same report at once.
--
-- Business data, so it lives in Neon under the same forced row-level security
-- as every other company table (0006): USING and WITH CHECK on app.tenant_id,
-- set per transaction by the tenant helper.
--
-- stockroom_app gets exactly what the code uses: SELECT, INSERT, UPDATE.
-- No DELETE, no TRUNCATE.
--
-- Additive only: no existing table is changed. Runs as the owner in the
-- runner's transaction. Requires 0011. Applied to every tenant database by
-- `npm run db:migrate:all`.
-- Rollback (manual): DROP TABLE public.reports;
--   DELETE FROM public.schema_migrations WHERE version = '0012';

-- 1. Preconditions.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0011') THEN
    RAISE EXCEPTION '0012: run 0011 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND NOT rolbypassrls) THEN
    RAISE EXCEPTION '0012: stockroom_app is missing or has BYPASSRLS';
  END IF;
END $$;

-- 2. The table.
CREATE TABLE public.reports (
  org_id               text NOT NULL CHECK (org_id <> ''),
  report_id            uuid NOT NULL,
  -- The Workflow instance id (the run id the tools return): rpt-<uuid>.
  workflow_instance_id text NOT NULL CHECK (workflow_instance_id ~ '^rpt-[0-9a-f-]{36}$'),
  -- The Better Auth user id (from the verified token) of the person who started it.
  requested_by         text NOT NULL CHECK (requested_by <> ''),
  year                 int  NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status               text NOT NULL DEFAULT 'running'
                       CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed', 'expired')),
  -- What the Workflow is doing now, for get_report_status (a short fixed word).
  stage                text NOT NULL DEFAULT 'queued' CHECK (char_length(stage) <= 40),
  pages_read           int  NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  orders_counted       int  NOT NULL DEFAULT 0 CHECK (orders_counted >= 0),
  -- The finished summaries (NULL until the Workflow saves them).
  monthly_summary      jsonb,
  product_summary      jsonb,
  customer_summary     jsonb,
  totals               jsonb,
  approved_by          text CHECK (approved_by <> ''),
  approved_at          timestamptz,
  published_at         timestamptz,
  -- Why a report was refused, expired or failed (fixed sentences written by the server).
  refusal_reason       text CHECK (char_length(refusal_reason) <= 300),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  UNIQUE (workflow_instance_id),
  CHECK ((status = 'published') = (published_at IS NOT NULL)),
  CHECK (status <> 'published' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND monthly_summary IS NOT NULL)),
  CHECK (status NOT IN ('refused', 'failed', 'expired') OR refusal_reason IS NOT NULL)
);
-- At most one open report per company and year.
CREATE UNIQUE INDEX reports_one_open_per_year ON public.reports (org_id, year)
  WHERE status IN ('running', 'awaiting_approval');
-- get_report_status and approve_report look a run up by its id within the company.
CREATE INDEX reports_org_instance_idx ON public.reports (org_id, workflow_instance_id);
-- Listing a company's reports, newest first.
CREATE INDEX reports_org_created_idx ON public.reports (org_id, created_at DESC);

-- 3. Exactly what the code uses.
REVOKE ALL ON public.reports FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.reports TO stockroom_app;

-- 4. Forced row-level security, the same policy as every company table (0006).
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.reports AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- 5. TRUNCATE ignores row-level security: same two layers as 0005 to 0011.
REVOKE TRUNCATE ON public.reports FROM PUBLIC, stockroom_app;
DO $$ BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.reports FROM %I', current_user);
END $$;
CREATE TRIGGER refuse_truncate BEFORE TRUNCATE ON public.reports
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_truncate();

-- 6. Guard: every company table (now seventeen) has RLS enabled and forced and
--    exactly the one reviewed policy; the connector's rights on reports are
--    exactly the ones listed above.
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
  IF n_tables <> 17 THEN
    problems := problems || format('%s company tables checked, expected 17', n_tables);
  END IF;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                              'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
    IF has_table_privilege('stockroom_app', 'public.reports', priv)
       <> (priv IN ('SELECT', 'INSERT', 'UPDATE')) THEN
      problems := problems || format('stockroom_app %s privilege is wrong on reports', priv);
    END IF;
  END LOOP;
  IF has_table_privilege(me, 'public.reports', 'TRUNCATE') THEN
    problems := problems || 'owner can still TRUNCATE reports'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0012 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
