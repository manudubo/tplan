import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../index';
import { tripTransfers } from '../schema';
import { INVITATION_TTL_DAYS } from './collaborators';

// ---------------------------------------------------------------------------
// Ownership transfer (COLLAB-02, docs/design/COLLABORATION.md section 13.3).
//
// The owner OFFERS a trip to one accepted, e-mail-verified member; the member ACCEPTS in "Shared with me". The offer is
// a row in trip_transfers (one per trip). Accepting is ONE SQL statement made of data-modifying CTEs, so it is atomic
// on every driver (the Neon HTTP driver has no interactive transactions): either the whole hand-over happens or none
// of it does.
// ---------------------------------------------------------------------------

export interface PendingTransfer {
  /** Display name of the person the trip is offered to. */
  to_name: string;
  /** The recipient's collaborator row, so the owner's panel can mark the right line. */
  collaborator_id: number | null;
  expires_at: Date;
  /** The offer ran out: it is shown as expired and can be made again. */
  expired: boolean;
}

/** The open offer on `tripId` (what the owner's people panel shows), or undefined. */
export async function getPendingTransfer(db: Db, tripId: number): Promise<PendingTransfer | undefined> {
  const { rows } = await db.execute<{ to_name: string; collaborator_id: number | null; expires_at: Date; expired: boolean }>(sql`
    SELECT u.name AS to_name,
           (SELECT c.id FROM trip_collaborators c WHERE c.trip_id = x.trip_id AND c.user_id = x.to_user_id LIMIT 1) AS collaborator_id,
           x.expires_at AS expires_at,
           (x.expires_at <= now()) AS expired
      FROM trip_transfers x
      JOIN trips t ON t.id = x.trip_id AND t.user_id = x.from_user_id
      JOIN users u ON u.id = x.to_user_id
     WHERE x.trip_id = ${tripId}::int`);
  return rows[0] as PendingTransfer | undefined;
}

/**
 * Offer the trip to the accepted member whose collaborator row is `collaboratorId`. Replaces an earlier offer on the
 * same trip (new recipient, new expiry). Undefined when that row is not an accepted member of THIS trip with a
 * verified address, or when `ownerId` does not own the trip: the owner then sees the same "not found" as for any
 * other collaborator id.
 */
export async function proposeTransfer(
  db: Db,
  args: { tripId: number; ownerId: number; collaboratorId: number },
): Promise<{ expires_at: Date } | undefined> {
  const { rows } = await db.execute<{ expires_at: Date }>(sql`
    INSERT INTO trip_transfers (trip_id, from_user_id, to_user_id, expires_at)
    SELECT c.trip_id, t.user_id, c.user_id, now() + make_interval(days => ${INVITATION_TTL_DAYS}::int)
      FROM trip_collaborators c
      JOIN trips t ON t.id = c.trip_id
      JOIN users u ON u.id = c.user_id
     WHERE c.id = ${args.collaboratorId}::int
       AND c.trip_id = ${args.tripId}::int
       AND c.status = 'accepted'
       AND t.user_id = ${args.ownerId}::int
       AND u.email_verified_at IS NOT NULL
       AND u.email <> ''
       AND u.deletion_state IS NULL
    ON CONFLICT (trip_id) DO UPDATE
      SET from_user_id = EXCLUDED.from_user_id,
          to_user_id   = EXCLUDED.to_user_id,
          created_at   = now(),
          expires_at   = EXCLUDED.expires_at
    RETURNING expires_at`);
  return rows[0];
}

/** The owner withdraws the offer. Idempotent: true when one was removed. */
export async function cancelTransfer(db: Db, tripId: number, ownerId: number): Promise<boolean> {
  const rows = await db
    .delete(tripTransfers)
    .where(and(eq(tripTransfers.trip_id, tripId), eq(tripTransfers.from_user_id, ownerId)))
    .returning();
  return rows.length > 0;
}

export type IncomingTransfer = {
  trip_id: number;
  trip_name: string;
  /** Display name of the current owner, never an e-mail. */
  from_name: string;
  expires_at: Date;
};

/**
 * Offers waiting for `userId`: live, still made by the trip's current owner, and the caller is still an accepted
 * member. Visible only to the recipient.
 */
export async function listIncomingTransfers(db: Db, userId: number): Promise<IncomingTransfer[]> {
  const { rows } = await db.execute<IncomingTransfer>(sql`
    SELECT x.trip_id AS trip_id, t.name AS trip_name, o.name AS from_name, x.expires_at AS expires_at
      FROM trip_transfers x
      JOIN trips t ON t.id = x.trip_id AND t.user_id = x.from_user_id
      JOIN users o ON o.id = x.from_user_id
      JOIN trip_collaborators c ON c.trip_id = x.trip_id AND c.user_id = x.to_user_id AND c.status = 'accepted'
     WHERE x.to_user_id = ${userId}::int
       AND x.expires_at > now()
     ORDER BY x.created_at DESC`);
  return rows as IncomingTransfer[];
}

/** The recipient says no. Scoped to the caller's own offer. */
export async function declineTransfer(db: Db, tripId: number, userId: number): Promise<boolean> {
  const rows = await db
    .delete(tripTransfers)
    .where(and(eq(tripTransfers.trip_id, tripId), eq(tripTransfers.to_user_id, userId)))
    .returning();
  return rows.length > 0;
}

/** True when the caller has an offer on `tripId` whose time ran out (lets the route say 410 instead of 404). */
export async function isOwnTransferExpired(db: Db, tripId: number, userId: number): Promise<boolean> {
  const [row] = await db
    .select({ trip_id: tripTransfers.trip_id })
    .from(tripTransfers)
    .where(and(eq(tripTransfers.trip_id, tripId), eq(tripTransfers.to_user_id, userId), sql`${tripTransfers.expires_at} <= now()`))
    .limit(1);
  return row !== undefined;
}

/**
 * Accept the offer on `tripId` as `userId`. ONE statement; every part below is gated on the trip really having moved
 * (the `moved` CTE), so a concurrent change can never leave half of it done:
 *
 *   offer         consume the offer, only if it is still good: not expired, made by the trip's CURRENT owner, the
 *                 caller is still an accepted member with a verified address and not in a deletion
 *   moved         trips.user_id := the caller; the public link goes private with a NEW slug (the old URL is dead and
 *                 the new owner publishes on purpose)
 *   recipient_row the caller's membership row goes (an owner has no row)
 *   previous      the former owner becomes an accepted EDITOR, "invited" by the new owner
 *   pending       invitations still open on the trip are withdrawn (nobody joins under an owner they did not choose)
 *   reassigned    members invited by the former owner are now invited_by the new owner, so deleting the former
 *                 owner's account later (invited_by cascades) cannot remove them from the trip
 *   feed          the calendar subscription link is switched off and its token deleted
 *   links         the invite links of the trip (0040) are deleted: they were the former owner's offer
 *
 * Budget, expenses, rates and booking references hang off trip_id, so they stay with the trip: the new owner has
 * them, the former owner no longer does (owner-only data). Returns false when nothing moved.
 */
export async function acceptTransfer(db: Db, tripId: number, userId: number): Promise<boolean> {
  const { rows } = await db.execute<{ moved: number }>(sql`
    WITH offer AS (
      DELETE FROM trip_transfers x
            USING trips t, trip_collaborators c, users me
       WHERE x.trip_id = ${tripId}::int
         AND x.to_user_id = ${userId}::int
         AND x.expires_at > now()
         AND t.id = x.trip_id AND t.user_id = x.from_user_id
         AND c.trip_id = x.trip_id AND c.user_id = x.to_user_id AND c.status = 'accepted'
         AND me.id = x.to_user_id AND me.email_verified_at IS NOT NULL AND me.deletion_state IS NULL
      RETURNING x.trip_id AS trip_id, x.from_user_id AS from_id, x.to_user_id AS to_id
    ), moved AS (
      UPDATE trips
         SET user_id = o.to_id, is_public = false, public_slug = gen_random_uuid(), updated_at = now()
        FROM offer o
       WHERE trips.id = o.trip_id AND trips.user_id = o.from_id
      RETURNING trips.id AS trip_id, o.from_id AS from_id, o.to_id AS to_id
    ), recipient_row AS (
      DELETE FROM trip_collaborators c
            USING moved m
       WHERE c.trip_id = m.trip_id AND c.user_id = m.to_id AND c.status = 'accepted'
      RETURNING c.id
    ), previous AS (
      INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at)
      SELECT m.trip_id, m.from_id, 'editor', 'accepted', m.to_id, now() FROM moved m
      ON CONFLICT (trip_id, user_id) DO NOTHING
      RETURNING id
    ), pending AS (
      DELETE FROM trip_collaborators c
            USING moved m
       WHERE c.trip_id = m.trip_id AND c.status = 'pending'
      RETURNING c.id
    ), reassigned AS (
      UPDATE trip_collaborators c
         SET invited_by = m.to_id
        FROM moved m
       WHERE c.trip_id = m.trip_id AND c.status = 'accepted' AND c.invited_by = m.from_id AND c.user_id <> m.to_id
      RETURNING c.id
    ), feed AS (
      DELETE FROM trip_calendar_feeds f
            USING moved m
       WHERE f.trip_id = m.trip_id
      RETURNING f.trip_id
    ), links AS (
      DELETE FROM trip_invite_links l
            USING moved m
       WHERE l.trip_id = m.trip_id
      RETURNING l.id
    )
    SELECT (SELECT count(*) FROM moved)::int AS moved`);
  return (rows[0]?.moved ?? 0) === 1;
}
