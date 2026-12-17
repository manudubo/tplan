-- PostGIS for places (docs/design/roadmap/07-postgis-lugares.md): "places within X km of the hotel, nearest first" in
-- the database. Safe on a server WITHOUT PostGIS (postgres:16-alpine): there this migration only creates the function
-- below and records itself; nothing else changes and nothing fails.
--   tplan_postgis_apply() : idempotent, callable at any time. When the postgis extension is installed (in any schema)
--                           it adds one GiST expression index on activities' points; when it is only available it tries
--                           to install it in schema "postgis" (a superuser can, the app's owner role cannot: then it
--                           answers needs_superuser and changes nothing); when it is not available it answers
--                           unavailable. It never raises: any other error is a warning and the answer failed:<sqlstate>.
--   Why an expression index and not a generated geography column: the column would rewrite activities, and
--   moveActivityToDay answers RETURNING a.* straight to the client, so a new column would change that response. The
--   index adds nothing a query can see; the nearby query (db/queries/nearby.ts) repeats the indexed expression.
-- After the image switch the drizzle journal already lists 0042, so the migrator never runs it again: the runbook
-- (docs/security/upgrade-postgres-18-postgis.md) installs the extension as the superuser and calls
-- tplan_postgis_apply() itself, and checks that it answers applied.
-- Forward-only and idempotent. schema.ts declares nothing here (the index exists only with PostGIS; the schema-drift
-- test leaves the names in POSTGIS_OPTIONAL_OBJECTS out on such a server).
CREATE OR REPLACE FUNCTION tplan_postgis_apply() RETURNS text
LANGUAGE plpgsql AS $fn$
DECLARE
  ext_schema text;
BEGIN
  SELECT n.nspname INTO ext_schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
   WHERE e.extname = 'postgis';
  IF ext_schema IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'postgis') THEN
      RETURN 'unavailable';
    END IF;
    BEGIN
      CREATE SCHEMA IF NOT EXISTS postgis;
      CREATE EXTENSION IF NOT EXISTS postgis SCHEMA postgis;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RETURN 'needs_superuser';
      WHEN OTHERS THEN
        RAISE WARNING 'tplan_postgis_apply: CREATE EXTENSION postgis failed (%): %', SQLSTATE, SQLERRM;
        RETURN 'failed:' || SQLSTATE;
    END;
    ext_schema := 'postgis';
  END IF;
  IF to_regclass('public.activities_geog_gist_idx') IS NULL THEN
    BEGIN
      EXECUTE format(
        'CREATE INDEX activities_geog_gist_idx ON public.activities USING gist '
        '((%1$I.geography(%1$I.st_setsrid(%1$I.st_makepoint(lng::double precision, lat::double precision), 4326)))) '
        'WHERE lat IS NOT NULL AND lng IS NOT NULL',
        ext_schema);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'tplan_postgis_apply: the GiST index was not created (%): %', SQLSTATE, SQLERRM;
      RETURN 'failed:' || SQLSTATE;
    END;
  END IF;
  RETURN 'applied';
END
$fn$;
--> statement-breakpoint
SELECT tplan_postgis_apply();
