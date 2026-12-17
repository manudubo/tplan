import type { Context } from 'hono';
import type { ContextVariables, Env } from '../types';
import type { Db } from '../db';
import { appBasePath } from '../config/deploy-defaults';
import { resolveEnvironment } from '../config/environment';
import { allowedOrigins } from '../middleware/cors';
import { requestEmailLang } from '../email/layout';
import { buildCollabMessage } from '../email/collab-notice';
import { isSafeAddress } from '../email/smtp';
import { claimAcceptedNotice, claimInviteNotice } from '../db/queries/collab-notices';
import { claimEmailInvitationNotice } from '../db/queries/email-invitations';
import { INVITATION_TTL_DAYS } from '../db/queries/collaborators';
import { buildAddressInviteMessage } from '../email/invite-address';
import { deliverEmail, resolveEmailConfig } from './otp-email';
import { log } from '../observability/logger';
import { rlsContextEnabled, systemDbFor } from '../db/rls';

/**
 * COLLAB-02: the optional e-mails about invitations (docs/design/COLLABORATION.md section 13.5).
 *
 * Contract, the same as the security notices (auth/security-notice.ts):
 *  - Background only (waitUntil on Workers, a floating promise on Node), decided AFTER the response, so the owner's
 *    uniform 202 answer can never differ in content or timing by whether a mail is sent.
 *  - The claim (switch on, verified address, per-owner and per-recipient caps) is one UPDATE in the database; a mail
 *    that is not claimed is simply not sent and nothing says so to anybody.
 *  - Goes only to the verified address on that account. Never retried, so a failing transport cannot multiply it.
 *  - Logs carry the event name and the collaborator row id: never an address, a name, a trip name or a token.
 */

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

const background = new Set<Promise<void>>();

/** Test hook: resolves when every in-flight notice has been delivered or has failed. */
export async function __settleCollabNoticesForTests(): Promise<void> {
  while (background.size > 0) await Promise.allSettled([...background]);
}

/** The app's dashboard on the first allowed browser origin; null when none is configured (the mail then names the page). */
export function dashboardPageUrl(env: Pick<Env, 'ENVIRONMENT' | 'ALLOWED_ORIGINS' | 'APP_BASE_PATH'>): string | null {
  const origin = allowedOrigins(resolveEnvironment(env.ENVIRONMENT), env.ALLOWED_ORIGINS)[0];
  return origin ? `${origin}${appBasePath(env)}dashboard.html` : null;
}

function runInBackground(c: Ctx, task: Promise<void>): void {
  const tracked: Promise<void> = task.finally(() => {
    background.delete(tracked);
  });
  background.add(tracked);
  try {
    c.executionCtx.waitUntil(tracked);
  } catch {
    // Not on Workers (Node server, tests): the promise runs on its own.
  }
}

function backgroundDb(c: Ctx, requestDb: Db): Db {
  if (!rlsContextEnabled(c.env)) return requestDb;
  try {
    return systemDbFor(c);
  } catch {
    return requestDb;
  }
}

/** The invitation to collaborator row `collaboratorId` was created or renewed by `ownerId`: e-mail the invitee if allowed. */
export function notifyInvited(c: Ctx, requestDb: Db, args: { collaboratorId: number; ownerId: number; resendGapHours?: number }): void {
  const env = c.env;
  // Runs after the response, and its caps count rows of other people: the system handle when RLS is on (db/rls.ts).
  const db = backgroundDb(c, requestDb);
  const requestId = c.get('requestId');
  const lang = requestEmailLang(c);
  runInBackground(c, (async () => {
    try {
      const claim = await claimInviteNotice(
        db, args.collaboratorId, args.ownerId, args.resendGapHours === undefined ? {} : { resendGapHours: args.resendGapHours },
      );
      if (!claim) return;
      if (!isSafeAddress(claim.to)) throw new Error('refusing to send notice: recipient is not a plain email address');
      const { subject, text, html } = buildCollabMessage({
        kind: 'invited', lang, person: claim.owner_name, trip: claim.trip_name, role: claim.role, dashboardUrl: dashboardPageUrl(env),
      });
      await deliverEmail(resolveEmailConfig(env), claim.to, subject, text, html);
      log.info('collab.notice_sent', { request_id: requestId, kind: 'invited', collaborator_id: args.collaboratorId });
    } catch (err) {
      log.error('collab.notice_failed', { request_id: requestId, kind: 'invited', collaborator_id: args.collaboratorId, error: err });
    }
  })());
}

/**
 * 0040, INVITE_EMAIL_ENABLED: the stored invitation `invitationId` (an address with no verified account) was created or
 * renewed by `ownerId`: e-mail that address, if the claim allows it (claimEmailInvitationNotice: 24-hour gap, caps). Same
 * contract as notifyInvited: background, after the answer, never retried, failures logged without the address.
 */
export function notifyAddressInvited(c: Ctx, requestDb: Db, args: { invitationId: number; ownerId: number }): void {
  const env = c.env;
  const db = backgroundDb(c, requestDb);
  const requestId = c.get('requestId');
  const lang = requestEmailLang(c);
  runInBackground(c, (async () => {
    try {
      const claim = await claimEmailInvitationNotice(db, args.invitationId, args.ownerId);
      if (!claim) return;
      if (!isSafeAddress(claim.to)) throw new Error('refusing to send invitation: recipient is not a plain email address');
      const { subject, text, html } = buildAddressInviteMessage({
        lang, person: claim.owner_name, trip: claim.trip_name, role: claim.role, days: INVITATION_TTL_DAYS, appUrl: dashboardPageUrl(env),
      });
      await deliverEmail(resolveEmailConfig(env), claim.to, subject, text, html);
      log.info('collab.notice_sent', { request_id: requestId, kind: 'invited_address', invitation_id: args.invitationId });
    } catch (err) {
      log.error('collab.notice_failed', { request_id: requestId, kind: 'invited_address', invitation_id: args.invitationId, error: err });
    }
  })());
}

/** Invitation row `collaboratorId` was just accepted: e-mail the trip's owner, once, if allowed. */
export function notifyAccepted(c: Ctx, requestDb: Db, args: { collaboratorId: number }): void {
  const env = c.env;
  const db = backgroundDb(c, requestDb);
  const requestId = c.get('requestId');
  const lang = requestEmailLang(c);
  runInBackground(c, (async () => {
    try {
      const claim = await claimAcceptedNotice(db, args.collaboratorId);
      if (!claim) return;
      if (!isSafeAddress(claim.to)) throw new Error('refusing to send notice: recipient is not a plain email address');
      const { subject, text, html } = buildCollabMessage({
        kind: 'accepted', lang, person: claim.member_name, trip: claim.trip_name, role: claim.role, dashboardUrl: dashboardPageUrl(env),
      });
      await deliverEmail(resolveEmailConfig(env), claim.to, subject, text, html);
      log.info('collab.notice_sent', { request_id: requestId, kind: 'accepted', collaborator_id: args.collaboratorId });
    } catch (err) {
      log.error('collab.notice_failed', { request_id: requestId, kind: 'accepted', collaborator_id: args.collaboratorId, error: err });
    }
  })());
}
