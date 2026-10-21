-- Copy Desk — Supabase hardening (safe to run repeatedly; also harmless on plain PostgreSQL).
--
-- Why: Supabase publishes tables in the `public` schema through its Data API (REST/GraphQL) to anyone
-- holding the project's public anon/publishable key. Copy Desk never uses that API — it connects to
-- Postgres directly — so we close it completely:
--   1. enable Row Level Security on every table in `public` with NO policies (deny-all for API roles);
--   2. revoke all privileges from the API roles `anon` and `authenticated`, now and for future tables.
-- The app connects as the table owner (e.g. `postgres` on Supabase), which bypasses RLS because we do
-- NOT use FORCE ROW LEVEL SECURITY, so application behaviour is unchanged.
--
-- Run AFTER every `pnpm db:migrate` (new tables need it too):
--   psql "$DATABASE_URL_WITHOUT_SCHEMA_PARAM" -f infra/database/supabase-hardening.sql
-- or paste into the Supabase SQL editor.

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')   -- ordinary + partitioned tables
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
  END LOOP;
END $$;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN   -- these roles only exist on Supabase
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);
      -- Tables created later by the current role (i.e. by migrations) get no API grants either.
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- Verification: both result sets should be EMPTY.
SELECT 'RLS disabled' AS problem, c.relname AS table_name
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
UNION ALL
SELECT 'API role has grant: ' || grantee || ' ' || privilege_type, table_name
FROM information_schema.role_table_grants
WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated');
