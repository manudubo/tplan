-- Experiment (audit 2026-12-12, innovation programme): row-level security on ONE per-user table.
-- LOCAL PROOF ONLY. This is not a migration: drizzle-kit never reads this folder, and nothing deploys it.
-- The card is docs/design/innovacion/rls.md; rls-idempotency-keys.test.ts applies it inside a throwaway
-- schema and a transaction that is rolled back.
--
-- Why idempotency_keys: one owner column (user_id), never shared between users (unlike trips and their
-- collaborators), and every request-path query already filters by user_id (db/queries/idempotency.ts), so
-- the policy is pure defence in depth and needs no join.
--
-- The table name is unqualified on purpose: the caller sets search_path to the schema to protect.
-- The request identity is the custom setting app.user_id, set per transaction with
--   SELECT set_config('app.user_id', '<id>', true)   -- same as SET LOCAL
-- Unset or empty means no rows (fail closed): current_setting(..., true) gives NULL or '' and NULL never matches.

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
-- The owner of a table skips its policies unless they are forced (the backend still connects as the owner today).
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS idempotency_keys_own_rows ON idempotency_keys;
CREATE POLICY idempotency_keys_own_rows ON idempotency_keys
  FOR ALL
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::integer)
  WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::integer);
