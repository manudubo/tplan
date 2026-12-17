// Invitation e-mails to every invited address (docs/design/INVITATIONS.md, owner decision of 2026-12-17). Off unless the
// operator turns it on, so a deploy changes nothing until then.
//
// Off (default): exactly the behaviour before 0040. An address with a verified account gets the optional COLLAB-02 notice
// when its invitation row is created or renewed; an address without one gets nothing ("No le escribimos").
// On: also an address without a verified account gets one invitation e-mail, re-inviting a pending address mails it again
// at most once per 24 hours, and the 202 of the invitation says `notice: 'email'` so the app can tell the owner.

/** The environment variable that turns the invitation e-mail on. Anything but "true" or "1" means off. */
export const INVITE_EMAIL_FLAG = 'INVITE_EMAIL_ENABLED';

export function inviteEmailEnabled(env: { INVITE_EMAIL_ENABLED?: string | undefined } | undefined): boolean {
  const v = env?.INVITE_EMAIL_ENABLED?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

/** With the switch on, the same pending address is mailed again at most once per this many hours. */
export const INVITE_RESEND_GAP_HOURS = 24;
