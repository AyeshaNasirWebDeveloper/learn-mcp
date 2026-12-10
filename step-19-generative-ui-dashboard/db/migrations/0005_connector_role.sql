-- 0005: least-privilege connector role for the Worker (Step 06).
--
-- WHY: the owner role (neondb_owner) has BYPASSRLS and, through neon_superuser,
-- can read and write every table. Row-level security therefore protects us only
-- if the Worker connects as a DIFFERENT role. This file creates that role,
-- stockroom_app, and gives it exactly what the tools use:
--   SELECT  public.categories, customers, products, orders, order_items
--           staging.flat_sales         (compare_designs reads only flat_sales)
--   INSERT  public.orders, public.order_items      (create_order)
-- Nothing else: no UPDATE, DELETE or TRUNCATE, no write to staging, no access to
-- public.schema_migrations or the unused neon_auth schema, no CREATE anywhere,
-- no TEMPORARY, no BYPASSRLS, no membership of any role.
--
-- Why SQL and not the Neon Console: roles created in the Console, API or CLI
-- become members of neon_superuser; roles created with SQL do not
-- (https://neon.com/docs/manage/roles).
--
-- Runs as the owner of the business tables, inside the runner's transaction:
-- the whole file and its schema_migrations row commit together, or nothing does.
-- There is NO password here. scripts/set-app-role-password.mjs sets it per
-- branch, so no secret is ever in a migration file.
-- Re-runnable by hand: every statement is idempotent or guarded.
-- Row-level security itself is migration 0006.

-- 1. Preconditions: the version, the owner, and the company tables (discovered
--    from the catalog, then compared with the reviewed list of ten).
DO $$
DECLARE
  me       constant oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  expected constant text[] := ARRAY[
    'public.categories', 'public.customers', 'public.order_items', 'public.orders',
    'public.products', 'staging.flat_sales', 'staging.order_items_2nf',
    'staging.orders_2nf', 'staging.products_2nf', 'staging.sales_lines_1nf'];
  found    text[];
  stray    text;
BEGIN
  IF current_setting('server_version_num')::int < 170000 THEN
    RAISE EXCEPTION '0005: needs PostgreSQL 17 or newer (the guard checks the MAINTAIN privilege)';
  END IF;

  -- Tables in our two schemas that someone else owns.
  SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') INTO stray
  FROM pg_tables
  WHERE schemaname IN ('public', 'staging') AND tableowner <> current_user;
  IF stray IS NOT NULL THEN
    RAISE EXCEPTION '0005: not owned by %: %', current_user, stray;
  END IF;

  -- Company tables = tables we own that have an org_id column, in any schema.
  found := ARRAY(
    SELECT format('%I.%I', n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND c.relowner = me
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                  AND a.attname = 'org_id' AND NOT a.attisdropped));
  IF NOT (found @> expected AND found <@ expected) THEN
    RAISE EXCEPTION '0005: company tables % differ from the reviewed list %', found, expected;
  END IF;

  -- Any other table we own must be schema_migrations (it holds no company rows).
  SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ') INTO stray
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p') AND c.relowner = me
    AND format('%I.%I', n.nspname, c.relname) <> ALL (expected)
    AND format('%I.%I', n.nspname, c.relname) <> 'public.schema_migrations';
  IF stray IS NOT NULL THEN
    RAISE EXCEPTION '0005: owned table(s) without org_id need review: %', stray;
  END IF;
END $$;

-- 2. The role. An existing one is NOT altered; the guard below checks it instead.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
END $$;

-- 3. Database: CONNECT for the connector, and TEMPORARY taken away from it.
--
--    TEMPORARY (temp tables) is a default right of PUBLIC, i.e. of every role.
--    A right granted to PUBLIC cannot be removed from one role alone, so it is
--    revoked from PUBLIC, and EVERY other role that had it until then gets it
--    back explicitly in the same transaction. "Every" means every row of
--    pg_roles except stockroom_app, with no name filter: Neon's platform roles
--    (neon_auth, token_roles, ...) AND PostgreSQL's built-in pg_* roles
--    (pg_monitor, pg_read_all_data, pg_database_owner, ...) are all included.
--    A pg_* role can pass the right on to its members, so it must not lose it
--    either. Superusers (cloud_admin) are listed too, but never lose anything:
--    superusers skip privilege checks entirely.
--
--    So the only role whose TEMPORARY changes is stockroom_app. The proof is in
--    this block: it records, per role, whether has_database_privilege(...,
--    'TEMPORARY') was true BEFORE the revoke, and after the grants it raises an
--    error (rolling back the whole file) if any recorded role answers false.
--    The list is read from the catalog, not hard-coded, so it is also right on
--    another branch, and it includes roles we have never seen.
--
--    Expected on step-06-dev (inspected 2026-12-01; the NOTICEs show the real list):
--      keep it through their own ACL entries (=CTc): neondb_owner, neon_superuser
--      keep it through membership of neon_superuser:  neon_service
--      superuser:                                      cloud_admin
--      granted back explicitly (had it ONLY via PUBLIC): neon_auth, token_roles
--        and every built-in pg_* role (about 16 in PostgreSQL 18)
--    db:demo:cross-org (CREATE TEMP TABLE) runs as neondb_owner and keeps working.
--    Limitation: a role created LATER no longer gets TEMPORARY automatically.
DO $$
DECLARE
  db      constant text := current_database();
  k       text;
  keepers text[];
  lost    text[] := '{}';
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', db);

  -- Every role except the connector that can create temp tables right now.
  keepers := ARRAY(
    SELECT rolname::text FROM pg_roles
    WHERE rolname <> 'stockroom_app'
      AND has_database_privilege(oid, db, 'TEMPORARY')
    ORDER BY rolname);

  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', db);

  -- Give it back to every role that lost it.
  FOREACH k IN ARRAY keepers LOOP
    IF NOT has_database_privilege(k, db, 'TEMPORARY') THEN
      EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO %I', db, k);
      RAISE NOTICE '0005: TEMPORARY preserved for role % (explicit grant)', k;
    END IF;
  END LOOP;

  -- Proof: every role that had TEMPORARY before still has it.
  FOREACH k IN ARRAY keepers LOOP
    IF NOT has_database_privilege(k, db, 'TEMPORARY') THEN
      lost := lost || k;
    END IF;
  END LOOP;
  IF cardinality(lost) > 0 THEN
    RAISE EXCEPTION '0005: these roles would lose TEMPORARY: %', array_to_string(lost, ', ');
  END IF;
END $$;

-- 4. Schemas: USAGE on the two the tools read; a private schema for the trigger function.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
-- PostgreSQL 15+ does not give PUBLIC CREATE on public (confirmed false on
-- step-06-dev), but an older default or a manual grant could have. Remove it
-- explicitly; guard D checks the effect.
REVOKE CREATE ON SCHEMA public, staging FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS app_private;
REVOKE ALL ON SCHEMA app_private FROM PUBLIC;

-- 5. Tables and sequences: clear our two schemas, then grant exactly what the code uses.
--    (orders and order_items have no identity columns, so no sequence is needed.)
REVOKE ALL ON ALL TABLES    IN SCHEMA public, staging FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public, staging FROM PUBLIC, stockroom_app;
GRANT SELECT ON public.categories, public.customers, public.products,
                public.orders, public.order_items,
                staging.flat_sales                   -- compare_designs, describe_schema
  TO stockroom_app;
GRANT INSERT ON public.orders, public.order_items    -- create_order
  TO stockroom_app;

-- 6. Application functions: no EXECUTE for PUBLIC.
--    Deliberately NOT "REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ...": that form
--    would also hit functions that belong to an extension installed in public
--    (for example pgvector in step 8) and silently break them for every role.
--    Instead, each function is selected one by one: only functions in public,
--    staging or app_private that are NOT part of an extension and are owned by
--    this migration's role. Each one is named in a NOTICE.
--    On step-06-dev (inspected 2026-12-01) public and staging contain no
--    functions at all (only pg_catalog and information_schema functions are
--    executable by PUBLIC, and the only extension is plpgsql in pg_catalog), so
--    today this loop changes nothing. The trigger function created in step 7
--    has its PUBLIC EXECUTE removed there, explicitly.
--    System (pg_catalog, information_schema), extension and Neon functions are
--    never changed here; guard F reports application functions only.
DO $$
DECLARE
  me constant oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  f  text;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure::text
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'staging', 'app_private')
      AND p.proowner = me
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
                      AND d.objid = p.oid AND d.deptype = 'e')
      AND has_function_privilege('public', p.oid, 'EXECUTE')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
    RAISE NOTICE '0005: PUBLIC EXECUTE removed from application function %', f;
  END LOOP;
END $$;

-- 7. TRUNCATE. Row-level security does not apply to TRUNCATE, so any role that
--    can truncate wipes every company at once. Two layers:
--    a) The TRUNCATE privilege is revoked from everyone, the owner included. An
--       owner's own privileges live in the table's ACL like anyone else's, so
--       after this REVOKE the owner really lacks TRUNCATE (guard G checks the
--       ACL itself, not only has_table_privilege).
--    b) A BEFORE TRUNCATE trigger refuses the statement. Triggers fire for every
--       role, the owner and superusers included, so this also stops an
--       ACCIDENTAL truncate by a role that skips privilege checks (a superuser)
--       or after someone grants the privilege back. It covers TRUNCATE ...
--       CASCADE too: the trigger fires on each table the cascade reaches.
--    LIMITATIONS, stated plainly: this is accident protection, not a hard wall.
--      - The owner can always re-grant its own privileges, run ALTER TABLE ...
--        DISABLE TRIGGER, drop the trigger, or drop the table. Each of those is
--        a deliberate, separate act; none happens through a mistaken TRUNCATE.
--      - A superuser can also set session_replication_role = replica, which
--        skips ordinary triggers.
--      - It does not stop DELETE without a WHERE clause by the owner (the owner
--        bypasses RLS). Only the connector is limited by RLS, and it has no
--        DELETE at all.
CREATE OR REPLACE FUNCTION app_private.refuse_truncate() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is not allowed on %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION app_private.refuse_truncate() FROM PUBLIC;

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
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_app, %I', t, current_user);
    EXECUTE format('CREATE OR REPLACE TRIGGER refuse_truncate BEFORE TRUNCATE ON %s '
                   'FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_truncate()', t);
  END LOOP;
END $$;

-- 8. Guard: effective privileges are CHECKED, not assumed. Any problem aborts
--    (and rolls back) this whole file. The has_*_privilege functions include
--    grants to PUBLIC and to roles the role inherits from.
DO $$
DECLARE
  me          constant oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  app_schemas constant text[] := ARRAY['public', 'staging', 'app_private'];
  want_select constant text[] := ARRAY['public.categories', 'public.customers',
    'public.order_items', 'public.orders', 'public.products', 'staging.flat_sales'];
  want_insert constant text[] := ARRAY['public.order_items', 'public.orders'];
  role_row    record;
  obj         record;
  priv        text;
  expected    boolean;
  holders     text;
  problems    text[] := '{}';
BEGIN
  -- A. Connector: it exists, every dangerous attribute is off, NOINHERIT, and it
  --    is a member of no role (so it inherits nothing, neon_superuser included).
  SELECT * INTO role_row FROM pg_roles WHERE rolname = 'stockroom_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION '0005 guard failed: stockroom_app does not exist';
  END IF;
  IF role_row.rolsuper       THEN problems := problems || 'stockroom_app is SUPERUSER'::text;   END IF;
  IF role_row.rolbypassrls   THEN problems := problems || 'stockroom_app has BYPASSRLS'::text;  END IF;
  IF role_row.rolcreaterole  THEN problems := problems || 'stockroom_app has CREATEROLE'::text; END IF;
  IF role_row.rolcreatedb    THEN problems := problems || 'stockroom_app has CREATEDB'::text;   END IF;
  IF role_row.rolreplication THEN problems := problems || 'stockroom_app has REPLICATION'::text; END IF;
  IF role_row.rolinherit     THEN problems := problems || 'stockroom_app has INHERIT (expected NOINHERIT)'::text; END IF;
  IF NOT role_row.rolcanlogin THEN problems := problems || 'stockroom_app cannot LOGIN'::text;  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = role_row.oid) THEN
    problems := problems || 'stockroom_app is a member of another role'::text;
  END IF;

  -- B. Connector: exact privileges on every table, view, materialized view and
  --    foreign table in our schemas. Missing AND extra privileges both fail.
  FOR obj IN
    SELECT c.oid, format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname = ANY (app_schemas)
  LOOP
    FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                                'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      expected := (priv = 'SELECT' AND obj.name = ANY (want_select))
               OR (priv = 'INSERT' AND obj.name = ANY (want_insert));
      IF has_table_privilege('stockroom_app', obj.oid, priv) <> expected THEN
        problems := problems || format('stockroom_app %s %s on %s',
          CASE WHEN expected THEN 'lacks' ELSE 'has' END, priv, obj.name);
      END IF;
    END LOOP;
    -- Column-level grants are separate from table-level ones.
    FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_any_column_privilege('stockroom_app', obj.oid, priv)
         AND NOT has_table_privilege('stockroom_app', obj.oid, priv) THEN
        problems := problems || format('stockroom_app has column %s on %s', priv, obj.name);
      END IF;
    END LOOP;
  END LOOP;

  -- C. Connector: no sequence privilege in our schemas (one privilege per call).
  FOR obj IN
    SELECT c.oid, format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'S' AND n.nspname = ANY (app_schemas)
  LOOP
    FOREACH priv IN ARRAY ARRAY['USAGE', 'SELECT', 'UPDATE'] LOOP
      IF has_sequence_privilege('stockroom_app', obj.oid, priv) THEN
        problems := problems || format('stockroom_app has %s on sequence %s', priv, obj.name);
      END IF;
    END LOOP;
  END LOOP;

  -- C2. Connector: nothing in Neon's own neon_auth schema (not used by this app).
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'neon_auth') THEN
    IF has_schema_privilege('stockroom_app', 'neon_auth', 'USAGE') THEN
      problems := problems || 'stockroom_app has USAGE on schema neon_auth'::text;
    END IF;
    FOR obj IN
      SELECT c.oid, format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname = 'neon_auth'
    LOOP
      FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                                  'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege('stockroom_app', obj.oid, priv) THEN
          problems := problems || format('stockroom_app has %s on %s', priv, obj.name);
        END IF;
      END LOOP;
    END LOOP;
  END IF;

  -- D. Connector: schema USAGE exactly on public and staging; CREATE nowhere.
  IF NOT has_schema_privilege('stockroom_app', 'public', 'USAGE')
     OR NOT has_schema_privilege('stockroom_app', 'staging', 'USAGE')
     OR has_schema_privilege('stockroom_app', 'app_private', 'USAGE') THEN
    problems := problems || 'stockroom_app schema USAGE is not exactly public + staging'::text;
  END IF;
  FOR obj IN SELECT nspname AS name FROM pg_namespace
             WHERE nspname NOT IN ('pg_catalog', 'information_schema')
               AND nspname NOT LIKE 'pg\_%' LOOP
    IF has_schema_privilege('stockroom_app', obj.name, 'CREATE') THEN
      problems := problems || format('stockroom_app can CREATE in schema %s', obj.name);
    END IF;
  END LOOP;

  -- E. Connector: database CONNECT only (TEMPORARY removed in step 3).
  IF NOT has_database_privilege('stockroom_app', current_database(), 'CONNECT')
     OR has_database_privilege('stockroom_app', current_database(), 'CREATE')
     OR has_database_privilege('stockroom_app', current_database(), 'TEMPORARY') THEN
    problems := problems || 'stockroom_app database privileges are not CONNECT only'::text;
  END IF;

  -- F. Connector: no EXECUTE on any application function (our schemas, not an
  --    extension's), and no application function is SECURITY DEFINER.
  FOR obj IN
    SELECT p.oid, p.oid::regprocedure::text AS name, p.prosecdef
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = ANY (app_schemas)
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
                      AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    IF has_function_privilege('stockroom_app', obj.oid, 'EXECUTE') THEN
      problems := problems || format('stockroom_app can execute %s%s', obj.name,
        CASE WHEN obj.prosecdef THEN ' (SECURITY DEFINER)' ELSE '' END);
    END IF;
    IF obj.prosecdef THEN
      problems := problems || format('application function %s is SECURITY DEFINER', obj.name);
    END IF;
  END LOOP;

  -- G. TRUNCATE on every company table.
  --    G1 reads the ACL itself. It PROVES that no role is granted TRUNCATE on
  --       the table: not the owner, not PUBLIC (grantee 0), not any other role.
  --       A NULL ACL means "owner has all default privileges", so it fails too.
  --    G2 asks has_table_privilege for the owner. It PROVES the owner cannot
  --       truncate right now, also through any role it inherits from (no built-in
  --       role such as pg_write_all_data includes TRUNCATE).
  --    Together they prove that, at the end of this migration, only a superuser
  --    (who skips privilege checks) could issue TRUNCATE. They do NOT prove the
  --    owner cannot grant it back later; nothing in PostgreSQL can.
  --    G3 the statement-level BEFORE TRUNCATE trigger is present and enabled,
  --       which is the layer that also stops superusers and later re-grants.
  FOR obj IN
    SELECT c.oid, c.relacl, format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND c.relowner = me
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                  AND a.attname = 'org_id' AND NOT a.attisdropped)
  LOOP
    IF obj.relacl IS NULL THEN
      problems := problems || format('%s has a default (NULL) ACL: owner still holds TRUNCATE', obj.name);
    ELSE
      SELECT string_agg(CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE e.grantee::regrole::text END, ', ')
        INTO holders
      FROM aclexplode(obj.relacl) AS e
      WHERE e.privilege_type = 'TRUNCATE';
      IF holders IS NOT NULL THEN
        problems := problems || format('TRUNCATE still granted on %s to %s', obj.name, holders);
      END IF;
    END IF;
    IF has_table_privilege(me, obj.oid, 'TRUNCATE') THEN
      problems := problems || format('owner can still TRUNCATE %s (inherited?)', obj.name);
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger t
      WHERE t.tgrelid = obj.oid AND t.tgname = 'refuse_truncate'
        AND t.tgfoid = 'app_private.refuse_truncate()'::regprocedure
        AND t.tgenabled IN ('O', 'A')
        AND (t.tgtype & 1)  = 0    -- statement level
        AND (t.tgtype & 2)  <> 0   -- BEFORE
        AND (t.tgtype & 32) <> 0)  -- TRUNCATE
    THEN
      problems := problems || format('refuse_truncate trigger missing or disabled on %s', obj.name);
    END IF;
  END LOOP;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0005 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
