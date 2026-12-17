import { eq, sql } from 'drizzle-orm';
import type { Db } from '../index';
import { users } from '../schema';

// ---------------------------------------------------------------------------
// Notification e-mail about invitations (COLLAB-02, docs/design/COLLABORATION.md section 13.5).
//
// A mail is CLAIMED in the database before it is sent: one UPDATE decides, atomically, whether this invitation may
// produce a mail (the person's switch is on, the address is verified, the caps hold) and stamps the row. Counting the
// caps in the database (from invite_notified_at) makes them hold across Workers isolates and restarts. Over a cap the
// invitation still exists and shows in the app; only the mail is skipped.
// ---------------------------------------------------------------------------

/** Mails per window. The window is 24 hours. */
export const EMAIL_CAPS = {
  /** Invitation e-mails one owner can cause. */
  perOwner: 10,
  /** Invitation e-mails one person can receive, from anybody. */
  perRecipient: 3,
} as const;

export interface InviteNotice {
  /** The verified address of the invitee. Goes to the mail transport and nowhere else (never a log). */
  to: string;
  owner_name: string;
  trip_name: string;
  role: 'viewer' | 'editor';
}

/**
 * Claim the invitation e-mail for collaborator row `collaboratorId` (made by `ownerId`). Undefined when it must not be
 * sent: the person turned these mails off, the address is not verified, the row is gone or already answered, or a cap
 * is reached.
 */
export async function claimInviteNotice(
  db: Db,
  collaboratorId: number,
  ownerId: number,
  // INVITE_EMAIL_ENABLED (0040): not again within `resendGapHours` of the last mail for this row, and the owner's cap also
  // counts the mails to addresses without an account. Without it, exactly the COLLAB-02 claim.
  opts: { resendGapHours?: number } = {},
): Promise<InviteNotice | undefined> {
  const gap = opts.resendGapHours;
  const extra =
    gap === undefined
      ? sql``
      : sql`AND (c.invite_notified_at IS NULL OR c.invite_notified_at <= now() - make_interval(hours => ${gap}::int))`;
  const addressMails =
    gap === undefined
      ? sql`0`
      : sql`(SELECT count(*) FROM pending_email_invitations y WHERE y.invited_by = c.invited_by AND y.notified_at > now() - interval '24 hours')`;
  const { rows } = await db.execute<{ to: string; owner_name: string; trip_name: string; role: 'viewer' | 'editor' }>(sql`
    UPDATE trip_collaborators c
       SET invite_notified_at = now()
      FROM users u, users o, trips t
     WHERE c.id = ${collaboratorId}::int
       AND c.invited_by = ${ownerId}::int
       AND c.status = 'pending'
       AND u.id = c.user_id
       AND o.id = c.invited_by
       AND t.id = c.trip_id
       AND u.collab_emails
       AND u.email_verified_at IS NOT NULL
       AND u.email <> ''
       AND u.deletion_state IS NULL
       ${extra}
       AND (SELECT count(*) FROM trip_collaborators x
             WHERE x.invited_by = c.invited_by AND x.invite_notified_at > now() - interval '24 hours') + ${addressMails} < ${EMAIL_CAPS.perOwner}::int
       AND (SELECT count(*) FROM trip_collaborators x
             WHERE x.user_id = c.user_id AND x.invite_notified_at > now() - interval '24 hours') < ${EMAIL_CAPS.perRecipient}::int
    RETURNING u.email AS "to", o.name AS owner_name, t.name AS trip_name, c.role AS role`);
  return rows[0];
}

export interface AcceptedNotice {
  /** The owner's verified address. */
  to: string;
  member_name: string;
  trip_name: string;
  role: 'viewer' | 'editor';
}

/**
 * Claim the "accepted" e-mail to the trip's owner, once per row. Undefined when the owner turned mails off, has no
 * verified address, or it was already claimed. Bounded by the invitations that produced it (each needs one the owner
 * sent, itself capped), so it has no cap of its own.
 */
export async function claimAcceptedNotice(db: Db, collaboratorId: number): Promise<AcceptedNotice | undefined> {
  const { rows } = await db.execute<{ to: string; member_name: string; trip_name: string; role: 'viewer' | 'editor' }>(sql`
    UPDATE trip_collaborators c
       SET accepted_notified_at = now()
      FROM trips t, users o, users m
     WHERE c.id = ${collaboratorId}::int
       AND c.status = 'accepted'
       AND c.accepted_notified_at IS NULL
       AND t.id = c.trip_id
       AND o.id = t.user_id
       AND m.id = c.user_id
       AND o.collab_emails
       AND o.email_verified_at IS NOT NULL
       AND o.email <> ''
       AND o.deletion_state IS NULL
    RETURNING o.email AS "to", m.name AS member_name, t.name AS trip_name, c.role AS role`);
  return rows[0];
}

/** The person's own switch for invitation e-mails. */
export async function setCollabEmails(db: Db, userId: number, value: boolean): Promise<void> {
  await db.update(users).set({ collab_emails: value, updated_at: new Date() }).where(eq(users.id, userId));
}

export async function getCollabEmails(db: Db, userId: number): Promise<boolean> {
  const [row] = await db.select({ on: users.collab_emails }).from(users).where(eq(users.id, userId)).limit(1);
  return row?.on ?? true;
}
