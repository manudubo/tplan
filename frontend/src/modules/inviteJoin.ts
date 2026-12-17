/**
 * Joining a trip with an invite link (docs/design/INVITATIONS.md), on the dashboard. Loaded only when a token is pending
 * (inviteJoinToken.ts), so the words and the request do not weigh on every dashboard load.
 */
import '@/i18n/areas/collab';
import { t } from '@/i18n';
import { joinWithInviteLink, type JoinAnswer } from '@/api/client';

/** The line over the sign-in prompt while a token waits for the person to sign in or sign up. */
export const signedOutJoinText = (): string => t('join.signedOut');

/** What the person is told when the join did not happen. Every refusal says what to do next. */
export function joinErrorText(err: unknown): string {
  const e = (err ?? {}) as { status?: number; code?: string; reason?: string | null };
  if (e.status === 410 && e.code === 'invite_link_gone') {
    if (e.reason === 'expired') return t('join.expired');
    if (e.reason === 'used_up') return t('join.usedUp');
    return t('join.revoked');
  }
  if (e.status === 404 || e.status === 422) return t('join.notFound');
  if (e.status === 409 && e.code === 'collaborator_limit') return t('join.full');
  if (e.status === 429) return t('join.err429');
  return t('join.errOther');
}

/** What the person is told when it worked. */
export function joinedText(answer: JoinAnswer): string {
  if (!answer.joined) return t('join.already');
  return t(answer.role === 'editor' ? 'join.joinedEditor' : 'join.joinedViewer');
}

export interface JoinDeps {
  join?: (token: string) => Promise<JoinAnswer>;
  /** Show a line to the person (a toast on the dashboard). */
  say(text: string, kind: 'success' | 'error'): void;
  /** Open the trip that was joined. */
  open(tripId: number): void;
}

/** Join with `token`; on success open the trip, otherwise say why. Resolves true when the page is being left. */
export async function runJoin(token: string, deps: JoinDeps): Promise<boolean> {
  const join = deps.join ?? joinWithInviteLink;
  try {
    const answer = await join(token);
    deps.say(joinedText(answer), 'success');
    deps.open(answer.trip_id);
    return true;
  } catch (err) {
    deps.say(joinErrorText(err), 'error');
    return false;
  }
}
