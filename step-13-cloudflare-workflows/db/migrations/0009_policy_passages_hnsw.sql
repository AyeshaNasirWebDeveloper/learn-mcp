-- 0009: an HNSW vector index for policy search (Step 08), on EVERY tenant database.
--
-- What it is: HNSW (Hierarchical Navigable Small World) is an approximate
-- nearest-neighbour index. Instead of comparing the question with every
-- passage (exact, cost grows with the table), it walks a graph of
-- neighbours and visits only a small part of it (fast, but it can miss a true
-- neighbour; "approximate").
--
-- vector_cosine_ops: the index must use the SAME distance as the query
-- (<=> cosine distance in SEARCH_POLICY_SQL), or the planner cannot use it.
-- The query keeps the shape the index needs: ORDER BY embedding <=> $2 LIMIT 3.
--
-- Measured before this index (npm run db:explain, RETRIEVAL.md): with 16
-- passages per company the planner uses the primary key (org_id first) to
-- find the company's rows and sorts them: 0.28 ms. At this size the HNSW index
-- is NOT expected to be chosen; it starts to matter with tens of thousands of
-- passages per company. Trade-offs: extra storage and slower inserts (the
-- graph is updated on every insert), approximate results, and with a
-- WHERE org_id filter the index first finds near vectors of ALL companies and
-- then filters (pgvector 0.8 iterative scans, hnsw.iterative_scan, help when
-- the filter removes most of them). Row-level security still applies: the
-- index never returns another company's row to stockroom_app.
--
-- Additive only. Runs as the owner in the runner's transaction. Requires 0008.
-- Rollback (manual): DROP INDEX public.policy_passages_embedding_hnsw;
--   DELETE FROM public.schema_migrations WHERE version = '0009';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0008') THEN
    RAISE EXCEPTION '0009: run 0008 first';
  END IF;
END $$;

-- Default build settings (m = 16, ef_construction = 64), as the Neon docs list.
CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);
