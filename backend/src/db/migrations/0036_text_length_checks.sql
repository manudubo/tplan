-- SV-03 / BE-02 (audit 2026-12-12, annexes 07 and 12): free text and URLs had no upper bound, so one verified
-- account could store ~1 MB per request in trips.description and activities.notes and 100 KB URLs, which are then
-- copied into GET /trips/:id, the export, the ICS feed, the public view and every backup. The API now rejects
-- longer values (validation/schemas.ts TEXT_LIMITS); these CHECKs are the same numbers in the database, like
-- transits_notes_length_check (0018).
--
-- Existing rows are never rewritten or cut. Each constraint is added NOT VALID (enforced on every new INSERT and
-- UPDATE) and then VALIDATEd only when no stored row is over the limit, so the migration cannot fail on a database
-- that already holds a long value. To find such rows later:
--   SELECT id FROM trips WHERE char_length(description) > 5000;   -- and so on per column below
-- then shorten them by hand and run ALTER TABLE ... VALIDATE CONSTRAINT <name>.
-- Forward-only and idempotent: an older backend ignores the constraints, which is the rollback.
DO $$
DECLARE
  c record;
  over boolean;
BEGIN
  FOR c IN
    SELECT * FROM (VALUES
      ('trips',      'description',     'trips_description_length_check',      5000),
      ('trips',      'cover_image_url', 'trips_cover_image_url_length_check',  2048),
      ('activities', 'notes',           'activities_notes_length_check',       5000),
      ('activities', 'maps_url',        'activities_maps_url_length_check',    2048),
      ('hotels',     'url',             'hotels_url_length_check',             2048),
      ('users',      'avatar_url',      'users_avatar_url_length_check',       2048)
    ) AS t(tbl, col, name, max_len)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = c.name) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%I IS NULL OR char_length(%I) <= %s) NOT VALID',
                     c.tbl, c.name, c.col, c.col, c.max_len);
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE char_length(%I) > %s)', c.tbl, c.col, c.max_len) INTO over;
    IF over THEN
      RAISE NOTICE '%: some %.% values are longer than %, constraint left NOT VALID', c.name, c.tbl, c.col, c.max_len;
    ELSE
      EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', c.tbl, c.name);
    END IF;
  END LOOP;
END $$;
