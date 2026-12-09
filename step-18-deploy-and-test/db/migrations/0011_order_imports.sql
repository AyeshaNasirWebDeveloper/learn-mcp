-- 0011: background order imports (Step 12), on EVERY tenant database.
--
-- Two company tables:
--   public.imports      one row per bulk_import_orders call: who started it,
--                       how many rows and batches, its status and counters.
--   public.import_rows  one row per CSV row that has been PROCESSED, with its
--                       outcome (inserted, failed or refused) and a reason.
--
-- Idempotency (Queues deliver at least once): the primary key
-- (org_id, import_id, row_number) means a row can be recorded only once. The
-- consumer locks the import row (SELECT ... FOR UPDATE), skips row numbers
-- that are already recorded, and writes the order, its line and the
-- import_rows entry in the SAME transaction. A redelivered message therefore
-- finds its rows recorded and writes nothing. Counters are RECOMPUTED from
-- import_rows (never incremented), so a repeated batch cannot inflate them.
-- Imported orders get a deterministic id IMP-<import>-<row>, a second guard
-- against duplicates through the orders primary key.
--
-- Business data, so both tables live in Neon under the same forced row-level
-- security as every other company table (0006): USING and WITH CHECK on
-- app.tenant_id, set per transaction by the tenant helper.
--
-- stockroom_app gets exactly what the code uses: imports SELECT, INSERT,
-- UPDATE (status and counters); import_rows SELECT, INSERT. No DELETE, no
-- TRUNCATE.
--
-- Additive only: no existing table is changed. Runs as the owner in the
-- runner's transaction. Requires 0010. Applied to every tenant database by
-- `npm run db:migrate:all`.
-- Rollback (manual): DROP TABLE public.import_rows; DROP TABLE public.imports;
--   DELETE FROM public.schema_migrations WHERE version = '0011';

-- 1. Preconditions.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0010') THEN
    RAISE EXCEPTION '0011: run 0010 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND NOT rolbypassrls) THEN
    RAISE EXCEPTION '0011: stockroom_app is missing or has BYPASSRLS';
  END IF;
END $$;

-- 2. The tables.
CREATE TABLE public.imports (
  org_id            text NOT NULL CHECK (org_id <> ''),
  import_id         uuid NOT NULL,
  -- The Better Auth user id from the verified token of the person who started it.
  created_by        text NOT NULL CHECK (created_by <> ''),
  status            text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused', 'failed')),
  total_rows        int  NOT NULL CHECK (total_rows BETWEEN 1 AND 2000),
  batch_count       int  NOT NULL CHECK (batch_count BETWEEN 1 AND 40),
  -- Counters, always recomputed from import_rows inside the locked transaction.
  succeeded_rows    int  NOT NULL DEFAULT 0 CHECK (succeeded_rows >= 0),
  failed_rows       int  NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  refused_rows      int  NOT NULL DEFAULT 0 CHECK (refused_rows >= 0),
  -- Why the whole import stopped (membership or role revoked); NULL otherwise.
  stop_reason       text CHECK (char_length(stop_reason) <= 300),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK (succeeded_rows + failed_rows + refused_rows <= total_rows)
);
-- get_import_status looks up the caller's own imports, newest first.
CREATE INDEX imports_creator_idx ON public.imports (org_id, created_by, created_at DESC);

CREATE TABLE public.import_rows (
  org_id      text NOT NULL,
  import_id   uuid NOT NULL,
  -- 1 = the first data row after the header.
  row_number  int  NOT NULL CHECK (row_number BETWEEN 1 AND 2000),
  outcome     text NOT NULL CHECK (outcome IN ('inserted', 'failed', 'refused')),
  -- The order created for this row (outcome 'inserted' only).
  order_id    text CHECK (order_id <> ''),
  reason      text CHECK (char_length(reason) <= 300),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  CHECK ((outcome = 'inserted') = (order_id IS NOT NULL)),
  CHECK (outcome = 'inserted' OR reason IS NOT NULL)
);
-- The failure list in get_import_status (the PK already covers row order).

-- 3. Exactly what the code uses.
REVOKE ALL ON public.imports, public.import_rows FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.imports TO stockroom_app;
GRANT SELECT, INSERT ON public.import_rows TO stockroom_app;

-- 4. Forced row-level security, the same policy as every company table (0006).
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.imports AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.import_rows AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- 5. TRUNCATE ignores row-level security: same two layers as 0005 to 0010.
REVOKE TRUNCATE ON public.imports, public.import_rows FROM PUBLIC, stockroom_app;
DO $$ BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.imports, public.import_rows FROM %I', current_user);
END $$;
CREATE TRIGGER refuse_truncate BEFORE TRUNCATE ON public.imports
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_truncate();
CREATE TRIGGER refuse_truncate BEFORE TRUNCATE ON public.import_rows
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_truncate();

-- 6. Guard: every company table (now sixteen) has RLS enabled and forced and
--    exactly the one reviewed policy; the connector's rights on the two new
--    tables are exactly the ones listed above.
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
  IF n_tables <> 16 THEN
    problems := problems || format('%s company tables checked, expected 16', n_tables);
  END IF;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                              'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
    IF has_table_privilege('stockroom_app', 'public.imports', priv)
       <> (priv IN ('SELECT', 'INSERT', 'UPDATE')) THEN
      problems := problems || format('stockroom_app %s privilege is wrong on imports', priv);
    END IF;
    IF has_table_privilege('stockroom_app', 'public.import_rows', priv)
       <> (priv IN ('SELECT', 'INSERT')) THEN
      problems := problems || format('stockroom_app %s privilege is wrong on import_rows', priv);
    END IF;
  END LOOP;
  IF has_table_privilege(me, 'public.imports', 'TRUNCATE')
     OR has_table_privilege(me, 'public.import_rows', 'TRUNCATE') THEN
    problems := problems || 'owner can still TRUNCATE an import table'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0011 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
