-- 0014: MCP Events extension outbox and subscription tables.
--
-- This migration adds:
-- 1. public.events_outbox: stores events (order.created, sales.threshold_reached)
--    committed atomically in the same database transaction as the business operation.
-- 2. public.event_subscriptions: stores webhook or push subscriptions per tenant/user.
--
-- Runs as the owner in the runner's transaction. Applied to every tenant database.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0013') THEN
    RAISE EXCEPTION '0014: run 0013 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND NOT rolbypassrls) THEN
    RAISE EXCEPTION '0014: stockroom_app is missing or has BYPASSRLS';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.events_outbox (
  event_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        text NOT NULL,
  event_type    text NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  payload       jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'failed')),
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz
);

CREATE INDEX IF NOT EXISTS events_outbox_pending_idx ON public.events_outbox (org_id, created_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.event_subscriptions (
  sub_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        text NOT NULL,
  user_id       text,
  event_type    text NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached', '*')),
  delivery_mode text NOT NULL CHECK (delivery_mode IN ('push', 'webhook', 'poll')),
  target_url    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS event_subscriptions_org_idx ON public.event_subscriptions (org_id, event_type);

-- RLS policies
ALTER TABLE public.events_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events_outbox FORCE ROW LEVEL SECURITY;
ALTER TABLE public.event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_subscriptions FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.events_outbox
  AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text));

CREATE POLICY tenant_isolation ON public.event_subscriptions
  AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text));

GRANT SELECT, INSERT, UPDATE ON public.events_outbox TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.event_subscriptions TO stockroom_app;

-- Guard checking RLS, policies and table count (19 tables instead of 17)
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
  IF n_tables <> 19 THEN
    problems := problems || format('%s company tables checked, expected 19', n_tables);
  END IF;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                              'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
    IF has_table_privilege('stockroom_app', 'public.events_outbox', priv)
       <> (priv IN ('SELECT', 'INSERT', 'UPDATE')) THEN
      problems := problems || format('stockroom_app %s privilege is wrong on events_outbox', priv);
    END IF;
    IF has_table_privilege('stockroom_app', 'public.event_subscriptions', priv)
       <> (priv IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) THEN
      problems := problems || format('stockroom_app %s privilege is wrong on event_subscriptions', priv);
    END IF;
  END LOOP;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0014 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
