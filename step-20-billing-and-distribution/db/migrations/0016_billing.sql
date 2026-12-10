-- 0016: billing (Step 20). Plans, each company's plan, Checkout sessions and
-- processed Stripe events.
--
-- Where billing lives: in the SHARED database for every company, whatever its
-- data tier. Billing is control data, not sales data, and keeping it in one
-- place lets the Stripe webhook find a company with ONE narrow lookup. The
-- migration runner also applies this file to dedicated databases, where the
-- tables simply stay empty.
--
-- Security:
-- 1. company_billing, billing_checkout and stripe_events carry org_id and get
--    the same FORCED row-level security as every business table (0006): the
--    connector role stockroom_app sees only the company in app.tenant_id.
-- 2. The webhook arrives with no signed-in user, so it cannot set a tenant
--    before it knows the company. Two SECURITY DEFINER functions answer ONE
--    question each (which company owns this Checkout session / subscription)
--    and return nothing else. They run as the owner, which gets a SELECT-only
--    policy on those two tables. The Worker never connects as the owner.
--    After the lookup, every change goes through the tenant helper (forTenant,
--    set_config per transaction), so row-level security applies to the write.
-- 3. billing_plans has no company data: every company may read the price list.
--
-- Runs as the owner in the runner's transaction. Re-runnable.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0015') THEN
    RAISE EXCEPTION '0016: run 0015 first';
  END IF;
END $$;

-- ---------- the price list ----------
CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id             text PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  name                text NOT NULL,
  monthly_tool_calls  integer NOT NULL CHECK (monthly_tool_calls > 0),
  price_usd_monthly   integer NOT NULL CHECK (price_usd_monthly >= 0)
);

-- Must match src/billing/plans.ts (tests/billing/plans.test.ts checks it).
INSERT INTO public.billing_plans (plan_id, name, monthly_tool_calls, price_usd_monthly) VALUES
  ('free', 'Free',    300,  0),
  ('pro',  'Pro',   10000, 29),
  ('team', 'Team', 100000, 99)
ON CONFLICT (plan_id) DO UPDATE SET
  name = EXCLUDED.name,
  monthly_tool_calls = EXCLUDED.monthly_tool_calls,
  price_usd_monthly = EXCLUDED.price_usd_monthly;

-- ---------- each company's plan ----------
-- No row means Free. plan_event_created is the Stripe `created` time of the
-- event that set the plan: an older event can never overwrite a newer one.
CREATE TABLE IF NOT EXISTS public.company_billing (
  org_id                  text PRIMARY KEY,
  plan_id                 text NOT NULL REFERENCES public.billing_plans (plan_id),
  stripe_customer_id      text,
  stripe_subscription_id  text UNIQUE,
  plan_event_created      bigint,
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- ---------- Checkout sessions the server created ----------
-- The webhook trusts THIS record (session id -> company, plan), never the
-- event's metadata.
CREATE TABLE IF NOT EXISTS public.billing_checkout (
  session_id  text PRIMARY KEY,
  org_id      text NOT NULL,
  user_id     text NOT NULL,
  plan_id     text NOT NULL REFERENCES public.billing_plans (plan_id) CHECK (plan_id IN ('pro', 'team')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_checkout_org_idx ON public.billing_checkout (org_id, created_at DESC);

-- ---------- processed Stripe events (idempotency) ----------
CREATE TABLE IF NOT EXISTS public.stripe_events (
  event_id      text PRIMARY KEY,
  org_id        text NOT NULL,
  event_type    text NOT NULL,
  outcome       text NOT NULL CHECK (outcome IN ('applied', 'stale')),
  processed_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------- row-level security, as in 0006 ----------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.company_billing', 'public.billing_checkout', 'public.stripe_events'] LOOP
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

-- The owner may READ the two tables the lookup functions use (and nothing else
-- is granted by this). current_user is the owner running this migration.
DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS webhook_lookup ON public.billing_checkout';
  EXECUTE format('CREATE POLICY webhook_lookup ON public.billing_checkout FOR SELECT TO %I USING (true)', current_user);
  EXECUTE 'DROP POLICY IF EXISTS webhook_lookup ON public.company_billing';
  EXECUTE format('CREATE POLICY webhook_lookup ON public.company_billing FOR SELECT TO %I USING (true)', current_user);
END $$;

GRANT SELECT ON public.billing_plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.company_billing TO stockroom_app;
GRANT SELECT, INSERT ON public.billing_checkout TO stockroom_app;
-- UPDATE: the same transaction marks a claimed event 'stale' (neon-store.ts).
GRANT SELECT, INSERT, UPDATE ON public.stripe_events TO stockroom_app;

-- ---------- the two narrow webhook lookups ----------
-- Each takes ONE id and returns ONE company id (or NULL). Nothing else about
-- the row (plan, user, customer) leaves the function.
CREATE OR REPLACE FUNCTION public.billing_company_for_session(p_session_id text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT c.org_id FROM public.billing_checkout c WHERE c.session_id = p_session_id
$$;

CREATE OR REPLACE FUNCTION public.billing_company_for_subscription(p_subscription_id text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT b.org_id FROM public.company_billing b WHERE b.stripe_subscription_id = p_subscription_id
$$;

REVOKE ALL ON FUNCTION public.billing_company_for_session(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.billing_company_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_company_for_session(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.billing_company_for_subscription(text) TO stockroom_app;
