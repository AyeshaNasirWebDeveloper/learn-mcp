-- 0008: search by meaning (Step 08), on EVERY tenant database.
--
-- Adds, all ADDITIVE (nothing is dropped, truncated or deleted):
--   1. the pgvector extension (the `vector` type and the <=> cosine distance);
--   2. public.policy_documents  one row per document of a company;
--   3. public.policy_passages   one row per RULE of a document: org_id,
--      document_id, line, content and embedding vector(1024) (bge-m3), plus
--      the name of the embedder that made the vector;
--   4. products.description (one plain sentence per sample product, written
--      below) and products.description_embedding vector(1024).
--
-- Tenant safety, exactly like 0006/0007:
--   - org_id is in every primary key and in the foreign key, so a passage can
--     only ever belong to a document of the SAME company;
--   - row-level security ENABLED and FORCED, one tenant_isolation policy
--     (USING and WITH CHECK on app.tenant_id) TO stockroom_app only;
--   - stockroom_app gets exactly SELECT, INSERT, DELETE on the two new tables
--     (search reads; add_policy_document deletes the old version and inserts
--     the new one). No UPDATE, no TRUNCATE; refuse_truncate trigger as in 0005.
--   - products keeps its 0005 grants (SELECT only for stockroom_app). Product
--     embeddings are written by the owner-run `npm run embed` script, never by
--     the Worker.
--
-- Runs as the owner, in the runner's transaction (the whole file and its
-- schema_migrations row commit together, or nothing does). Requires 0005-0007.
-- Applied to every tenant database by `npm run db:migrate:all`.
--
-- Rollback (manual, owner role, only if needed; it DELETES the passages):
--   DROP TABLE public.policy_passages; DROP TABLE public.policy_documents;
--   ALTER TABLE public.products DROP COLUMN description_embedding_model,
--     DROP COLUMN description_embedding, DROP COLUMN description;
--   DELETE FROM public.schema_migrations WHERE version = '0008';

-- 1. Preconditions.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0007') THEN
    RAISE EXCEPTION '0008: run 0007 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND NOT rolbypassrls) THEN
    RAISE EXCEPTION '0008: stockroom_app is missing or has BYPASSRLS';
  END IF;
END $$;

-- 2. pgvector. Neon ships it; the database owner may create it. Its functions
--    and operators belong to the extension, so stockroom_app can use the
--    vector type and <=> without any extra grant.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

-- 3. Documents and passages.
CREATE TABLE public.policy_documents (
  org_id       text NOT NULL CHECK (org_id <> ''),
  document_id  text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  title        text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user id of the admin who stored it, or 'embed-script'.
  updated_by   text NOT NULL CHECK (updated_by <> ''),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE public.policy_passages (
  org_id           text    NOT NULL CHECK (org_id <> ''),
  document_id      text    NOT NULL,
  -- The rule's number in its document: what a citation points at.
  line             integer NOT NULL CHECK (line BETWEEN 1 AND 200),
  content          text    NOT NULL CHECK (char_length(content) BETWEEN 1 AND 1000),
  embedding        vector(1024) NOT NULL,
  -- Which embedder made the vector ('workers-ai' = bge-m3, or 'test'). A search
  -- only compares a question with passages from the SAME embedder.
  embedding_model  text    NOT NULL CHECK (embedding_model IN ('workers-ai', 'test')),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id)
);

-- 4. Product descriptions and their embeddings.
ALTER TABLE public.products
  ADD COLUMN description text CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_embedding_model text
    CHECK (description_embedding_model IS NULL OR description_embedding_model IN ('workers-ai', 'test')),
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

-- One plain sentence per sample product, by name. As the owner (BYPASSRLS),
-- this fills the description for EVERY company that has the sample catalog
-- (the demo company and the companies seeded from it); a description is the
-- same text for the same product. Other products keep NULL.
UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('Black Tea 500g',        'Strong loose black tea leaves for brewing everyday milky tea or plain tea.'),
  ('Green Tea 100g',        'Light green tea leaves for a gentle hot drink with less caffeine than black tea.'),
  ('Mango Juice 1L',        'Ready-to-drink sweet mango fruit juice in a one-litre carton, best served chilled.'),
  ('Mineral Water 1.5L',    'Bottled drinking water in a one-and-a-half-litre bottle.'),
  ('Saffron Threads 2g',    'Premium saffron threads for colouring and flavouring rice dishes and desserts.'),
  ('Butter 100g',           'Salted dairy butter for spreading and cooking that must be kept in a fridge.'),
  ('Cheddar Cheese 200g',   'Mature cheddar cheese block for sandwiches and cooking that must be kept refrigerated.'),
  ('Fresh Milk 1L',         'Fresh pasteurised milk that must be kept cold in a fridge and used within a few days.'),
  ('Plain Yogurt 500g',     'Plain set yogurt made from fresh milk that must be kept chilled.'),
  ('Dishwash Liquid 500ml', 'Lemon dishwashing liquid that cuts grease on plates, pots and pans.'),
  ('Floor Cleaner 1L',      'Disinfectant floor cleaner for mopping tiles and kitchen floors.'),
  ('Laundry Powder 1kg',    'Washing powder for cleaning clothes in a machine or by hand.'),
  ('Trash Bags 30pc',       'Strong plastic rubbish bags for kitchen and office bins, thirty per roll.'),
  ('Bath Soap 3pc',         'Three bars of gentle bath soap for washing hands and body.'),
  ('Herbal Shampoo 400ml',  'Herbal hair shampoo for everyday washing of normal hair.'),
  ('Toothpaste 150g',       'Fluoride toothpaste for brushing teeth and protecting against cavities.'),
  ('Chocolate Cookies 250g','Crunchy chocolate chip cookies for tea time or a sweet snack.'),
  ('Masala Chips 120g',     'Spicy masala-flavoured potato chips for snacking.'),
  ('Salted Crackers 150g',  'Light salted crackers to eat plain or with cheese.'),
  ('Tea Rusk 200g',         'Twice-baked crunchy rusk biscuits for dipping in tea.'),
  ('Rose Water 250ml',      'Rose water for skin care and for flavouring sweets and drinks.')
) AS d(name, description)
WHERE p.name = d.name;

-- 5. Exactly what the code uses.
REVOKE ALL ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, DELETE ON public.policy_documents, public.policy_passages TO stockroom_app;

-- 6. Forced row-level security with the same policy as every company table.
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages AS PERMISSIVE FOR ALL TO stockroom_app
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- 7. TRUNCATE ignores row-level security: same two layers as 0005 and 0007.
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app;
DO $$ BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM %I', current_user);
END $$;
CREATE TRIGGER refuse_truncate BEFORE TRUNCATE ON public.policy_documents
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_truncate();
CREATE TRIGGER refuse_truncate BEFORE TRUNCATE ON public.policy_passages
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_truncate();

-- 8. Guard: every company table (now thirteen) has RLS enabled and forced and
--    exactly the one reviewed policy; stockroom_app's rights on the new tables
--    are exactly SELECT, INSERT, DELETE; its rights on products are unchanged.
DO $$
DECLARE
  me         constant oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  want_expr  constant text :=
    '(org_id = NULLIF(current_setting(''app.tenant_id''::text, true), ''''::text))';
  want_roles constant oid[] := ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'stockroom_app')];
  obj        record;
  pol        record;
  priv       text;
  t          text;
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
  IF n_tables <> 13 THEN
    problems := problems || format('%s company tables checked, expected 13', n_tables);
  END IF;

  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                                'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege('stockroom_app', t, priv) <> (priv IN ('SELECT', 'INSERT', 'DELETE')) THEN
        problems := problems || format('stockroom_app %s privilege is wrong on %s', priv, t);
      END IF;
    END LOOP;
    IF has_table_privilege(me, t, 'TRUNCATE') THEN
      problems := problems || format('owner can still TRUNCATE %s', t);
    END IF;
  END LOOP;
  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
    IF has_table_privilege('stockroom_app', 'public.products', priv) <> (priv = 'SELECT') THEN
      problems := problems || format('stockroom_app %s privilege is wrong on products', priv);
    END IF;
  END LOOP;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '0008 guard failed: %', array_to_string(problems, '; ');
  END IF;
END $$;
