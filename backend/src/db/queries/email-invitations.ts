import { sql } from 'drizzle-orm';
import type { Db } from '../index';
import { INVITATION_TTL_DAYS } from './collaborators';
import { EMAIL_CAPS } from './collab-notices';
import { INVITE_RESEND_GAP_HOURS } from '../../config/invite-email';

// ---------------------------------------------------------------------------
// V4-10: invitations to an address that had no verified account (migration 0034). Kept apart from collaborators.ts
// because markEmailVerified (users.ts) calls it and must not pull in the whole collaborators module.
// The app never writes to an address it has not verified: a stored invitation is silent until the address proves
// itself, and then it is a normal PENDING invitation that the person accepts or declines in the app.
// ---------------------------------------------------------------------------

/**
 * Remember an invitation for `email` (already trimmed and lower-cased) to `tripId`. A second invitation for the same
 * trip and address renews the expiry only (role and inviter unchanged), exactly like a duplicate of a live row.
 * Skipped when a VERIFIED account owns the address: that case is the ordinary invitation (or a block, or a duplicate)
 * and must stay indistinguishable for the owner. Expired rows of the trip are purged first.
 */
export async function storeEmailInvitation(
  db: Db,
  args: { tripId: number; ownerId: number; email: string; role: 'viewer' | 'editor' },
): Promise<number | undefined> {
  await db.execute(sql`DELETE FROM pending_email_invitations WHERE trip_id = ${args.tripId}::int AND expires_at <= now()`);
  const { rows } = await db.execute<{ id: number }>(sql`
    INSERT INTO pending_email_invitations (trip_id, invited_by, email, role, expires_at)
    SELECT ${args.tripId}::int, ${args.ownerId}::int, ${args.email}, ${args.role}, now() + make_interval(days => ${INVITATION_TTL_DAYS}::int)
     WHERE NOT EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = ${args.email} AND u.email_verified_at IS NOT NULL)
    ON CONFLICT (trip_id, email) DO UPDATE SET expires_at = EXCLUDED.expires_at
    RETURNING id`);
  // The stored row (new or renewed), for the invitation e-mail of 0040; undefined when a verified account owns the address.
  return rows[0]?.id;
}

/**
 * Called once, when `userId` first proves their address: every live stored invitation for that address becomes a
 * pending invitation of this account (fresh 14 days, same role and inviter), unless the person blocks invitations
 * altogether or blocked that owner, the owner is the person themself, or the owner no longer owns the trip. All stored
 * rows for the address are then erased, including the ones that were refused, so nothing about them lingers.
 */
export async function materializeEmailInvitations(db: Db, userId: number): Promise<void> {
  await db.execute(sql`
    WITH me AS (SELECT id, lower(btrim(email)) AS e, block_all_invitations AS blocked FROM users WHERE id = ${userId}::int AND email <> ''),
    made AS (
      INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, expires_at)
      SELECT p.trip_id, me.id, p.role, p.invited_by, now() + make_interval(days => ${INVITATION_TTL_DAYS}::int)
        FROM pending_email_invitations p
        JOIN me ON p.email = me.e
        JOIN trips t ON t.id = p.trip_id AND t.user_id = p.invited_by
       WHERE NOT me.blocked
         AND p.expires_at > now()
         AND p.invited_by <> me.id
         AND NOT EXISTS (SELECT 1 FROM invitation_blocks ib WHERE ib.user_id = me.id AND ib.blocked_user_id = p.invited_by)
      ON CONFLICT (trip_id, user_id) DO NOTHING
      RETURNING id
    )
    DELETE FROM pending_email_invitations WHERE email = (SELECT e FROM me)`);
}

export interface EmailInvitationNotice {
  /** The invited address, as the owner typed it (lower-cased). Goes to the mail transport and nowhere else (never a log). */
  to: string;
  owner_name: string;
  trip_name: string;
  role: 'viewer' | 'editor';
}

/**
 * 0040, INVITE_EMAIL_ENABLED: claim the invitation e-mail to the address of stored invitation `id` (made by `ownerId`).
 * One UPDATE decides and stamps `notified_at`, like claimInviteNotice: undefined when it must not be sent, which is when
 *  - the row is gone, expired, not this owner's, or the owner no longer owns the trip or is being deleted;
 *  - a verified account owns the address now (that case is the COLLAB-02 notice, with the person's own switch);
 *  - this address was mailed for this invitation less than INVITE_RESEND_GAP_HOURS ago (re-inviting does not spam);
 *  - the owner caused EMAIL_CAPS.perOwner invitation e-mails in 24 hours, counting both kinds (account and address);
 *  - this address got EMAIL_CAPS.perRecipient invitation e-mails in 24 hours, from anybody.
 * Over a cap the invitation still exists; only the mail is skipped, and nothing says so to anybody.
 */
export async function claimEmailInvitationNotice(db: Db, id: number, ownerId: number): Promise<EmailInvitationNotice | undefined> {
  const { rows } = await db.execute<{ to: string; owner_name: string; trip_name: string; role: 'viewer' | 'editor' }>(sql`
    UPDATE pending_email_invitations p
       SET notified_at = now()
      FROM users o, trips t
     WHERE p.id = ${id}::int
       AND p.invited_by = ${ownerId}::int
       AND p.expires_at > now()
       AND o.id = p.invited_by
       AND o.deletion_state IS NULL
       AND t.id = p.trip_id
       AND t.user_id = p.invited_by
       AND (p.notified_at IS NULL OR p.notified_at <= now() - make_interval(hours => ${INVITE_RESEND_GAP_HOURS}::int))
       AND NOT EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = p.email AND u.email_verified_at IS NOT NULL)
       AND (SELECT count(*) FROM trip_collaborators x
             WHERE x.invited_by = p.invited_by AND x.invite_notified_at > now() - interval '24 hours')
         + (SELECT count(*) FROM pending_email_invitations y
             WHERE y.invited_by = p.invited_by AND y.notified_at > now() - interval '24 hours') < ${EMAIL_CAPS.perOwner}::int
       AND (SELECT count(*) FROM pending_email_invitations z
             WHERE z.email = p.email AND z.notified_at > now() - interval '24 hours') < ${EMAIL_CAPS.perRecipient}::int
    RETURNING p.email AS "to", o.name AS owner_name, t.name AS trip_name, p.role AS role`);
  return rows[0];
}
