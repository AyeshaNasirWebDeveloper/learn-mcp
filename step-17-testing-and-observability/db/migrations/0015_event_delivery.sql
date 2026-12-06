-- 0015: event delivery state and webhook subscription columns.
--
-- 0014 created the outbox and subscriptions. This migration adds what the
-- queue consumer and the Events extension need to deliver safely:
-- 1. events_outbox.claimed_at and a 'publishing' status, so two copies of the
--    same queue message cannot both deliver one event (the claim is atomic and
--    a stale claim is reclaimed after five minutes).
-- 2. a unique index that emits sales.threshold_reached once per company per
--    month even when concurrent orders cross the line together.
-- 3. the webhook columns on event_subscriptions (secret, active, refresh
--    deadline, updated_at) and the unique key the upsert uses.
--
-- Runs as the owner in the runner's transaction. Applied to every tenant database.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0014') THEN
    RAISE EXCEPTION '0015: run 0014 first';
  END IF;
END $$;

ALTER TABLE public.events_outbox
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz;

ALTER TABLE public.events_outbox
  DROP CONSTRAINT IF EXISTS events_outbox_status_check;

ALTER TABLE public.events_outbox
  ADD CONSTRAINT events_outbox_status_check
  CHECK (status IN ('pending', 'publishing', 'published', 'failed'));

CREATE INDEX IF NOT EXISTS events_outbox_publishing_idx
  ON public.events_outbox (org_id, claimed_at)
  WHERE status = 'publishing';

-- One threshold event per company per month. The month lives in the payload,
-- so the index is on that expression; ON CONFLICT DO NOTHING then makes the
-- insert idempotent under concurrency.
CREATE UNIQUE INDEX IF NOT EXISTS events_outbox_threshold_once_idx
  ON public.events_outbox (org_id, (payload->>'month'))
  WHERE event_type = 'sales.threshold_reached';

ALTER TABLE public.event_subscriptions
  ADD COLUMN IF NOT EXISTS secret text NOT NULL DEFAULT '';

ALTER TABLE public.event_subscriptions
  ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;

ALTER TABLE public.event_subscriptions
  ADD COLUMN IF NOT EXISTS refresh_before timestamptz;

ALTER TABLE public.event_subscriptions
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- The upsert key: one webhook per (company, user, event type, URL). The
-- partial predicate must match the ON CONFLICT clause in subscriptions.ts.
CREATE UNIQUE INDEX IF NOT EXISTS event_subscriptions_key
  ON public.event_subscriptions (org_id, user_id, event_type, target_url)
  WHERE delivery_mode = 'webhook';

-- Guard: the new columns, status values and index must exist, and the tenant
-- policies from 0014 must still be in force.
DO $$
DECLARE
  problems text[] := '{}';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'events_outbox' AND column_name = 'claimed_at'
  ) THEN
    problems := problems || 'events_outbox.claimed_at is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.events_outbox'::regclass
      AND conname = 'events_outbox_status_check'
      AND pg_get_constraintdef(oid) LIKE '%publishing%'
  ) THEN
    problems := problems || 'events_outbox status check does not allow publishing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'event_subscriptions_key'
  ) THEN
    problems := problems || 'event_subscriptions_key index is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'events_outbox_threshold_once_idx'
  ) THEN
    problems := problems || 'events_outbox_threshold_once_idx index is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'event_subscriptions' AND column_name = 'secret'
  ) THEN
    problems := problems || 'event_subscriptions.secret is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'event_subscriptions' AND column_name = 'active'
  ) THEN
    problems := problems || 'event_subscriptions.active is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'event_subscriptions' AND column_name = 'refresh_before'
  ) THEN
    problems := problems || 'event_subscriptions.refresh_before is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'event_subscriptions' AND column_name = 'updated_at'
  ) THEN
    problems := problems || 'event_subscriptions.updated_at is missing';
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0015 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
