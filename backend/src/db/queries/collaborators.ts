import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../index';
import { pendingEmailInvitations, tripCollaborators, trips, users } from '../schema';
import type { CollaboratorRole } from './access';
import { storeEmailInvitation } from './email-invitations';
import { nameForOthers } from '../../auth/display-name';

// ---------------------------------------------------------------------------
// Collaborators (COLLAB-01). Authorization for the trip itself lives in ownership.ts / access.ts; these
// are the queries behind the invitation and membership routes. Every write is scoped by the id of the
// person allowed to make it (the trip for the owner's actions, user_id for the invitee's), so a wrong id
// changes nothing instead of changing somebody else's row.
// ---------------------------------------------------------------------------

/** Ceilings that keep one owner from turning invitations into spam. */
export const COLLABORATOR_LIMITS = {
  /** Members plus pending invitations on one trip. */
  perTrip: 10,
  /** Pending invitations an owner has outstanding across all trips. */
  pendingPerOwner: 20,
} as const;

/**
 * How long a pending invitation (and, in the transfer slice, an ownership offer) stays answerable. A constant,
 * not a setting: the owner can always Resend, and a longer default only keeps stale invitations around
 * (docs/design/COLLABORATION.md section 13.1). The same 14 days are in migration 0025's backfill.
 */
export const INVITATION_TTL_DAYS = 14;

/** SQL for "the new expiry": one place for the constant. */
const newExpiry = sql`now() + make_interval(days => ${INVITATION_TTL_DAYS}::int)`;

/** A pending invitation that can still be answered. NULL counts as expired (fail closed). */
const livePending = sql`${tripCollaborators.status} = 'pending' and ${tripCollaborators.expires_at} > now()`;

export type LimitReached = 'trip_members' | 'pending_invitations';

/** The ceiling named by `limit`, sent with the 409 as `maximum` so the owner is told the number. */
export function limitMaximum(limit: LimitReached): number {
  return limit === 'trip_members' ? COLLABORATOR_LIMITS.perTrip : COLLABORATOR_LIMITS.pendingPerOwner;
}

/**
 * First key of the per-owner pg_advisory_xact_lock(namespace, owner_id) taken before the ceilings are counted. 7001 is
 * the OTP issue lock (otp.ts), 7002 the trip date lock (migration 0008).
 */
export const OWNER_INVITE_LOCK_NAMESPACE = 7003;

/**
 * Which ceiling (if any) stops the owner from sending one more invitation for `tripId`. Rows on the trip
 * (members, live and expired invitations) count toward the per-trip ceiling until removed or resent; only
 * LIVE pending invitations count toward the owner-wide one, so a pile of expired ones never blocks inviting.
 * `renewing` is a Resend of a row that is already on the trip: the per-trip ceiling does not apply to it.
 */
export async function invitationLimitReached(
  db: Db,
  tripId: number,
  ownerId: number,
  opts: { renewing?: boolean } = {},
): Promise<LimitReached | null> {
  // The owner-wide ceiling spans trips, so the trip's write lock alone does not serialize it: two invitations on two
  // trips would each count the owner's last free place. Inside a transaction (the route runs this under
  // withTripWriteLock) this lock is held until commit, so the second one waits and counts the first. Order is always
  // trip row first, then this lock, and nothing takes a trip lock while holding it, so it cannot deadlock. Outside a
  // transaction (Neon HTTP) it is taken and released by its own statement: the documented window of that driver.
  await db.execute(sql`SELECT pg_advisory_xact_lock(${OWNER_INVITE_LOCK_NAMESPACE}::int, ${ownerId}::int)`);
  const [row] = await db
    .select({
      onTrip: sql<number>`count(*) filter (where ${tripCollaborators.trip_id} = ${tripId})::int`,
      pending: sql<number>`count(*) filter (where ${tripCollaborators.invited_by} = ${ownerId} and ${livePending})::int`,
    })
    .from(tripCollaborators)
    .where(
      sql`${tripCollaborators.trip_id} = ${tripId} or (${tripCollaborators.invited_by} = ${ownerId} and ${tripCollaborators.status} = 'pending')`,
    );
  // Invitations stored for addresses without a verified account (V4-10) count like pending ones: the ceilings are
  // about the owner's list, and must not be bypassed by inviting people who have not signed up.
  const [stored] = await db
    .select({
      onTrip: sql<number>`count(*) filter (where ${pendingEmailInvitations.trip_id} = ${tripId})::int`,
      pending: sql<number>`count(*) filter (where ${pendingEmailInvitations.expires_at} > now())::int`,
    })
    .from(pendingEmailInvitations)
    .where(sql`${pendingEmailInvitations.invited_by} = ${ownerId}`);
  if (!opts.renewing && (row?.onTrip ?? 0) + (stored?.onTrip ?? 0) >= COLLABORATOR_LIMITS.perTrip) return 'trip_members';
  if ((row?.pending ?? 0) + (stored?.pending ?? 0) >= COLLABORATOR_LIMITS.pendingPerOwner) return 'pending_invitations';
  return null;
}

/**
 * Invite the registered, e-mail-verified account that owns `email` to `tripId`.
 *
 * ONE statement whether or not the address matches anything: an unknown or unverified address, the
 * owner's own address, and an existing invitation or membership all insert zero rows, and the caller
 * answers the same thing in every case (the form must not be an account-existence oracle). A duplicate
 * never changes the existing row's role or status (use updateCollaboratorRole for that). Returns what may produce an
 * invitation e-mail, for the route to decide in the background (the owner's answer never depends on it):
 *   member         the collaborator row that was created or renewed (the COLLAB-02 notice);
 *   pending_member a live pending row that already existed (re-invite: mailed again only with INVITE_EMAIL_ENABLED);
 *   address        the stored invitation of an address with no verified account (0040, only with INVITE_EMAIL_ENABLED);
 *   none           nothing to mail (an accepted member, a block, the owner's own address).
 */
export async function inviteByEmail(
  db: Db,
  args: { tripId: number; ownerId: number; email: string; role: CollaboratorRole },
): Promise<InviteOutcome> {
  const email = args.email.trim().toLowerCase();
  // An EXPIRED pending invitation for the same person is renewed (same as Resend: role and person unchanged);
  // a live one, an accepted member and everything else insert and change nothing.
  const { rows } = await db.execute<{ id: number }>(sql`
    INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, expires_at)
    SELECT ${args.tripId}::int, u.id, ${args.role}, ${args.ownerId}::int, ${newExpiry}
      FROM users u
     WHERE lower(u.email) = ${email}
       AND u.email <> ''
       AND u.email_verified_at IS NOT NULL
       AND u.id <> ${args.ownerId}::int
       -- "Stop inviting me" (0026): in the same statement as the account checks above, so a blocked invitation
       -- is a row that is not inserted, indistinguishable for the owner from an address with no account.
       AND NOT u.block_all_invitations
       AND NOT EXISTS (SELECT 1 FROM invitation_blocks ib WHERE ib.user_id = u.id AND ib.blocked_user_id = ${args.ownerId}::int)
    ON CONFLICT (trip_id, user_id) DO UPDATE SET expires_at = EXCLUDED.expires_at
      WHERE trip_collaborators.status = 'pending'
        AND (trip_collaborators.expires_at IS NULL OR trip_collaborators.expires_at <= now())
    RETURNING id`);
  // No verified account owns the address (and it is not the owner's): keep the invitation for the moment the address
  // proves itself (V4-10). Same answer to the owner, and never an e-mail to the address.
  if (rows[0]) {
    await db.execute(sql`DELETE FROM pending_email_invitations WHERE trip_id = ${args.tripId}::int AND email = ${email}`);
    return { kind: 'member', id: rows[0].id };
  }
  // Re-invite of a live pending invitation of a verified account: nothing changes in the row.
  const { rows: live } = await db.execute<{ id: number }>(sql`
    SELECT c.id FROM trip_collaborators c JOIN users u ON u.id = c.user_id
     WHERE c.trip_id = ${args.tripId}::int AND lower(u.email) = ${email} AND u.email <> '' AND u.email_verified_at IS NOT NULL
       AND c.invited_by = ${args.ownerId}::int AND c.status = 'pending' AND c.expires_at > now()
     LIMIT 1`);
  if (live[0]) return { kind: 'pending_member', id: live[0].id };
  const stored = await storeEmailInvitation(db, { tripId: args.tripId, ownerId: args.ownerId, email, role: args.role });
  // The caller answers the owner the same in every case.
  return stored === undefined ? { kind: 'none' } : { kind: 'address', id: stored };
}

/** What an invitation may e-mail (see inviteByEmail). Never shown to the owner. */
export type InviteOutcome =
  | { kind: 'member' | 'pending_member' | 'address'; id: number }
  | { kind: 'none' };

/**
 * True when `email` is the address of the account `userId` (case-insensitive, spaces ignored). The only thing this
 * says is something the caller already knows about their own account, so the invitation route may answer it
 * explicitly ("you cannot invite yourself") without telling anybody anything about other addresses.
 */
export async function isOwnAddress(db: Db, userId: number, email: string): Promise<boolean> {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), sql`lower(${users.email}) = ${email.trim().toLowerCase()}`))
    .limit(1);
  return row !== undefined;
}

export interface CollaboratorForOwner {
  id: number;
  name: string;
  email: string;
  role: CollaboratorRole;
  status: 'pending' | 'accepted';
  created_at: Date;
  accepted_at: Date | null;
  /** When a pending invitation stops being answerable; null for a member. */
  expires_at: Date | null;
  /** A pending invitation whose time ran out: shown as Expired, with Resend. */
  expired: boolean;
}

/** The owner's view: everyone invited, pending ones included, with e-mail addresses. */
export async function listCollaboratorsForOwner(db: Db, tripId: number): Promise<CollaboratorForOwner[]> {
  return db
    .select({
      id: tripCollaborators.id,
      name: users.name,
      email: users.email,
      role: tripCollaborators.role,
      status: tripCollaborators.status,
      created_at: tripCollaborators.created_at,
      accepted_at: tripCollaborators.accepted_at,
      expires_at: tripCollaborators.expires_at,
      expired: sql<boolean>`(${tripCollaborators.status} = 'pending' and coalesce(${tripCollaborators.expires_at} <= now(), true))`,
    })
    .from(tripCollaborators)
    .innerJoin(users, eq(users.id, tripCollaborators.user_id))
    .where(eq(tripCollaborators.trip_id, tripId))
    .orderBy(asc(tripCollaborators.created_at), asc(tripCollaborators.id));
}

export interface CollaboratorForMember {
  name: string;
  role: CollaboratorRole;
}

/**
 * A member's view: accepted members by display name and role only. No e-mail addresses, no ids and no
 * pending invitations (the owner invited them; an invitee who has not accepted is not a member yet).
 */
export async function listMembersForMember(db: Db, tripId: number): Promise<CollaboratorForMember[]> {
  const rows = await db
    .select({ name: users.name, role: tripCollaborators.role })
    .from(tripCollaborators)
    .innerJoin(users, eq(users.id, tripCollaborators.user_id))
    .where(and(eq(tripCollaborators.trip_id, tripId), eq(tripCollaborators.status, 'accepted')))
    .orderBy(asc(tripCollaborators.accepted_at), asc(tripCollaborators.id));
  return rows.map((r) => ({ ...r, name: nameForOthers(r.name) })); // SV-05
}

export async function getTripOwnerName(db: Db, tripId: number): Promise<string | undefined> {
  const [row] = await db
    .select({ name: users.name })
    .from(trips)
    .innerJoin(users, eq(users.id, trips.user_id))
    .where(eq(trips.id, tripId))
    .limit(1);
  return row ? nameForOthers(row.name) : undefined; // SV-05
}

/** Change a collaborator's role. Scoped to the trip: another trip's row id changes nothing. */
export async function updateCollaboratorRole(
  db: Db,
  tripId: number,
  collaboratorId: number,
  role: CollaboratorRole,
): Promise<{ id: number; role: CollaboratorRole; status: 'pending' | 'accepted' } | undefined> {
  const [row] = await db
    .update(tripCollaborators)
    .set({ role })
    .where(and(eq(tripCollaborators.id, collaboratorId), eq(tripCollaborators.trip_id, tripId)))
    .returning();
  return row && { id: row.id, role: row.role, status: row.status };
}

/** Owner removes a collaborator or withdraws an invitation. True when a row was removed. */
export async function removeCollaborator(db: Db, tripId: number, collaboratorId: number): Promise<boolean> {
  const rows = await db
    .delete(tripCollaborators)
    .where(and(eq(tripCollaborators.id, collaboratorId), eq(tripCollaborators.trip_id, tripId)))
    .returning();
  return rows.length > 0;
}

/**
 * Resend: give a pending invitation of this trip a new expiry (live or expired; role and person unchanged).
 * Scoped to the trip, so another trip's row id changes nothing. Undefined when there is no such pending row.
 */
export async function resendInvitation(
  db: Db,
  tripId: number,
  collaboratorId: number,
): Promise<{ id: number; user_id: number; expires_at: Date } | undefined> {
  const [row] = await db
    .update(tripCollaborators)
    .set({ expires_at: sql`${newExpiry}` })
    .where(
      and(
        eq(tripCollaborators.id, collaboratorId),
        eq(tripCollaborators.trip_id, tripId),
        eq(tripCollaborators.status, 'pending'),
      ),
    )
    .returning();
  return row && { id: row.id, user_id: row.user_id, expires_at: row.expires_at! };
}

/** A member leaves. Only an accepted membership of the caller is removed. True when one was. */
export async function leaveTrip(db: Db, tripId: number, userId: number): Promise<boolean> {
  const rows = await db
    .delete(tripCollaborators)
    .where(
      and(
        eq(tripCollaborators.trip_id, tripId),
        eq(tripCollaborators.user_id, userId),
        eq(tripCollaborators.status, 'accepted'),
      ),
    )
    .returning();
  return rows.length > 0;
}

export interface MyInvitation {
  id: number;
  trip_id: number;
  trip_name: string;
  role: CollaboratorRole;
  /** Display name of the trip's owner (the person who invited), never an e-mail. */
  invited_by_name: string;
  created_at: Date;
  /** Until when the invitation can be answered. */
  expires_at: Date | null;
}

/** Invitations waiting for `userId`, newest first. Visible only to the invited user. */
export async function listMyInvitations(db: Db, userId: number): Promise<MyInvitation[]> {
  const rows = await db
    .select({
      id: tripCollaborators.id,
      trip_id: trips.id,
      trip_name: trips.name,
      role: tripCollaborators.role,
      invited_by_name: users.name,
      created_at: tripCollaborators.created_at,
      expires_at: tripCollaborators.expires_at,
    })
    .from(tripCollaborators)
    .innerJoin(trips, eq(trips.id, tripCollaborators.trip_id))
    .innerJoin(users, eq(users.id, tripCollaborators.invited_by))
    .where(and(eq(tripCollaborators.user_id, userId), livePending))
    .orderBy(desc(tripCollaborators.created_at), desc(tripCollaborators.id));
  return rows.map((r) => ({ ...r, invited_by_name: nameForOthers(r.invited_by_name) })); // SV-05
}

/** Accept an invitation addressed to `userId`. Anything else (not theirs, already answered) → undefined. */
export async function acceptInvitation(
  db: Db,
  invitationId: number,
  userId: number,
): Promise<{ trip_id: number; role: CollaboratorRole } | undefined> {
  const [row] = await db
    .update(tripCollaborators)
    .set({ status: 'accepted', accepted_at: new Date(), expires_at: null })
    .where(and(eq(tripCollaborators.id, invitationId), eq(tripCollaborators.user_id, userId), livePending))
    .returning();
  return row && { trip_id: row.trip_id, role: row.role };
}

/**
 * True when `invitationId` is the caller's OWN pending invitation and its time ran out. Lets the accept route
 * say "expired" (410) instead of "not found" without telling anybody else anything: it is scoped to the caller.
 */
export async function isOwnInvitationExpired(db: Db, invitationId: number, userId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: tripCollaborators.id })
    .from(tripCollaborators)
    .where(
      and(
        eq(tripCollaborators.id, invitationId),
        eq(tripCollaborators.user_id, userId),
        eq(tripCollaborators.status, 'pending'),
        sql`coalesce(${tripCollaborators.expires_at} <= now(), true)`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Decline (delete) a pending invitation addressed to `userId`. True when one was removed. */
export async function declineInvitation(db: Db, invitationId: number, userId: number): Promise<boolean> {
  const rows = await db
    .delete(tripCollaborators)
    .where(
      and(
        eq(tripCollaborators.id, invitationId),
        eq(tripCollaborators.user_id, userId),
        eq(tripCollaborators.status, 'pending'),
      ),
    )
    .returning();
  return rows.length > 0;
}
