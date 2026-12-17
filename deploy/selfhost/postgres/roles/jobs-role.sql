-- ---------------------------------------------------------------------------
-- The system role for background jobs once row-level security is on (roadmap ficha 06, migration 0041).
--
-- With DB_RLS_CONTEXT=true the backend's request handle (DATABASE_URL, travelmap_app) sees only the rows the
-- request's user may see. Some work has no user, or acts across users: the account sweeper (timer and CLI), the
-- idempotency sweep, account recovery, account deletion, orphan healing and the collaboration notices. That work goes
-- through DATABASE_URL_JOBS, a second login with BYPASSRLS:
--   jobs_role (travelmap_jobs)  read and write rows, call functions; BYPASSRLS; no DDL, no ownership, no superuser.
-- The purge scripts keep running as the postgres superuser, as today. Migrations keep running as travelmap (owner).
--
-- Only a superuser can grant BYPASSRLS, so this script runs as postgres, not as travelmap.
-- Idempotent: safe to run again after every migration.
--
-- Usage (prepared, NOT applied; docs/security/rls-runbook.md has the full steps):
--   psql -v ON_ERROR_STOP=1 -U postgres -v owner_role=travelmap -v jobs_role=travelmap_jobs \
--        -v jobs_pw="$APP_JOBS_DB_PASSWORD" -d travelmap -f jobs-role.sql
-- ---------------------------------------------------------------------------
\set ON_ERROR_STOP on

SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'jobs_role', :'jobs_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'jobs_role') \gexec
SELECT format('ALTER ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS NOINHERIT', :'jobs_role', :'jobs_pw') \gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'jobs_role') \gexec
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'jobs_role') \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', :'jobs_role') \gexec
SELECT format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO %I', :'jobs_role') \gexec
SELECT format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO %I', :'jobs_role') \gexec

SELECT format('GRANT USAGE ON SCHEMA drizzle TO %I', :'jobs_role')
 WHERE EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') \gexec
SELECT format('GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO %I', :'jobs_role')
 WHERE EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') \gexec

-- Tables the next migrations create get the same grants without running this again.
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', :'owner_role', :'jobs_role') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I', :'owner_role', :'jobs_role') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO %I', :'owner_role', :'jobs_role') \gexec

SELECT format('ALTER ROLE %I SET statement_timeout = %L', :'jobs_role', '60s') \gexec
SELECT format('ALTER ROLE %I SET lock_timeout = %L', :'jobs_role', '5s') \gexec
SELECT format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', :'jobs_role', '60s') \gexec
