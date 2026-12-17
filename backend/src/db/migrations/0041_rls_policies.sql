-- Row-level security policies for every table with per-user or per-trip data (roadmap ficha 06,
-- docs/design/roadmap/06-rls-por-tabla.md; runbook docs/security/rls-runbook.md).
--
-- SHIPS DISABLED. This migration creates the helper functions and the policies, and leaves ROW LEVEL SECURITY OFF on
-- every table, so it changes nothing for any role: a policy is inert until its table is ENABLEd. Turning it on is an
-- owner action, table by table, with deploy/selfhost/scripts/rls.sh (dry run by default), after the backend runs as
-- the non-owner role travelmap_app (docs/security/db-app-role.md) with DB_RLS_CONTEXT=true.
--
-- Why not ENABLE here with FORCE off: ENABLE is a no-op only while the backend connects as the table owner or a
-- superuser. If the owner already split the role (travelmap_app), ENABLE would apply at once, before the backend sends
-- the request identity, and every read would come back empty. Leaving it off is safe whatever role the backend uses.
--
-- FORCE is never used: the owner (travelmap, the migrate service) and the SECURITY DEFINER helpers below must bypass the
-- policies. The helpers read trips and trip_collaborators to compute the caller's trips; under FORCE they would hit the
-- policies themselves and recurse. The app role is not the owner, so the policies apply to it without FORCE.
--
-- Identity: the backend sets per request, on the connection that serves it (backend/src/db/rls.ts):
--   app.user_id    users.id of the signed-in caller (after provisioning)
--   app.auth_sub   the verified token's subject, before the users row is known (provisioning reads and creates it)
--   app.share_slug the public share slug of GET /api/public/trips/:slug
--   app.feed_token the calendar feed token of GET /api/calendar/:token.ics
-- Unset or empty (or malformed) means NULL, and NULL matches nothing: a missing setting is zero rows, never all rows.
-- The settings are a guard against a forgotten WHERE in the app, not against SQL injection: injected SQL could call
-- set_config itself. Background jobs and the privileged flows (account recovery, deletion, orphan healing, the
-- notification claims) use DATABASE_URL_JOBS, a BYPASSRLS role (deploy/selfhost/postgres/roles/jobs-role.sql).
--
-- Every helper that reads a table is SECURITY DEFINER, owned by the migration role, STABLE (it sees the snapshot of the
-- statement that calls it: inside an UPDATE it sees the row before the change) and pins search_path. Policies call
-- the set helpers wrapped in a scalar subquery, (SELECT app_rls.x()), so Postgres evaluates them once per statement
-- (an InitPlan) and not once per row.
--
-- Forward-only and idempotent (CREATE OR REPLACE, DROP POLICY IF EXISTS). Rollback: nothing to do while RLS is off;
-- after enabling, scripts/rls.sh disable <table>|all.

CREATE SCHEMA IF NOT EXISTS app_rls;--> statement-breakpoint
GRANT USAGE ON SCHEMA app_rls TO PUBLIC;--> statement-breakpoint

-- --------------------------------------------------------------------------------------------------------------------
-- Settings (no table access, not SECURITY DEFINER)
-- --------------------------------------------------------------------------------------------------------------------
-- Plain SQL with schema-qualified built-ins and no SET clause, so the planner inlines them into the callers.
CREATE OR REPLACE FUNCTION app_rls.uid() RETURNS integer
  LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN pg_catalog.current_setting('app.user_id', true) OPERATOR(pg_catalog.~) '^[1-9][0-9]{0,8}$'
              THEN pg_catalog.current_setting('app.user_id', true)::pg_catalog.int4 END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_rls.auth_sub() RETURNS text
  LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN pg_catalog.length(pg_catalog.current_setting('app.auth_sub', true)) OPERATOR(pg_catalog.>=) 1
               AND pg_catalog.length(pg_catalog.current_setting('app.auth_sub', true)) OPERATOR(pg_catalog.<=) 255
              THEN pg_catalog.current_setting('app.auth_sub', true) END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_rls.share_slug() RETURNS uuid
  LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN pg_catalog.current_setting('app.share_slug', true)
                   OPERATOR(pg_catalog.~*) '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN pg_catalog.current_setting('app.share_slug', true)::pg_catalog.uuid END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_rls.feed_token() RETURNS text
  LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN pg_catalog.current_setting('app.feed_token', true) OPERATOR(pg_catalog.~) '^[A-Za-z0-9_-]{43}$'
              THEN pg_catalog.current_setting('app.feed_token', true) END
$$;--> statement-breakpoint

-- --------------------------------------------------------------------------------------------------------------------
-- Trip sets of the caller (SECURITY DEFINER: they read trips and trip_collaborators past the policies). PL/pgSQL
-- keeps the body's plan for the whole connection; a SQL function that cannot be inlined is planned on every call.
-- --------------------------------------------------------------------------------------------------------------------
-- Owner of the trip.
CREATE OR REPLACE FUNCTION app_rls.owned_trip_ids() RETURNS integer[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT coalesce(array_agg(t.id), '{}') FROM trips t WHERE t.user_id = app_rls.uid()
  );
END
$$;--> statement-breakpoint
-- Owner or accepted collaborator, any role (the app's 'read').
CREATE OR REPLACE FUNCTION app_rls.member_trip_ids() RETURNS integer[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT coalesce(array_agg(x.id), '{}') FROM (
      SELECT t.id FROM trips t WHERE t.user_id = app_rls.uid()
      UNION
      SELECT c.trip_id FROM trip_collaborators c WHERE c.user_id = app_rls.uid() AND c.status = 'accepted'
    ) x
  );
END
$$;--> statement-breakpoint
-- Owner or accepted editor (the app's 'edit_content').
CREATE OR REPLACE FUNCTION app_rls.writer_trip_ids() RETURNS integer[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT coalesce(array_agg(x.id), '{}') FROM (
      SELECT t.id FROM trips t WHERE t.user_id = app_rls.uid()
      UNION
      SELECT c.trip_id FROM trip_collaborators c
       WHERE c.user_id = app_rls.uid() AND c.status = 'accepted' AND c.role = 'editor'
    ) x
  );
END
$$;--> statement-breakpoint
-- Owner, or the recipient of an ownership offer: accepting it (transfers.ts, one statement) moves the trip and rewrites
-- its member rows and calendar feed while the snapshot still shows the old owner.
CREATE OR REPLACE FUNCTION app_rls.manager_trip_ids() RETURNS integer[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT coalesce(array_agg(x.id), '{}') FROM (
      SELECT t.id FROM trips t WHERE t.user_id = app_rls.uid()
      UNION
      SELECT x.trip_id FROM trip_transfers x WHERE x.to_user_id = app_rls.uid()
    ) x
  );
END
$$;--> statement-breakpoint
-- The trip a public share slug opens (only while it is public).
CREATE OR REPLACE FUNCTION app_rls.shared_trip_ids() RETURNS integer[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT coalesce(array_agg(t.id), '{}') FROM trips t WHERE t.is_public AND t.public_slug = app_rls.share_slug()
  );
END
$$;--> statement-breakpoint
-- The trip a calendar feed token opens.
CREATE OR REPLACE FUNCTION app_rls.feed_trip_ids() RETURNS integer[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT coalesce(array_agg(f.trip_id), '{}') FROM trip_calendar_feeds f WHERE f.token = app_rls.feed_token()
  );
END
$$;--> statement-breakpoint
-- The plan of a trip (stops, hotels, days, places, legs): members, the public page and the calendar feed. One
-- statement each, no nested SECURITY DEFINER calls: every call pays a search_path switch.
CREATE OR REPLACE FUNCTION app_rls.plan_trip_ids() RETURNS integer[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT coalesce(array_agg(x.id), '{}') FROM (
      SELECT t.id FROM trips t WHERE t.user_id = app_rls.uid()
      UNION
      SELECT c.trip_id FROM trip_collaborators c WHERE c.user_id = app_rls.uid() AND c.status = 'accepted'
      UNION
      SELECT t.id FROM trips t WHERE t.is_public AND t.public_slug = app_rls.share_slug()
      UNION
      SELECT f.trip_id FROM trip_calendar_feeds f WHERE f.token = app_rls.feed_token()
    ) x
  );
END
$$;--> statement-breakpoint
-- The trip row itself: the plan, plus trips the caller is invited to or offered (their names show in the inbox).
CREATE OR REPLACE FUNCTION app_rls.visible_trip_ids() RETURNS integer[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT coalesce(array_agg(x.id), '{}') FROM (
      SELECT t.id FROM trips t WHERE t.user_id = app_rls.uid()
      UNION
      SELECT c.trip_id FROM trip_collaborators c WHERE c.user_id = app_rls.uid() AND c.status IN ('accepted', 'pending')
      UNION
      SELECT t.id FROM trips t WHERE t.is_public AND t.public_slug = app_rls.share_slug()
      UNION
      SELECT f.trip_id FROM trip_calendar_feeds f WHERE f.token = app_rls.feed_token()
      UNION
      SELECT x.trip_id FROM trip_transfers x WHERE x.to_user_id = app_rls.uid()
    ) x
  );
END
$$;--> statement-breakpoint

-- --------------------------------------------------------------------------------------------------------------------
-- Row facts read with the statement's snapshot (the row before an UPDATE changes it)
-- --------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_rls.trip_owner(p_trip integer) RETURNS integer
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT t.user_id FROM trips t WHERE t.id = p_trip
  );
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_rls.collaborator_role(p_id integer) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT c.role FROM trip_collaborators c WHERE c.id = p_id
  );
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_rls.collaborator_trip(p_id integer) RETURNS integer
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT c.trip_id FROM trip_collaborators c WHERE c.id = p_id
  );
END
$$;--> statement-breakpoint
-- The caller's address as pending_email_invitations stores it (lower, trimmed).
CREATE OR REPLACE FUNCTION app_rls.my_email() RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT lower(btrim(u.email)) FROM users u WHERE u.id = app_rls.uid() AND u.email <> ''
  );
END
$$;--> statement-breakpoint
-- A live invitation kept for the caller's address (V4-10): lets the invitee turn it into their pending member row.
CREATE OR REPLACE FUNCTION app_rls.email_invited(p_trip integer, p_by integer) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN (
    SELECT EXISTS (SELECT 1 FROM pending_email_invitations p
                    WHERE p.trip_id = p_trip AND p.invited_by = p_by AND p.email = app_rls.my_email() AND p.expires_at > now())
  );
END
$$;--> statement-breakpoint

-- --------------------------------------------------------------------------------------------------------------------
-- Policies. Names start with rls_ (scripts/rls.sh lists the protected tables from them). One per command.
-- --------------------------------------------------------------------------------------------------------------------
-- users: identity table. Provisioning reads and creates the row by the token's subject before users.id is known. Any
-- identified caller reads user rows (invitations look people up by address in SQL, member lists show names); writes
-- only to their own row. No identity: no rows.
DROP POLICY IF EXISTS rls_users_select ON users;--> statement-breakpoint
CREATE POLICY rls_users_select ON users FOR SELECT
  USING ((SELECT app_rls.uid()) IS NOT NULL OR keycloak_id = (SELECT app_rls.auth_sub()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_users_insert ON users;--> statement-breakpoint
CREATE POLICY rls_users_insert ON users FOR INSERT
  WITH CHECK (keycloak_id = (SELECT app_rls.auth_sub()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_users_update ON users;--> statement-breakpoint
CREATE POLICY rls_users_update ON users FOR UPDATE
  USING (id = (SELECT app_rls.uid()) OR keycloak_id = (SELECT app_rls.auth_sub()))
  WITH CHECK (id = (SELECT app_rls.uid()) OR keycloak_id = (SELECT app_rls.auth_sub()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_users_delete ON users;--> statement-breakpoint
CREATE POLICY rls_users_delete ON users FOR DELETE
  USING (id = (SELECT app_rls.uid()));--> statement-breakpoint

-- trips: read by members, the public page, the feed, invitees and offer recipients; created by the caller for
-- themselves; changed by the owner and editors (editors take the trip's write lock, SELECT ... FOR NO KEY UPDATE,
-- which needs the UPDATE policy) without moving the owner; moved only by the recipient of an offer; deleted by the owner.
DROP POLICY IF EXISTS rls_trips_select ON trips;--> statement-breakpoint
CREATE POLICY rls_trips_select ON trips FOR SELECT
  USING (user_id = (SELECT app_rls.uid()) OR id = ANY ((SELECT app_rls.visible_trip_ids())::integer[]));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trips_insert ON trips;--> statement-breakpoint
CREATE POLICY rls_trips_insert ON trips FOR INSERT
  WITH CHECK (user_id = (SELECT app_rls.uid()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trips_update ON trips;--> statement-breakpoint
CREATE POLICY rls_trips_update ON trips FOR UPDATE
  USING (id = ANY ((SELECT app_rls.writer_trip_ids())::integer[]) OR id = ANY ((SELECT app_rls.manager_trip_ids())::integer[]))
  WITH CHECK ((id = ANY ((SELECT app_rls.writer_trip_ids())::integer[]) AND user_id = app_rls.trip_owner(id))
              OR (id = ANY ((SELECT app_rls.manager_trip_ids())::integer[]) AND user_id = (SELECT app_rls.uid())));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trips_delete ON trips;--> statement-breakpoint
CREATE POLICY rls_trips_delete ON trips FOR DELETE
  USING (user_id = (SELECT app_rls.uid()));--> statement-breakpoint

-- trip_covers: shown to members and on the public page; uploaded and removed by the owner ('edit_trip').
DROP POLICY IF EXISTS rls_trip_covers_select ON trip_covers;--> statement-breakpoint
CREATE POLICY rls_trip_covers_select ON trip_covers FOR SELECT
  USING (trip_id = ANY ((SELECT app_rls.member_trip_ids() || app_rls.shared_trip_ids())::integer[]));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_covers_insert ON trip_covers;--> statement-breakpoint
CREATE POLICY rls_trip_covers_insert ON trip_covers FOR INSERT
  WITH CHECK (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_covers_update ON trip_covers;--> statement-breakpoint
CREATE POLICY rls_trip_covers_update ON trip_covers FOR UPDATE
  USING (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]))
  WITH CHECK (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_covers_delete ON trip_covers;--> statement-breakpoint
CREATE POLICY rls_trip_covers_delete ON trip_covers FOR DELETE
  USING (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]));--> statement-breakpoint

-- trip_collaborators: a person sees their own rows, the rows they sent and the members of their trips. Only the owner
-- (or an offer's recipient, see manager_trip_ids) adds, changes or removes members. The member themselves may accept,
-- take the row lock and leave, but never change their role or trip. An invitee turns an invitation kept for their
-- address into their own pending row.
DROP POLICY IF EXISTS rls_trip_collaborators_select ON trip_collaborators;--> statement-breakpoint
CREATE POLICY rls_trip_collaborators_select ON trip_collaborators FOR SELECT
  USING (user_id = (SELECT app_rls.uid()) OR invited_by = (SELECT app_rls.uid())
         OR trip_id = ANY ((SELECT app_rls.member_trip_ids() || app_rls.manager_trip_ids())::integer[]));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_collaborators_insert ON trip_collaborators;--> statement-breakpoint
CREATE POLICY rls_trip_collaborators_insert ON trip_collaborators FOR INSERT
  WITH CHECK ((trip_id = ANY ((SELECT app_rls.manager_trip_ids())::integer[]) AND invited_by = (SELECT app_rls.uid()))
              OR (user_id = (SELECT app_rls.uid()) AND status = 'pending' AND app_rls.email_invited(trip_id, invited_by)));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_collaborators_update ON trip_collaborators;--> statement-breakpoint
CREATE POLICY rls_trip_collaborators_update ON trip_collaborators FOR UPDATE
  USING (trip_id = ANY ((SELECT app_rls.manager_trip_ids())::integer[]) OR user_id = (SELECT app_rls.uid()))
  WITH CHECK (trip_id = ANY ((SELECT app_rls.manager_trip_ids())::integer[])
              OR (user_id = (SELECT app_rls.uid()) AND role = app_rls.collaborator_role(id)
                  AND trip_id = app_rls.collaborator_trip(id)));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_collaborators_delete ON trip_collaborators;--> statement-breakpoint
CREATE POLICY rls_trip_collaborators_delete ON trip_collaborators FOR DELETE
  USING (trip_id = ANY ((SELECT app_rls.manager_trip_ids())::integer[]) OR user_id = (SELECT app_rls.uid()));--> statement-breakpoint

-- pending_email_invitations (V4-10): the owner who sent them, and the person whose address they name (to claim them).
DROP POLICY IF EXISTS rls_pending_email_invitations_select ON pending_email_invitations;--> statement-breakpoint
CREATE POLICY rls_pending_email_invitations_select ON pending_email_invitations FOR SELECT
  USING (invited_by = (SELECT app_rls.uid()) OR trip_id = ANY ((SELECT app_rls.manager_trip_ids())::integer[])
         OR email = (SELECT app_rls.my_email()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_pending_email_invitations_insert ON pending_email_invitations;--> statement-breakpoint
CREATE POLICY rls_pending_email_invitations_insert ON pending_email_invitations FOR INSERT
  WITH CHECK (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]) AND invited_by = (SELECT app_rls.uid()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_pending_email_invitations_update ON pending_email_invitations;--> statement-breakpoint
CREATE POLICY rls_pending_email_invitations_update ON pending_email_invitations FOR UPDATE
  USING (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]))
  WITH CHECK (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]) AND invited_by = (SELECT app_rls.uid()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_pending_email_invitations_delete ON pending_email_invitations;--> statement-breakpoint
CREATE POLICY rls_pending_email_invitations_delete ON pending_email_invitations FOR DELETE
  USING (invited_by = (SELECT app_rls.uid()) OR trip_id = ANY ((SELECT app_rls.manager_trip_ids())::integer[])
         OR email = (SELECT app_rls.my_email()));--> statement-breakpoint

-- trip_transfers: the two people of the offer; only the owner makes one; either side ends it.
DROP POLICY IF EXISTS rls_trip_transfers_select ON trip_transfers;--> statement-breakpoint
CREATE POLICY rls_trip_transfers_select ON trip_transfers FOR SELECT
  USING (from_user_id = (SELECT app_rls.uid()) OR to_user_id = (SELECT app_rls.uid()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_transfers_insert ON trip_transfers;--> statement-breakpoint
CREATE POLICY rls_trip_transfers_insert ON trip_transfers FOR INSERT
  WITH CHECK (from_user_id = (SELECT app_rls.uid()) AND trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_transfers_update ON trip_transfers;--> statement-breakpoint
CREATE POLICY rls_trip_transfers_update ON trip_transfers FOR UPDATE
  USING (from_user_id = (SELECT app_rls.uid()))
  WITH CHECK (from_user_id = (SELECT app_rls.uid()) AND trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_transfers_delete ON trip_transfers;--> statement-breakpoint
CREATE POLICY rls_trip_transfers_delete ON trip_transfers FOR DELETE
  USING (from_user_id = (SELECT app_rls.uid()) OR to_user_id = (SELECT app_rls.uid()));--> statement-breakpoint

-- invitation_blocks: the person who set the block; the blocked person only sees it (the invite statement checks it).
DROP POLICY IF EXISTS rls_invitation_blocks_select ON invitation_blocks;--> statement-breakpoint
CREATE POLICY rls_invitation_blocks_select ON invitation_blocks FOR SELECT
  USING (user_id = (SELECT app_rls.uid()) OR blocked_user_id = (SELECT app_rls.uid()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_invitation_blocks_insert ON invitation_blocks;--> statement-breakpoint
CREATE POLICY rls_invitation_blocks_insert ON invitation_blocks FOR INSERT
  WITH CHECK (user_id = (SELECT app_rls.uid()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_invitation_blocks_update ON invitation_blocks;--> statement-breakpoint
CREATE POLICY rls_invitation_blocks_update ON invitation_blocks FOR UPDATE
  USING (user_id = (SELECT app_rls.uid())) WITH CHECK (user_id = (SELECT app_rls.uid()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_invitation_blocks_delete ON invitation_blocks;--> statement-breakpoint
CREATE POLICY rls_invitation_blocks_delete ON invitation_blocks FOR DELETE
  USING (user_id = (SELECT app_rls.uid()));--> statement-breakpoint

-- trip_calendar_feeds: the token is a secret, so only the owner reads the row (members do not); the feed request reads
-- and stamps its own row by token. An offer's recipient drops the feed when accepting.
DROP POLICY IF EXISTS rls_trip_calendar_feeds_select ON trip_calendar_feeds;--> statement-breakpoint
CREATE POLICY rls_trip_calendar_feeds_select ON trip_calendar_feeds FOR SELECT
  USING (trip_id = ANY ((SELECT app_rls.manager_trip_ids())::integer[]) OR token = (SELECT app_rls.feed_token()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_calendar_feeds_insert ON trip_calendar_feeds;--> statement-breakpoint
CREATE POLICY rls_trip_calendar_feeds_insert ON trip_calendar_feeds FOR INSERT
  WITH CHECK (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_calendar_feeds_update ON trip_calendar_feeds;--> statement-breakpoint
CREATE POLICY rls_trip_calendar_feeds_update ON trip_calendar_feeds FOR UPDATE
  USING (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]) OR token = (SELECT app_rls.feed_token()))
  WITH CHECK (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]) OR token = (SELECT app_rls.feed_token()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_trip_calendar_feeds_delete ON trip_calendar_feeds;--> statement-breakpoint
CREATE POLICY rls_trip_calendar_feeds_delete ON trip_calendar_feeds FOR DELETE
  USING (trip_id = ANY ((SELECT app_rls.manager_trip_ids())::integer[]));--> statement-breakpoint

-- The plan, keyed by trip: read through plan_trip_ids (members, public page, feed), written by owner and editors.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['destinations', 'transits'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || t || '_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (trip_id = ANY ((SELECT app_rls.plan_trip_ids())::integer[]))', 'rls_' || t || '_select', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[]))', 'rls_' || t || '_insert', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[])) WITH CHECK (trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[]))', 'rls_' || t || '_update', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || t || '_delete', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[]))', 'rls_' || t || '_delete', t);
  END LOOP;
END $$;--> statement-breakpoint

-- Members' working data, keyed by trip, not on the public page: read by members, written by owner and editors.
DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS rls_bank_places_select ON bank_places';
  EXECUTE 'CREATE POLICY rls_bank_places_select ON bank_places FOR SELECT USING (trip_id = ANY ((SELECT app_rls.member_trip_ids())::integer[]))';
  EXECUTE 'DROP POLICY IF EXISTS rls_bank_places_insert ON bank_places';
  EXECUTE 'CREATE POLICY rls_bank_places_insert ON bank_places FOR INSERT WITH CHECK (trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[]))';
  EXECUTE 'DROP POLICY IF EXISTS rls_bank_places_update ON bank_places';
  EXECUTE 'CREATE POLICY rls_bank_places_update ON bank_places FOR UPDATE USING (trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[])) WITH CHECK (trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[]))';
  EXECUTE 'DROP POLICY IF EXISTS rls_bank_places_delete ON bank_places';
  EXECUTE 'CREATE POLICY rls_bank_places_delete ON bank_places FOR DELETE USING (trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[]))';
END $$;--> statement-breakpoint

-- Owner-only data keyed by trip (the app's 'owner_data': the budget).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['trip_budgets', 'trip_expenses', 'trip_fx_rates'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || t || '_all', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[])) WITH CHECK (trip_id = ANY ((SELECT app_rls.owned_trip_ids())::integer[]))', 'rls_' || t || '_all', t);
  END LOOP;
END $$;--> statement-breakpoint

-- hotels and days hang from a stop, activities from a day, activity_authors from an activity. The subqueries go
-- through the parents' own policies, so a child is visible exactly when its stop is.
DO $$
DECLARE
  rel record;
BEGIN
  FOR rel IN SELECT * FROM (VALUES
    ('hotels', 'EXISTS (SELECT 1 FROM destinations d WHERE d.id = destination_id AND d.trip_id = ANY ((SELECT app_rls.%s())::integer[]))'),
    ('days', 'EXISTS (SELECT 1 FROM destinations d WHERE d.id = destination_id AND d.trip_id = ANY ((SELECT app_rls.%s())::integer[]))'),
    ('activities', 'EXISTS (SELECT 1 FROM days y JOIN destinations d ON d.id = y.destination_id WHERE y.id = day_id AND d.trip_id = ANY ((SELECT app_rls.%s())::integer[]))')
  ) AS v(tbl, expr) LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || rel.tbl || '_select', rel.tbl);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (' || format(rel.expr, 'plan_trip_ids') || ')', 'rls_' || rel.tbl || '_select', rel.tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || rel.tbl || '_insert', rel.tbl);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (' || format(rel.expr, 'writer_trip_ids') || ')', 'rls_' || rel.tbl || '_insert', rel.tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || rel.tbl || '_update', rel.tbl);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (' || format(rel.expr, 'writer_trip_ids') || ') WITH CHECK (' || format(rel.expr, 'writer_trip_ids') || ')', 'rls_' || rel.tbl || '_update', rel.tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || rel.tbl || '_delete', rel.tbl);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (' || format(rel.expr, 'writer_trip_ids') || ')', 'rls_' || rel.tbl || '_delete', rel.tbl);
  END LOOP;
END $$;--> statement-breakpoint

-- activity_authors ("added by", 0032): members read it; a writer records themselves as the author.
DROP POLICY IF EXISTS rls_activity_authors_select ON activity_authors;--> statement-breakpoint
CREATE POLICY rls_activity_authors_select ON activity_authors FOR SELECT
  USING (EXISTS (SELECT 1 FROM activities a JOIN days y ON y.id = a.day_id JOIN destinations d ON d.id = y.destination_id
                  WHERE a.id = activity_id AND d.trip_id = ANY ((SELECT app_rls.member_trip_ids())::integer[])));--> statement-breakpoint
DROP POLICY IF EXISTS rls_activity_authors_insert ON activity_authors;--> statement-breakpoint
CREATE POLICY rls_activity_authors_insert ON activity_authors FOR INSERT
  WITH CHECK (user_id = (SELECT app_rls.uid())
              AND EXISTS (SELECT 1 FROM activities a JOIN days y ON y.id = a.day_id JOIN destinations d ON d.id = y.destination_id
                           WHERE a.id = activity_id AND d.trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[])));--> statement-breakpoint
DROP POLICY IF EXISTS rls_activity_authors_update ON activity_authors;--> statement-breakpoint
CREATE POLICY rls_activity_authors_update ON activity_authors FOR UPDATE
  USING (user_id = (SELECT app_rls.uid())) WITH CHECK (user_id = (SELECT app_rls.uid()));--> statement-breakpoint
DROP POLICY IF EXISTS rls_activity_authors_delete ON activity_authors;--> statement-breakpoint
CREATE POLICY rls_activity_authors_delete ON activity_authors FOR DELETE
  USING (user_id = (SELECT app_rls.uid())
         OR EXISTS (SELECT 1 FROM activities a JOIN days y ON y.id = a.day_id JOIN destinations d ON d.id = y.destination_id
                     WHERE a.id = activity_id AND d.trip_id = ANY ((SELECT app_rls.writer_trip_ids())::integer[])));--> statement-breakpoint

-- One owner column, never shared: the caller's own rows only.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['idempotency_keys', 'credential_leases', 'email_otp_codes', 'agent_runs', 'agent_proposals'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'rls_' || t || '_all', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING (user_id = (SELECT app_rls.uid())) WITH CHECK (user_id = (SELECT app_rls.uid()))', 'rls_' || t || '_all', t);
  END LOOP;
END $$;
