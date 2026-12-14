-- ---------------------------------------------------------------------------
-- A runtime role for the backend with no DDL (audit 2026-12-12: DB-14, OPS-17).
--
-- Today the backend connects as `travelmap`, the owner of the database and of every table, so an SQL injection or a
-- code-execution bug could DROP, ALTER or disable integrity triggers. After this script:
--   owner_role (travelmap)      owns the schema; used ONLY by the `migrate` service (drizzle-kit) and by psql admin.
--   app_role   (travelmap_app)  the backend: read and write rows, call functions, read the migration ledger; no CREATE,
--                               no ALTER, no DROP, no TRUNCATE, no ownership (so future RLS policies apply to it).
--
-- Idempotent: safe to run again after every migration (new tables are also covered by the default privileges below,
-- as long as the migrations run as owner_role).
--
-- Usage (prepared, NOT applied; docs/runbooks/db-app-role.md has the full steps):
--   psql -v ON_ERROR_STOP=1 -v owner_role=travelmap -v app_role=travelmap_app -v app_pw="$APP_RUNTIME_DB_PASSWORD" \
--        -d travelmap -f split-app-role.sql
-- ---------------------------------------------------------------------------
\set ON_ERROR_STOP on

SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'app_role', :'app_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_role') \gexec
SELECT format('ALTER ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT', :'app_role', :'app_pw') \gexec

-- Nobody but the owner creates objects in public (PostgreSQL < 15 still grants CREATE to PUBLIC by default).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'app_role') \gexec
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'app_role') \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', :'app_role') \gexec
SELECT format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO %I', :'app_role') \gexec
SELECT format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO %I', :'app_role') \gexec

-- The preflight check reads the migration ledger; read only.
SELECT format('GRANT USAGE ON SCHEMA drizzle TO %I', :'app_role')
 WHERE EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') \gexec
SELECT format('GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO %I', :'app_role')
 WHERE EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') \gexec

-- Objects the owner creates later (the next migrations) get the same grants without running this again.
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', :'owner_role', :'app_role') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I', :'owner_role', :'app_role') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO %I', :'owner_role', :'app_role') \gexec

-- The same session limits as the pool sets (DB-06), so a psql session as the app role or the Neon driver get them too.
SELECT format('ALTER ROLE %I SET statement_timeout = %L', :'app_role', '15s') \gexec
SELECT format('ALTER ROLE %I SET lock_timeout = %L', :'app_role', '5s') \gexec
SELECT format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', :'app_role', '15s') \gexec
