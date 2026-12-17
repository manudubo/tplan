/**
 * Build-time switch of the invite links in the share dialog of the trip editor (docs/design/INVITATIONS.md, migration
 * 0040): the owner copies a link with a role, sees the live ones and revokes them; whoever opens one joins the trip.
 *
 * Opt-in: VITE_FEATURE_INVITE_LINK=true|1|on|yes turns it on; unset or anything else means off, and then the share dialog
 * is the one it always was (invite by address only). The dashboard still understands a link someone already holds, so
 * turning the switch off later does not strand those who got one. Pure and dependency-free, like placeBankFlag.ts.
 */
export function isInviteLinkEnabled(
  flag: string | undefined = import.meta.env.VITE_FEATURE_INVITE_LINK as string | undefined,
): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}
