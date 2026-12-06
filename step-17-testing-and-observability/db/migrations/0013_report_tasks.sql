-- 0013: sales reports as MCP tasks (Step 14), on EVERY tenant database.
--
-- Step 14 exposes the Step 13 report Workflow through the MCP Tasks
-- extension. A report can now cover a RANGE of whole months (not only one
-- calendar year), a range longer than 12 months waits for the requester's
-- confirmation, and a report can be cancelled. The lifecycle becomes:
--
--   running -> awaiting_confirmation -> running        (requester confirmed)
--                                    -> cancelled      (declined, removed, timed out)
--   running -> awaiting_approval -> published / refused / expired   (Step 13)
--   running | awaiting_confirmation | awaiting_approval -> cancelled (cancel)
--   running | awaiting_confirmation | awaiting_approval -> failed
--
-- Changes to public.reports (additive; no row is deleted):
--   1. period_start / period_end (first day of a month, end EXCLUSIVE),
--      backfilled from `year` for every existing (Step 13) report, then NOT NULL.
--   2. `year` becomes NULLABLE: it is set only when the period is exactly one
--      calendar year, so the Step 13 one-open-report-per-year index still
--      applies to year reports; a CHECK keeps year and period consistent.
--   3. Two new statuses: awaiting_confirmation and cancelled. Cancelled needs a
--      reason, like refused, failed and expired.
--   4. Confirmation columns: confirm_orders (how many orders the range holds,
--      shown in the confirmation form), confirm_requested_at, confirm_answered_at
--      (set once by tasks/update, so a repeated answer is ignored).
--   5. cancelled_by / cancelled_at.
--   6. One open report per company and PERIOD (partial unique index), which
--      also covers awaiting_confirmation.
--
-- Row-level security, grants and the policy are unchanged (the table keeps
-- its one reviewed tenant_isolation policy; stockroom_app keeps SELECT,
-- INSERT, UPDATE only). The guard at the end checks all of that again.
--
-- Runs as the owner in the runner's transaction. Requires 0012. Applied to
-- every tenant database by `npm run db:migrate:all`.
-- Rollback (manual, only while no report uses a range or the new statuses):
--   DROP INDEX public.reports_one_open_per_period;
--   ALTER TABLE public.reports DROP CONSTRAINT reports_status_valid,
--     DROP CONSTRAINT reports_reason_required, DROP CONSTRAINT reports_period_valid,
--     DROP CONSTRAINT reports_year_matches_period,
--     DROP COLUMN period_start, DROP COLUMN period_end, DROP COLUMN confirm_orders,
--     DROP COLUMN confirm_requested_at, DROP COLUMN confirm_answered_at,
--     DROP COLUMN cancelled_by, DROP COLUMN cancelled_at;
--   then restore the 0012 status and reason CHECKs and SET NOT NULL on year;
--   DELETE FROM public.schema_migrations WHERE version = '0013';

-- 1. Preconditions.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0012') THEN
    RAISE EXCEPTION '0013: run 0012 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND NOT rolbypassrls) THEN
    RAISE EXCEPTION '0013: stockroom_app is missing or has BYPASSRLS';
  END IF;
END $$;

-- 2. The period, backfilled from the year of every existing report.
ALTER TABLE public.reports
  ADD COLUMN period_start date,
  ADD COLUMN period_end   date;
UPDATE public.reports
   SET period_start = make_date(year, 1, 1),
       period_end   = make_date(year + 1, 1, 1)
 WHERE period_start IS NULL;
ALTER TABLE public.reports
  ALTER COLUMN period_start SET NOT NULL,
  ALTER COLUMN period_end   SET NOT NULL,
  ALTER COLUMN year DROP NOT NULL,
  -- Whole months, end exclusive, 1 to 36 months, inside 2000-2100.
  ADD CONSTRAINT reports_period_valid CHECK (
        extract(day FROM period_start) = 1
    AND extract(day FROM period_end) = 1
    AND period_end > period_start
    AND period_end <= (period_start + interval '36 months')
    AND period_start >= DATE '2000-01-01'
    AND period_end <= DATE '2101-01-01'),
  -- `year` is set exactly when the period is that calendar year.
  ADD CONSTRAINT reports_year_matches_period CHECK (
    year IS NULL OR (period_start = make_date(year, 1, 1) AND period_end = make_date(year + 1, 1, 1)));

-- 3. New columns for confirmation and cancellation.
ALTER TABLE public.reports
  ADD COLUMN confirm_orders       int CHECK (confirm_orders >= 0),
  ADD COLUMN confirm_requested_at timestamptz,
  ADD COLUMN confirm_answered_at  timestamptz,
  ADD COLUMN cancelled_by         text CHECK (cancelled_by <> ''),
  ADD COLUMN cancelled_at         timestamptz;

-- 4. Statuses: replace the 0012 status CHECK and the "reason required" CHECK
--    (found by their definitions, so their generated names do not matter).
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.reports'::regclass AND contype = 'c'
      AND (pg_get_constraintdef(oid) LIKE '%''awaiting_approval''%''expired''%'
           AND pg_get_constraintdef(oid) NOT LIKE '%published_at%'
           OR pg_get_constraintdef(oid) LIKE '%refusal_reason IS NOT NULL%')
  LOOP
    EXECUTE format('ALTER TABLE public.reports DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE public.reports
  ADD CONSTRAINT reports_status_valid CHECK (status IN (
    'running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'failed', 'expired', 'cancelled')),
  ADD CONSTRAINT reports_reason_required CHECK (
    status NOT IN ('refused', 'failed', 'expired', 'cancelled') OR refusal_reason IS NOT NULL),
  ADD CONSTRAINT reports_cancel_recorded CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  ADD CONSTRAINT reports_confirmation_recorded CHECK (
    status <> 'awaiting_confirmation' OR (confirm_orders IS NOT NULL AND confirm_requested_at IS NOT NULL));

-- 5. At most one open report per company and period (covers year reports too).
CREATE UNIQUE INDEX reports_one_open_per_period ON public.reports (org_id, period_start, period_end)
  WHERE status IN ('running', 'awaiting_confirmation', 'awaiting_approval');

-- 6. Guard: exactly the two replaced CHECKs are gone and the new ones exist;
--    still seventeen company tables, each with RLS enabled and forced and the
--    one reviewed policy; stockroom_app's rights on reports unchanged.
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
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.reports'::regclass AND contype = 'c'
        AND conname IN ('reports_status_valid', 'reports_reason_required', 'reports_period_valid',
                        'reports_year_matches_period', 'reports_cancel_recorded', 'reports_confirmation_recorded')) <> 6 THEN
    problems := problems || 'the new reports CHECK constraints are not all present'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.reports'::regclass AND contype = 'c'
               AND conname NOT IN ('reports_status_valid', 'reports_reason_required')
               AND (pg_get_constraintdef(oid) LIKE '%refusal_reason IS NOT NULL%'
                    OR (pg_get_constraintdef(oid) LIKE '%''awaiting_approval''%''expired''%'
                        AND pg_get_constraintdef(oid) NOT LIKE '%published_at%'))) THEN
    problems := problems || 'an old 0012 status or reason CHECK is still present'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM public.reports WHERE period_start IS NULL OR period_end IS NULL) THEN
    problems := problems || 'a report has no period'::text;
  END IF;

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

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0013 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
