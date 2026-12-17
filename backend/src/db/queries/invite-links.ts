import { sql } from 'drizzle-orm';
import type { Db } from '../index';
import { COLLABORATOR_LIMITS } from './collaborators';

// ---------------------------------------------------------------------------
// Invite links of a trip (docs/design/INVITATIONS.md, migration 0040). A link is 256 random bits; only their SHA-256 is
// stored, so a read of the database (a backup, a leak) cannot rebuild a working link, and the owner can never copy an old
// link again: "Copy invite link" makes a new one. Opening the link signed in joins the trip with the link's role.
// Live while: not revoked, not expired, under max_uses (NULL = no limit), and made by the trip's current owner.
// Never log a token or put one in an error message.
// ---------------------------------------------------------------------------

export type LinkRole = 'viewer' | 'editor';

export const INVITE_LINK_LIMITS = {
  /** Live links of one trip. */
  perTrip: 20,
  /** Default lifetime, and the longest one the owner can choose. */
  defaultDays: 14,
  maxDays: 30,
  /** The largest max_uses (the 0040 CHECK). */
  maxUses: 50,
} as const;

/** The default use limit of a role when the owner chooses none: one person for an editor link, no limit for a viewer. */
export function defaultMaxUses(role: LinkRole): number | null {
  return role === 'editor' ? 1 : null;
}

const TOKEN_BYTES = 32;
/** 32 bytes in base64url without padding. */
export const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A fresh token: 256 bits from the platform CSPRNG, URL-safe. Works on Workers and on Node (no Buffer). */
export function newInviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The stored form of a token: lower-case hex SHA-256. */
export async function hashInviteToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export type InviteLinkView = {
  id: number;
  role: LinkRole;
  max_uses: number | null;
  uses: number;
  created_at: Date;
  expires_at: Date;
};

const LIVE = sql`l.revoked_at IS NULL AND l.expires_at > now() AND (l.max_uses IS NULL OR l.uses < l.max_uses)`;

/** The live links of the trip made by its current owner, newest first. Never the token (only its hash is stored). */
export async function listInviteLinks(db: Db, tripId: number): Promise<InviteLinkView[]> {
  const { rows } = await db.execute<InviteLinkView>(sql`
    SELECT l.id, l.role, l.max_uses, l.uses, l.created_at, l.expires_at
      FROM trip_invite_links l JOIN trips t ON t.id = l.trip_id AND t.user_id = l.created_by
     WHERE l.trip_id = ${tripId}::int AND ${LIVE}
     ORDER BY l.created_at DESC, l.id DESC`);
  return rows.map((r) => ({ ...r, created_at: new Date(r.created_at), expires_at: new Date(r.expires_at) }));
}

/** Number of live links of the trip (the ceiling is counted under the trip's write lock). */
export async function countLiveInviteLinks(db: Db, tripId: number): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM trip_invite_links l WHERE l.trip_id = ${tripId}::int AND ${LIVE}`);
  return Number(rows[0]?.n ?? 0);
}

/** Make a link. The caller has checked the owner and the ceiling; returns the row and the token (shown once). */
export async function createInviteLink(
  db: Db,
  args: { tripId: number; ownerId: number; role: LinkRole; maxUses: number | null; days: number },
): Promise<InviteLinkView & { token: string }> {
  const token = newInviteToken();
  const hash = await hashInviteToken(token);
  const { rows } = await db.execute<InviteLinkView>(sql`
    INSERT INTO trip_invite_links (trip_id, created_by, token_hash, role, max_uses, expires_at)
    VALUES (${args.tripId}::int, ${args.ownerId}::int, ${hash}, ${args.role}, ${args.maxUses}::int,
            now() + make_interval(days => ${args.days}::int))
    RETURNING id, role, max_uses, uses, created_at, expires_at`);
  const row = rows[0]!;
  return { ...row, created_at: new Date(row.created_at), expires_at: new Date(row.expires_at), token };
}

/** Revoke one link of the trip. False when there is no such link, or it was already revoked. */
export async function revokeInviteLink(db: Db, tripId: number, linkId: number): Promise<boolean> {
  const { rows } = await db.execute(sql`
    UPDATE trip_invite_links SET revoked_at = now()
     WHERE id = ${linkId}::int AND trip_id = ${tripId}::int AND revoked_at IS NULL
    RETURNING id`);
  return rows.length > 0;
}

export type JoinOutcome =
  /** The caller is now an accepted member (a use was counted). `collaboratorId` is their row. */
  | { kind: 'joined'; tripId: number; role: LinkRole; collaboratorId: number }
  /** The caller already had a place: the owner, or an accepted member (no use counted, role unchanged). */
  | { kind: 'already'; tripId: number; role: 'owner' | LinkRole }
  | { kind: 'not_found' }
  | { kind: 'gone'; reason: 'expired' | 'revoked' | 'used_up' }
  | { kind: 'full' };

/**
 * Join the trip of the link `token` as `userId`. One statement counts the use and writes the membership, so two people
 * opening a one-use link at once cannot both join (the row lock of the UPDATE re-checks `uses < max_uses`). A pending
 * invitation of the caller becomes the accepted membership with the link's role. The trip's ceiling of people
 * (COLLABORATOR_LIMITS.perTrip, members and invitations, the caller's own row not counted) holds;
 * concurrent joins through different links can pass it by one at most, which is accepted.
 */
export async function joinWithInviteLink(db: Db, token: string, userId: number): Promise<JoinOutcome> {
  if (!INVITE_TOKEN_RE.test(token)) return { kind: 'not_found' };
  const hash = await hashInviteToken(token);
  const { rows } = await db.execute<{ id: number; trip_id: number; role: LinkRole }>(sql`
    WITH link AS (
      UPDATE trip_invite_links l
         SET uses = l.uses + 1
        FROM trips t
       WHERE l.token_hash = ${hash}
         AND t.id = l.trip_id AND t.user_id = l.created_by
         AND ${LIVE}
         AND t.user_id <> ${userId}::int
         AND NOT EXISTS (SELECT 1 FROM trip_collaborators c
                          WHERE c.trip_id = l.trip_id AND c.user_id = ${userId}::int AND c.status = 'accepted')
         -- The same rows as invitationLimitReached's per-trip ceiling (members, pending, stored), the caller's own not counted.
         AND (SELECT count(*) FROM trip_collaborators c WHERE c.trip_id = l.trip_id AND c.user_id <> ${userId}::int)
           + (SELECT count(*) FROM pending_email_invitations p WHERE p.trip_id = l.trip_id)
           < ${COLLABORATOR_LIMITS.perTrip}::int
      RETURNING l.trip_id, l.role, l.created_by
    )
    INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status, accepted_at, expires_at)
    SELECT trip_id, ${userId}::int, role, created_by, 'accepted', now(), NULL FROM link
    ON CONFLICT (trip_id, user_id) DO UPDATE
       SET status = 'accepted', role = EXCLUDED.role, invited_by = EXCLUDED.invited_by, accepted_at = now(), expires_at = NULL
     WHERE trip_collaborators.status = 'pending'
    RETURNING id, trip_id, role`);
  const joined = rows[0];
  if (joined) return { kind: 'joined', tripId: Number(joined.trip_id), role: joined.role, collaboratorId: Number(joined.id) };

  // Nothing was written: say why, to the person who holds the link (they already know it exists).
  const { rows: found } = await db.execute<{
    trip_id: number; owner_id: number; created_by: number; revoked: boolean; expired: boolean; used_up: boolean; my_role: LinkRole | null;
  }>(sql`
    SELECT l.trip_id, t.user_id AS owner_id, l.created_by,
           l.revoked_at IS NOT NULL AS revoked, l.expires_at <= now() AS expired,
           (l.max_uses IS NOT NULL AND l.uses >= l.max_uses) AS used_up,
           (SELECT c.role FROM trip_collaborators c WHERE c.trip_id = l.trip_id AND c.user_id = ${userId}::int AND c.status = 'accepted') AS my_role
      FROM trip_invite_links l JOIN trips t ON t.id = l.trip_id
     WHERE l.token_hash = ${hash}`);
  const f = found[0];
  if (!f) return { kind: 'not_found' };
  const tripId = Number(f.trip_id);
  if (Number(f.owner_id) === userId) return { kind: 'already', tripId, role: 'owner' };
  if (f.my_role) return { kind: 'already', tripId, role: f.my_role };
  // A link of a former owner (the trip was handed over) is as dead as a revoked one.
  if (f.revoked || Number(f.owner_id) !== Number(f.created_by)) return { kind: 'gone', reason: 'revoked' };
  if (f.expired) return { kind: 'gone', reason: 'expired' };
  if (f.used_up) return { kind: 'gone', reason: 'used_up' };
  return { kind: 'full' };
}
