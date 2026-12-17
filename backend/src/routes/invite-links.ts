import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  countLiveInviteLinks,
  createInviteLink,
  defaultMaxUses,
  INVITE_LINK_LIMITS,
  joinWithInviteLink,
  listInviteLinks,
  revokeInviteLink,
  type InviteLinkView,
} from '../db/queries/invite-links';
import { resolveTrip } from '../db/queries/ownership';
import { withTripWriteLock } from '../db/queries/trip-write-lock';
import { limitMaximum } from '../db/queries/collaborators';
import { POLICIES, checkRateLimit, rateLimit } from '../middleware/rate-limit';
import { notifyAccepted } from '../auth/collab-notice';
import { rlsContextEnabled, systemDbFor } from '../db/rls';
import type { Db } from '../db';
import type { ApiResponse, ContextVariables, Env } from '../types';
import { parseId } from '../validation/ids';
import { CreateInviteLinkSchema, JoinInviteLinkSchema } from '../validation/schemas';
import { zValidator } from '../validation/validator';
import { problem } from '../http/problem';
import { setLocation } from './idempotency';

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

/**
 * Invite links of a trip (docs/design/INVITATIONS.md, migration 0040). Mounted by routes/trips.ts at `/:tripId`, so
 * authMiddleware, dbMiddleware, user provisioning and the verified-e-mail gate already ran. Owner only (the
 * `manage_collaborators` action: an editor or a viewer gets 403 `insufficient_role`, anyone without a role 404, SEC-22).
 *
 *   GET    /invite-links           the live links, newest first; never a token (only its hash is stored)
 *   POST   /invite-links           { role, max_uses?, expires_in_days? } -> 201 with the token, shown this once
 *   DELETE /invite-links/:linkId   revoke; the link stops working at once
 *
 * Joining is `POST /api/trips/invitations/link { token }` (joinInviteLinkHandler below), for anybody signed in.
 * Responses that carry a token are `Cache-Control: no-store`, and nothing here logs one. New routes only: no existing
 * status code changes (BE-08 compatibility does not apply).
 */
const inviteLinksRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

export interface InviteLinkJson {
  id: number;
  role: 'viewer' | 'editor';
  max_uses: number | null;
  uses: number;
  created_at: string;
  expires_at: string;
}

function toJson(l: InviteLinkView): InviteLinkJson {
  return { id: l.id, role: l.role, max_uses: l.max_uses, uses: l.uses, created_at: l.created_at.toISOString(), expires_at: l.expires_at.toISOString() };
}

/** The trip id when the caller owns that trip; otherwise the response to return. */
async function ownedTrip(c: Ctx): Promise<number | Response> {
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  const access = await resolveTrip(c.get('db'), tripId, c.get('dbUserId'), 'manage_collaborators');
  if ('error' in access) {
    if (access.error === 'forbidden') {
      return problem(c, 403, 'insufficient_role', { error: 'Your role on this trip does not allow this', extensions: { role: access.role } });
    }
    return problem(c, 404, 'not_found', { error: 'Trip not found' });
  }
  return tripId;
}

inviteLinksRoute.get('/invite-links', async (c) => {
  const tripId = await ownedTrip(c);
  if (tripId instanceof Response) return tripId;
  const links = await listInviteLinks(c.get('db'), tripId);
  const response: ApiResponse<InviteLinkJson[]> = { success: true, data: links.map(toJson) };
  return c.json(response);
});

inviteLinksRoute.post('/invite-links', rateLimit(POLICIES.inviteLinkCreatePerUser), zValidator('json', CreateInviteLinkSchema), async (c) => {
  const tripId = await ownedTrip(c);
  if (tripId instanceof Response) return tripId;
  // Per trip, counted only for its owner (nobody else can use up the owner's quota).
  const limited = await checkRateLimit(c, POLICIES.inviteLinkCreatePerTrip);
  if (limited) return limited;
  const body = c.req.valid('json');
  const userId = c.get('dbUserId');
  const maxUses = body.max_uses === undefined ? defaultMaxUses(body.role) : body.max_uses;
  const days = body.expires_in_days ?? INVITE_LINK_LIMITS.defaultDays;
  // The ceiling of live links is counted and the link written under the trip's write lock, so two at once cannot both
  // take the last place; the owner is checked again inside it.
  const out = await withTripWriteLock(c.get('db'), tripId, userId, 'owner', async (t) => {
    if ((await countLiveInviteLinks(t, tripId)) >= INVITE_LINK_LIMITS.perTrip) return null;
    return createInviteLink(t, { tripId, ownerId: userId, role: body.role, maxUses, days });
  });
  if (out.kind === 'gone') return problem(c, 409, 'conflict', { error: 'Conflict' });
  if (out.kind !== 'ok') return problem(c, 404, 'not_found', { error: 'Trip not found' });
  if (out.value === null) {
    return problem(c, 409, 'invite_link_limit', {
      error: 'This trip has the most live invite links it can have. Revoke one first.',
      extensions: { maximum: INVITE_LINK_LIMITS.perTrip },
    });
  }
  const { token, ...link } = out.value;
  c.header('Cache-Control', 'no-store');
  setLocation(c, 'trips', tripId, 'invite-links', link.id);
  const response: ApiResponse<InviteLinkJson & { token: string }> = { success: true, data: { ...toJson(link), token } };
  return c.json(response, 201);
});

inviteLinksRoute.delete('/invite-links/:linkId', async (c) => {
  const tripId = await ownedTrip(c);
  if (tripId instanceof Response) return tripId;
  const linkId = parseId(c.req.param('linkId'));
  if (isNaN(linkId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  if (!(await revokeInviteLink(c.get('db'), tripId, linkId))) {
    return problem(c, 404, 'not_found', { error: 'Invite link not found' });
  }
  const response: ApiResponse<never> = { success: true, message: 'Invite link revoked' };
  return c.json(response);
});

/** The person told why a link does not work: they hold it, so they already know it exists. */
const GONE_MESSAGE = {
  expired: 'This invite link has expired. Ask the owner for a new one.',
  revoked: 'This invite link was revoked. Ask the owner for a new one.',
  used_up: 'This invite link was already used. Ask the owner for a new one.',
} as const;

/**
 * POST /api/trips/invitations/link   { token }
 * Join the trip of an invite link, signed in (the token alone grants nothing without an account). 200 with
 * `{ trip_id, role, joined }`: `joined` false when the caller was already the owner or an accepted member (nothing
 * changes, no use is counted). Unknown token 404 `not_found`; revoked, expired or used up 410 `invite_link_gone` with
 * `reason`; a trip that has no room left 409 `collaborator_limit` (`limit: 'trip_members'`). Rate limited per IP and per
 * user (routes/trips.ts mounts this with both policies).
 */
function joinDb(c: Ctx): Db {
  const requestDb = c.get('db');
  if (!rlsContextEnabled(c.env)) return requestDb;
  try {
    return systemDbFor(c);
  } catch {
    return requestDb;
  }
}

export const joinInviteLinkValidator = zValidator('json', JoinInviteLinkSchema);
export async function joinInviteLinkHandler(c: Ctx): Promise<Response> {
  const { token } = (c.req as unknown as { valid: (t: 'json') => { token: string } }).valid('json');
  // The token is the authorization and the caller is not a member yet, so with the RLS switch on (db/rls.ts) the join
  // (the use count and the new membership row) runs on the system handle; trip_invite_links is excluded on purpose.
  const db = joinDb(c);
  const out = await joinWithInviteLink(db, token, c.get('dbUserId'));
  c.header('Cache-Control', 'no-store');
  switch (out.kind) {
    case 'joined':
      // The owner's optional "accepted" e-mail, once per row (COLLAB-02), as for an accepted invitation.
      notifyAccepted(c, db, { collaboratorId: out.collaboratorId });
      return c.json({ success: true, data: { trip_id: out.tripId, role: out.role, joined: true } });
    case 'already':
      return c.json({ success: true, data: { trip_id: out.tripId, role: out.role, joined: false } });
    case 'gone':
      return problem(c, 410, 'invite_link_gone', { error: GONE_MESSAGE[out.reason], extensions: { reason: out.reason } });
    case 'full':
      return problem(c, 409, 'collaborator_limit', {
        error: 'This trip has no room for more people.',
        extensions: { limit: 'trip_members', maximum: limitMaximum('trip_members') },
      });
    default:
      return problem(c, 404, 'not_found', { error: 'Invite link not found' });
  }
}

export default inviteLinksRoute;
