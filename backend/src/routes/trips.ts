import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { zValidator } from '../validation/validator';
import { eq } from 'drizzle-orm';
import {
  getTripListByUser,
  getSharedTripListByUser,
  getTripById,
  getTripOwnerName,
  inviteByEmail,
  isOwnAddress,
  invitationLimitReached,
  limitMaximum,
  type LimitReached,
  listCollaboratorsForOwner,
  listMembersForMember,
  updateCollaboratorRole,
  removeCollaborator,
  leaveTrip,
  listMyInvitations,
  acceptInvitation,
  declineInvitation,
  isOwnInvitationExpired,
  getInvitationBlocks,
  setBlockAll,
  blockInviterOf,
  unblockOwner,
  getPendingTransfer,
  setCollabEmails,
  proposeTransfer,
  cancelTransfer,
  listIncomingTransfers,
  acceptTransfer,
  declineTransfer,
  isOwnTransferExpired,
  resendInvitation,
  createTrip,
  updateTrip,
  revokeTripShare,
  deleteTrip,
  getTripIsPublic,
  getDestinationsByTrip,
  createDestination,
  updateDestination,
  deleteDestination,
  upsertHotel,
  getHotelByDestination,
  replaceHotelIfVersion,
  deleteHotel,
  getDaysByDestination,
  createDay,
  updateDay,
  deleteDay,
  getActivitiesByDay,
  createActivity,
  updateActivity,
  deleteActivity,
  reorderActivities,
  moveActivityToDay,
  InvalidActivityOrderError,
  getBankPlaces,
  getBankPlace,
  createBankPlace,
  deleteBankPlace,
  scheduleBankPlace,
  updateBankPlace,
  unscheduleActivity,
  getTransitsByTrip,
  getTransit,
  stopsBelongToTrip,
  createTransit,
  updateTransit,
  deleteTransit,
} from '../db';
import { withoutOwnerFields } from '../db/queries/transits';
import { importTrip } from '../db/queries/import';
import { hotels } from '../db/schema';
import { resolveActivity, resolveDay, resolveDestination, resolveTrip, resolveTripDay, type OwnershipError } from '../db/queries/ownership';
import { can, permissionsOf, type Action } from '../db/queries/access';
import { authMiddleware } from '../middleware/auth';
import { dbMiddleware } from '../middleware/db';
import { ensureUserProvisioned } from '../middleware/user';
import { requireVerifiedEmail } from '../middleware/verified-email';
import type { Env, ContextVariables, ApiResponse } from '../types';
import {
  CreateTripSchema,
  UpdateTripSchema,
  CreateDestinationSchema,
  UpdateDestinationSchema,
  CreateDaySchema,
  UpdateDaySchema,
  CreateActivitySchema,
  UpdateActivitySchema,
  ReorderActivitiesSchema,
  MoveActivitySchema,
  CreateBankPlaceSchema,
  UpdateBankPlaceSchema,
  ScheduleBankPlaceSchema,
  UpsertHotelSchema,
  CreateTransitSchema,
  UpdateTransitSchema,
  InviteCollaboratorSchema,
  UpdateCollaboratorSchema,
  InvitationSettingsSchema,
  ProposeTransferSchema,
} from '../validation/schemas';
import { parseId } from '../validation/ids';
import { apiIssue, type IssueParams, type RuleCode } from '../validation/issues';
import { ImportTripSchema } from '../validation/import';
import { POLICIES, checkRateLimit, rateLimit } from '../middleware/rate-limit';
import { notifyAccepted, notifyAddressInvited, notifyInvited } from '../auth/collab-notice';
import { INVITE_RESEND_GAP_HOURS, inviteEmailEnabled } from '../config/invite-email';
import type { InviteOutcome } from '../db/queries/collaborators';
import type { Db } from '../db';
import { checkPrecondition, optionalIfMatch, setEtag, staleOrGone, staleTripResponse } from './preconditions';
import { apiStatusV2 } from '../http/status-v2';
import { createdKey, readPage, sendPage, slicePage, sortForPages } from '../http/pagination';
import { claimDayOrder, releaseDayOrder } from '../db/queries/activities';
import { invalidKeyResponse, locationOf, readIdempotencyKey, respondIdempotent, sendCreateResult, setLocation } from './idempotency';
import type { CreateResult } from '../db/queries/idempotency';
import { withTripWriteLock } from '../db/queries/trip-write-lock';
import { quotaProblem, TripQuotaExceeded, withinTripQuota } from '../db/queries/trip-quotas';
import type { Hotel } from '../db/queries/destinations';
import budgetRoute from './budget';
import coverRoute from './cover';
import calendarLinkRoute from './calendar-link';
import inviteLinksRoute, { joinInviteLinkHandler, joinInviteLinkValidator } from './invite-links';
import { recordEvent } from '../observability/app-events';
import { problem, problemBody } from '../http/problem';

const tripsRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Apply auth + DB handle + user-provisioning to every route in this router.
// Trip creation is the only unbounded-growth write a new account can spam.
tripsRoute.on('POST', '/', rateLimit(POLICIES.tripCreatePerIp));
tripsRoute.on('POST', '/:tripId/collaborators', rateLimit(POLICIES.collabInvitePerIp));
tripsRoute.on('POST', '/:tripId/collaborators/:collaboratorId/resend', rateLimit(POLICIES.collabInvitePerIp));
tripsRoute.on('POST', '/:tripId/transfer', rateLimit(POLICIES.collabInvitePerIp));
tripsRoute.on('POST', '/import', rateLimit(POLICIES.tripImportPerIp));
tripsRoute.use('*', authMiddleware, dbMiddleware, ensureUserProvisioned, requireVerifiedEmail);

// Budget and expenses (BUDGET-01): /:tripId/budget[/rates/:currency] and /:tripId/expenses[/:id].
// Mounted here so the auth chain above applies; owner only.
tripsRoute.route('/:tripId', budgetRoute);

// The uploaded cover picture (0033): /:tripId/cover. Reading is for everyone on the trip, writing for the owner.
tripsRoute.route('/:tripId', coverRoute);

// The calendar subscription link (EXPORT-02): /:tripId/calendar[/reset]. Owner only. The public feed itself
// is routes/calendar.ts, mounted outside this router because its credential is the token in the path.
tripsRoute.route('/:tripId', calendarLinkRoute);

// Invite links (0040, docs/design/INVITATIONS.md): /:tripId/invite-links[/:linkId], owner only; joining with one is
// POST /invitations/link below, for anybody signed in.
tripsRoute.route('/:tripId', inviteLinksRoute);

// Ownership checks (trip → destination → day → activity) are single-JOIN
// queries in db/queries/ownership.ts (M-02). A resource that exists but
// belongs to someone else answers the same 404 as one that does not exist
// (SEC-22); 401 (no/invalid token) is decided earlier by authMiddleware.

// COLLAB-01: every handler below resolves the caller's role ONCE through db/queries/ownership.ts with the
// action it is about to perform (the action table is db/queries/access.ts). No access at all answers the
// same 404 as a missing resource; a role that lacks the action answers 403 `insufficient_role`.
// tests/collaboration-matrix.test.ts fails when a route here is missing from its role x action matrix.

/** The response for a failed ownership check: 404 for no access (SEC-22), 403 for a role that is not enough. */
function denied(c: Context, result: OwnershipError, notFound: string) {
  if (result.error === 'forbidden') {
    return problem(c, 403, 'insufficient_role', { error: 'Your role on this trip does not allow this', extensions: { role: result.role } });
  }
  return problem(c, 404, 'not_found', { error: notFound });
}

/**
 * DB-03: what a create answers when the trip's write lock was not granted. `gone`: the trip was deleted meanwhile, the
 * same 409 `conflict` the foreign key gave before (M-09). `not_writer`: the caller lost the right to write between the
 * route's role check and the write, answered like a trip they cannot see (SEC-22). Never stored by an idempotent create.
 */
function lostAccess(kind: 'gone' | 'not_writer', notFound: string): CreateResult {
  if (kind === 'gone') return { status: 409, body: problemBody(409, 'conflict', { error: 'Conflict' }) };
  return { status: 404, body: problemBody(404, 'not_found', { error: notFound }) };
}

const sendCreated = sendCreateResult;

/** BE-08 point 6: said to the person when a reorder does not list the day's places (API_STATUS_V2). */
export const ORDERING_MISMATCH_MESSAGE = 'The places of this day changed since this order was made. Reload and try again.';

/** The first id that a list names twice, or undefined. */
function firstRepeated(ids: readonly number[]): number | undefined {
  const seen = new Set<number>();
  for (const id of ids) {
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return undefined;
}

// ===========================================================================
// TRIPS
// ===========================================================================

/**
 * GET /api/trips
 * Returns all trips belonging to the authenticated user, each with a card summary
 * (destination_count, day_count, activity_count and the ordered `route`) instead of the nested tree.
 */
tripsRoute.get('/', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  // BE-08 point 8: `limit` and `cursor` with API_STATUS_V2; without them (or without the flag) the whole list, as before.
  const page = readPage(c);
  if (page instanceof Response) return page;

  const userTrips = await getTripListByUser(db, userId);
  if (page.kind === 'page') {
    const cut = slicePage(sortForPages(userTrips, createdKey, true), createdKey, page, true);
    return sendPage(c, cut.page, cut.next, page.limit);
  }
  const response: ApiResponse<typeof userTrips> = { success: true, data: userTrips };
  return c.json(response);
});

/**
 * POST /api/trips
 * Creates a new trip for the authenticated user.
 */
tripsRoute.post('/', rateLimit(POLICIES.tripCreatePerUser), zValidator('json', CreateTripSchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const body = c.req.valid('json');

  const trip = await createTrip(db, userId, body);
  recordEvent(c, 'trip_created', { sub: c.get('user').sub });
  if (trip.is_public) recordEvent(c, 'trip_shared', { sub: c.get('user').sub });
  const response: ApiResponse<typeof trip> = { success: true, data: trip };
  setLocation(c, 'trips', trip.id);
  return c.json(response, 201);
});

/** A whole imported trip is a few tens of KB; this is well under the global 1 MB cap. */
const IMPORT_MAX_BODY_BYTES = 256 * 1024;

/**
 * POST /api/trips/import
 * Creates a complete trip (destinations, hotels, days, activities) from one validated body, in one
 * all-or-nothing write. The server does not know or care that a model drafted it: the body is held
 * to the same field rules as hand-typed data plus size and date-coherence limits
 * (validation/import.ts). The trip is always private and owned by the caller.
 */
tripsRoute.post(
  '/import',
  rateLimit(POLICIES.tripImportPerUser),
  bodyLimit({
    maxSize: IMPORT_MAX_BODY_BYTES,
    onError: (c) => problem(c, 413, 'payload_too_large', { error: 'Payload too large' }),
  }),
  zValidator('json', ImportTripSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const result = await importTrip(db, userId, c.req.valid('json'));
    const response: ApiResponse<typeof result.trip & { counts: typeof result.counts }> = {
      success: true,
      data: { ...result.trip, counts: result.counts },
    };
    setLocation(c, 'trips', result.trip.id);
    return c.json(response, 201);
  },
);

/**
 * GET /api/trips/shared
 * Trips other people own and the caller collaborates on (accepted invitations), each with the caller's
 * `role` and the owner's display name. Distinct from GET /api/trips, which stays "my own trips".
 */
tripsRoute.get('/shared', async (c) => {
  const page = readPage(c); // BE-08 point 8, as GET /trips
  if (page instanceof Response) return page;
  const shared = await getSharedTripListByUser(c.get('db'), c.get('dbUserId'));
  if (page.kind === 'page') {
    const cut = slicePage(sortForPages(shared, createdKey, true), createdKey, page, true);
    return sendPage(c, cut.page, cut.next, page.limit);
  }
  const response: ApiResponse<typeof shared> = { success: true, data: shared };
  return c.json(response);
});

/**
 * GET /api/trips/invitations
 * Invitations waiting for the caller. Only the invited user ever sees one.
 */
tripsRoute.get('/invitations', async (c) => {
  const invitations = await listMyInvitations(c.get('db'), c.get('dbUserId'));
  const response: ApiResponse<typeof invitations> = { success: true, data: invitations };
  return c.json(response);
});

/**
 * POST /api/trips/invitations/:invitationId/accept   |   .../decline
 * The invited user answers an invitation. Accepting is an authenticated action by the invited account
 * (never a token in a link), so a forwarded e-mail grants nothing. Not theirs, already answered or
 * withdrawn all answer the same 404; the caller's own EXPIRED invitation answers 410 `invitation_expired`.
 */
tripsRoute.post('/invitations/:invitationId/accept', async (c) => {
  const invitationId = parseId(c.req.param('invitationId'));
  if (isNaN(invitationId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }
  const accepted = await acceptInvitation(c.get('db'), invitationId, c.get('dbUserId'));
  if (!accepted) {
    // The caller's OWN invitation whose time ran out is told apart from "not found" (410): they already know
    // it exists, and it tells them to ask for it again. Anyone else's id, or none, stays a plain 404.
    if (await isOwnInvitationExpired(c.get('db'), invitationId, c.get('dbUserId'))) {
      return problem(c, 410, 'invitation_expired', { error: 'This invitation has expired. Ask the owner to send it again.' });
    }
    return problem(c, 404, 'not_found', { error: 'Invitation not found' });
  }
  notifyAccepted(c, c.get('db'), { collaboratorId: invitationId });
  const response: ApiResponse<typeof accepted> = { success: true, data: accepted };
  return c.json(response);
});

/**
 * POST /api/trips/invitations/link   { token }
 * Join a trip with an invite link (0040, docs/design/INVITATIONS.md): routes/invite-links.ts, joinInviteLinkHandler.
 */
tripsRoute.post(
  '/invitations/link',
  rateLimit(POLICIES.inviteLinkJoinPerIp, POLICIES.inviteLinkJoinPerUser),
  joinInviteLinkValidator,
  (c) => joinInviteLinkHandler(c),
);

tripsRoute.post('/invitations/:invitationId/decline', async (c) => {
  const invitationId = parseId(c.req.param('invitationId'));
  if (isNaN(invitationId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }
  if (!(await declineInvitation(c.get('db'), invitationId, c.get('dbUserId')))) {
    return problem(c, 404, 'not_found', { error: 'Invitation not found' });
  }
  const response: ApiResponse<never> = { success: true, message: 'Invitation declined' };
  return c.json(response);
});

/**
 * GET /api/trips/invitations/settings   |   PUT /api/trips/invitations/settings   { block_all?, email_notifications? }
 * The invitee's "stop inviting me" switches (COLLAB-02): block everyone, the owners blocked one by one, and whether
 * invitation e-mails reach them at all.
 * Only about the caller; nothing here tells an owner anything.
 */
tripsRoute.get('/invitations/settings', async (c) => {
  const blocks = await getInvitationBlocks(c.get('db'), c.get('dbUserId'));
  const response: ApiResponse<typeof blocks> = { success: true, data: blocks };
  return c.json(response);
});

tripsRoute.put('/invitations/settings', zValidator('json', InvitationSettingsSchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const body = c.req.valid('json');
  if (body.block_all !== undefined) await setBlockAll(db, userId, body.block_all);
  if (body.email_notifications !== undefined) await setCollabEmails(db, userId, body.email_notifications);
  const blocks = await getInvitationBlocks(db, userId);
  const response: ApiResponse<typeof blocks> = { success: true, data: blocks };
  return c.json(response);
});

/**
 * POST /api/trips/invitations/:invitationId/block
 * Decline and block: the owner of the caller's own pending invitation can no longer invite them, and every
 * pending invitation from that owner is withdrawn. Not the caller's invitation, or not pending: the same 404.
 */
tripsRoute.post('/invitations/:invitationId/block', async (c) => {
  const invitationId = parseId(c.req.param('invitationId'));
  if (isNaN(invitationId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }
  if (!(await blockInviterOf(c.get('db'), invitationId, c.get('dbUserId')))) {
    return problem(c, 404, 'not_found', { error: 'Invitation not found' });
  }
  const response: ApiResponse<never> = { success: true, message: 'Invitations from this owner are blocked' };
  return c.json(response);
});

/** DELETE /api/trips/invitations/blocks/:blockId — stop blocking one owner. Nothing is recreated. */
tripsRoute.delete('/invitations/blocks/:blockId', async (c) => {
  const blockId = parseId(c.req.param('blockId'));
  if (isNaN(blockId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }
  if (!(await unblockOwner(c.get('db'), blockId, c.get('dbUserId')))) {
    return problem(c, 404, 'not_found', { error: 'Block not found' });
  }
  const response: ApiResponse<never> = { success: true, message: 'Block removed' };
  return c.json(response);
});

/**
 * GET /api/trips/transfers
 * Ownership offers waiting for the caller (COLLAB-02): trips whose owner offered them to the caller, who is still
 * an accepted member. Only the recipient ever sees one.
 */
tripsRoute.get('/transfers', async (c) => {
  const offers = await listIncomingTransfers(c.get('db'), c.get('dbUserId'));
  const response: ApiResponse<typeof offers> = { success: true, data: offers };
  return c.json(response);
});

/**
 * POST /api/trips/transfers/:tripId/accept   |   .../decline
 * The recipient answers an ownership offer. Accepting is one atomic statement (db/queries/transfers.ts): the trip,
 * with its budget and booking references, becomes the caller's; the former owner stays on as an editor; the public
 * link goes private with a new address and the calendar link is switched off. Not theirs, already answered,
 * withdrawn, or no longer valid (the owner changed, the caller left): the same 404; their own EXPIRED offer: 410.
 */
tripsRoute.post('/transfers/:tripId/accept', async (c) => {
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }
  const db = c.get('db');
  const userId = c.get('dbUserId');
  if (!(await acceptTransfer(db, tripId, userId))) {
    if (await isOwnTransferExpired(db, tripId, userId)) {
      return problem(c, 410, 'transfer_expired', { error: 'This offer has expired. Ask the owner to make it again.' });
    }
    return problem(c, 404, 'not_found', { error: 'Offer not found' });
  }
  const response: ApiResponse<{ trip_id: number }> = { success: true, data: { trip_id: tripId } };
  return c.json(response);
});

tripsRoute.post('/transfers/:tripId/decline', async (c) => {
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }
  if (!(await declineTransfer(c.get('db'), tripId, c.get('dbUserId')))) {
    return problem(c, 404, 'not_found', { error: 'Offer not found' });
  }
  const response: ApiResponse<never> = { success: true, message: 'Offer declined' };
  return c.json(response);
});

/**
 * GET /api/trips/:tripId
 * Returns a single trip with full nested details (destinations → hotel, days → activities) and the
 * caller's `role` and `permissions` on it. Owner or accepted collaborator; anyone else 404.
 */
tripsRoute.get('/:tripId', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));

  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }

  const trip = await getTripById(db, tripId, userId);
  if (!trip) {
    return problem(c, 404, 'not_found', { error: 'Trip not found' });
  }
  // A collaborator is told whose trip it is (the same display name the people list shows them), so the read-only
  // note can name the owner. The owner needs no such line.
  const owner_name = trip.role === 'owner' ? undefined : await getTripOwnerName(db, tripId);
  const response: ApiResponse<typeof trip & { permissions: Action[]; owner_name?: string }> = {
    success: true,
    data: { ...trip, permissions: permissionsOf(trip.role), ...(owner_name === undefined ? {} : { owner_name }) },
  };
  return c.json(response);
});

/**
 * PATCH /api/trips/:tripId
 * Updates the trip's own facts (name, dates, countries, cover) and its visibility. Owner only: the trip's
 * facts are what the owner decides, and editors work on its content (destinations, days, activities, hotel).
 */
tripsRoute.patch(
  '/:tripId',
  zValidator('json', UpdateTripSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const body = c.req.valid('json');

    if (isNaN(tripId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
    }

    // Visibility needs `share`, every other field `edit_trip`; a body that mixes them needs both.
    const needed: Action[] = [];
    if (Object.keys(body).some((k) => k !== 'is_public')) needed.push('edit_trip');
    if ('is_public' in body) needed.push('share');
    for (const action of needed) {
      const access = await resolveTrip(db, tripId, userId, action);
      if ('error' in access) return denied(c, access, 'Trip not found');
    }

    // SV-04: the trip's facts carry a version (0037). Only the owner writes them, so If-Match is honoured, not required:
    // a stale one is 409 `stale_trip` and writes nothing, none writes as before.
    const pre = optionalIfMatch(c);
    if (pre instanceof Response) return pre;

    // Sharing is the moment is_public turns on, not every save of an already shared trip.
    const wasPublic = body.is_public === true ? await getTripIsPublic(db, tripId, userId) : undefined;
    const updated =
      pre.expected === null ? await updateTrip(db, tripId, userId, body) : await updateTrip(db, tripId, userId, body, pre.expected);
    if (!updated) {
      // Review round 3, item 2: deleted between the check and the write is the 404, not a stale version.
      const gone = () => problem(c, 404, 'not_found', { error: 'Trip not found' });
      return pre.expected !== null ? staleOrGone(c, db, { kind: 'trip', id: tripId }, gone) : gone();
    }
    if (wasPublic === false) recordEvent(c, 'trip_shared', { sub: c.get('user').sub });
    setEtag(c, updated.version);
    const response: ApiResponse<typeof updated> = { success: true, data: updated };
    return c.json(response);
  },
);

/**
 * POST /api/trips/:tripId/share/revoke
 * Unpublishes the trip and gives it a NEW public_slug, so the old link stops working for good
 * (it answers 404 like any unknown slug) and sharing again produces a different link (F8).
 * Returns the updated trip.
 */
tripsRoute.post('/:tripId/share/revoke', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));

  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }

  // Same rule as turning sharing on: `share` is an owner action (a member gets 403 insufficient_role).
  const access = await resolveTrip(db, tripId, userId, 'share');
  if ('error' in access) return denied(c, access, 'Trip not found');

  const updated = await revokeTripShare(db, tripId, userId);
  if (!updated) {
    return problem(c, 404, 'not_found', { error: 'Trip not found' });
  }
  const response: ApiResponse<typeof updated> = { success: true, data: updated };
  return c.json(response);
});

/**
 * DELETE /api/trips/:tripId
 * Deletes a trip (and, with it, its collaborators). Owner only.
 */
tripsRoute.delete('/:tripId', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));

  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }

  // Owner only: a collaborator who tries gets 403, anyone without a role 404.
  const access = await resolveTrip(db, tripId, userId, 'delete_trip');
  if ('error' in access) return denied(c, access, 'Trip not found');

  // SV-04: If-Match honoured, like the PATCH: a delete based on an old view of the trip removes nothing.
  const pre = optionalIfMatch(c);
  if (pre instanceof Response) return pre;
  if (!(await deleteTrip(db, tripId, userId, pre.expected ?? undefined))) {
    const gone = () => problem(c, 404, 'not_found', { error: 'Trip not found' });
    return pre.expected !== null ? staleOrGone(c, db, { kind: 'trip', id: tripId }, gone) : gone();
  }
  recordEvent(c, 'trip_deleted', { sub: c.get('user').sub });
  const response: ApiResponse<never> = { success: true, message: 'Trip deleted' };
  return c.json(response);
});

// ===========================================================================
// DESTINATIONS
// ===========================================================================

/**
 * GET /api/trips/:tripId/destinations
 * Returns all destinations for a trip.
 */
tripsRoute.get('/:tripId/destinations', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));

  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }

  // SEC-22: a foreign trip is reported exactly like a missing one.
  const access = await resolveTrip(db, tripId, userId, 'read');
    if ('error' in access) return denied(c, access, 'Trip not found');

  const dests = await getDestinationsByTrip(db, tripId);
  const response: ApiResponse<typeof dests> = { success: true, data: dests };
  return c.json(response);
});

/**
 * POST /api/trips/:tripId/destinations
 * Adds a destination to a trip.
 */
tripsRoute.post(
  '/:tripId/destinations',
  zValidator('json', CreateDestinationSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const body = c.req.valid('json');

    if (isNaN(tripId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
    }

    const access = await resolveTrip(db, tripId, userId, 'edit_content');
    if ('error' in access) return denied(c, access, 'Trip not found');

    // DB-03: the insert runs under the trip's write lock, after checking again that the caller may still edit.
    const create = async (handle: typeof db): Promise<CreateResult> => {
      const out = await withTripWriteLock(handle, tripId, userId, 'content', (t) =>
        withinTripQuota(t, tripId, 'destinations', () => createDestination(t, tripId, { ...body, zoom_level: body.zoom_level ?? undefined })),
      );
      if (out.kind !== 'ok') return lostAccess(out.kind, 'Trip not found');
      if (out.value instanceof TripQuotaExceeded) return { status: 422, body: quotaProblem(out.value) };
      const response: ApiResponse<typeof out.value> = { success: true, data: out.value };
      return { status: 201, body: response, location: locationOf('trips', tripId, 'destinations', out.value.id) };
    };

    // FP-03: the editor retries a create whose answer it lost; with an `Idempotency-Key` the retry creates nothing.
    const key = readIdempotencyKey(c);
    if (key.kind === 'invalid') return invalidKeyResponse(c);
    if (key.kind === 'key') return respondIdempotent(c, db, userId, key.value, body, create);
    return sendCreated(c, await create(db));
  },
);

/**
 * PATCH /api/trips/:tripId/destinations/:destId
 * Updates a destination.
 */
tripsRoute.patch(
  '/:tripId/destinations/:destId',
  zValidator('json', UpdateDestinationSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const body = c.req.valid('json');

    if (isNaN(tripId) || isNaN(destId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDestination(db, tripId, destId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Destination not found');

    // COLLAB-02: a save says which version of the row it saw (If-Match); a different one is somebody else's change.
    const pre = await checkPrecondition(c, db, tripId, result.role, result.dest.version);
    if (pre instanceof Response) return pre;
    const updated = await updateDestination(db, destId, body, pre.expected ?? undefined, { tripId, userId });
    if (!updated) {
      // Deleted (e.g. with its trip) between the ownership check and the write: the 404, also with If-Match (review
      // round 3, item 2). Still there: the stored version moved after the check, a stale save.
      const gone = () => problem(c, 404, 'not_found', { error: 'Destination not found' });
      return pre.expected !== null ? staleOrGone(c, db, { kind: 'destination', id: destId }, gone) : gone();
    }
    setEtag(c, updated.version);
    const response: ApiResponse<typeof updated> = { success: true, data: updated };
    return c.json(response);
  },
);

/**
 * DELETE /api/trips/:tripId/destinations/:destId
 * Removes a destination (cascades to hotel, days, activities).
 */
tripsRoute.delete(
  '/:tripId/destinations/:destId',
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));

    if (isNaN(tripId) || isNaN(destId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDestination(db, tripId, destId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Destination not found');

    // SV-02 / B1: a delete says which version it saw, like a save; the destination takes its days and activities with it.
    const pre = await checkPrecondition(c, db, tripId, result.role, result.dest.version);
    if (pre instanceof Response) return pre;
    const gone = await deleteDestination(db, destId, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } });
    if (!gone) {
      const notFound = () => denied(c, { error: 'not_found' }, 'Destination not found');
      return pre.expected !== null ? staleOrGone(c, db, { kind: 'destination', id: destId }, notFound) : notFound();
    }
    const response: ApiResponse<never> = { success: true, message: 'Destination deleted' };
    return c.json(response);
  },
);

// ===========================================================================
// DAYS
// ===========================================================================

/**
 * GET /api/trips/:tripId/destinations/:destId/days
 * Returns all days for a destination.
 */
tripsRoute.get(
  '/:tripId/destinations/:destId/days',
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));

    if (isNaN(tripId) || isNaN(destId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDestination(db, tripId, destId, userId, 'read');
    if ('error' in result) return denied(c, result, 'Destination not found');

    const dayList = await getDaysByDestination(db, destId);
    const response: ApiResponse<typeof dayList> = { success: true, data: dayList };
    return c.json(response);
  },
);

/**
 * POST /api/trips/:tripId/destinations/:destId/days
 * Adds a day to a destination.
 */
tripsRoute.post(
  '/:tripId/destinations/:destId/days',
  zValidator('json', CreateDaySchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const body = c.req.valid('json');

    if (isNaN(tripId) || isNaN(destId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDestination(db, tripId, destId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Destination not found');

    // DB-03: the insert runs under the trip's write lock, after checking again that the caller may still edit.
    const create = async (handle: typeof db): Promise<CreateResult> => {
      const out = await withTripWriteLock(handle, tripId, userId, 'content', (t) =>
        withinTripQuota(t, tripId, 'days', () => createDay(t, destId, body)),
      );
      if (out.kind !== 'ok') return lostAccess(out.kind, 'Destination not found');
      if (out.value instanceof TripQuotaExceeded) return { status: 422, body: quotaProblem(out.value) };
      const response: ApiResponse<typeof out.value> = { success: true, data: out.value };
      return { status: 201, body: response, location: locationOf('trips', tripId, 'destinations', destId, 'days', out.value.id) };
    };

    // FP-03: as for destinations and activities, a retried create with the same key creates nothing.
    const key = readIdempotencyKey(c);
    if (key.kind === 'invalid') return invalidKeyResponse(c);
    if (key.kind === 'key') return respondIdempotent(c, db, userId, key.value, body, create);
    return sendCreated(c, await create(db));
  },
);

/**
 * PATCH /api/trips/:tripId/destinations/:destId/days/:dayId
 * Updates a day.
 */
tripsRoute.patch(
  '/:tripId/destinations/:destId/days/:dayId',
  zValidator('json', UpdateDaySchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const dayId = parseId(c.req.param('dayId'));
    const body = c.req.valid('json');

    if (isNaN(tripId) || isNaN(destId) || isNaN(dayId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDay(db, tripId, destId, dayId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Day not found');

    // COLLAB-02: a save says which version of the row it saw (If-Match); a different one is somebody else's change.
    const pre = await checkPrecondition(c, db, tripId, result.role, result.day.version);
    if (pre instanceof Response) return pre;
    const updated = await updateDay(db, dayId, body, pre.expected ?? undefined, { tripId, userId });
    if (!updated) {
      // Deleted (e.g. with its trip) between the ownership check and the write: the 404, also with If-Match (review
      // round 3, item 2). Still there: the stored version moved after the check, a stale save.
      const gone = () => problem(c, 404, 'not_found', { error: 'Day not found' });
      return pre.expected !== null ? staleOrGone(c, db, { kind: 'day', id: dayId }, gone) : gone();
    }
    setEtag(c, updated.version);
    const response: ApiResponse<typeof updated> = { success: true, data: updated };
    return c.json(response);
  },
);

/**
 * DELETE /api/trips/:tripId/destinations/:destId/days/:dayId
 * Removes a day (cascades to activities).
 */
tripsRoute.delete(
  '/:tripId/destinations/:destId/days/:dayId',
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const dayId = parseId(c.req.param('dayId'));

    if (isNaN(tripId) || isNaN(destId) || isNaN(dayId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDay(db, tripId, destId, dayId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Day not found');

    const pre = await checkPrecondition(c, db, tripId, result.role, result.day.version);
    if (pre instanceof Response) return pre;
    const gone = await deleteDay(db, dayId, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } });
    if (!gone) {
      const notFound = () => denied(c, { error: 'not_found' }, 'Day not found');
      return pre.expected !== null ? staleOrGone(c, db, { kind: 'day', id: dayId }, notFound) : notFound();
    }
    const response: ApiResponse<never> = { success: true, message: 'Day deleted' };
    return c.json(response);
  },
);

// ===========================================================================
// ACTIVITIES
// ===========================================================================

/**
 * GET /api/trips/:tripId/destinations/:destId/days/:dayId/activities
 * Returns all activities for a day.
 */
tripsRoute.get(
  '/:tripId/destinations/:destId/days/:dayId/activities',
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const dayId = parseId(c.req.param('dayId'));

    if (isNaN(tripId) || isNaN(destId) || isNaN(dayId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDay(db, tripId, destId, dayId, userId, 'read');
    if ('error' in result) return denied(c, result, 'Day not found');

    const acts = await getActivitiesByDay(db, dayId);
    const response: ApiResponse<typeof acts> = { success: true, data: acts };
    return c.json(response);
  },
);

/**
 * POST /api/trips/:tripId/destinations/:destId/days/:dayId/activities
 * Adds an activity to a day.
 */
tripsRoute.post(
  '/:tripId/destinations/:destId/days/:dayId/activities',
  zValidator('json', CreateActivitySchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const dayId = parseId(c.req.param('dayId'));
    const body = c.req.valid('json');

    if (isNaN(tripId) || isNaN(destId) || isNaN(dayId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDay(db, tripId, destId, dayId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Day not found');

    // DB-03: the insert runs under the trip's write lock, after checking again that the caller may still edit.
    const create = async (handle: typeof db): Promise<CreateResult> => {
      const out = await withTripWriteLock(handle, tripId, userId, 'content', (t) =>
        withinTripQuota(t, tripId, 'activities', () => createActivity(t, dayId, body, userId)),
      );
      if (out.kind !== 'ok') return lostAccess(out.kind, 'Day not found');
      if (out.value instanceof TripQuotaExceeded) return { status: 422, body: quotaProblem(out.value) };
      const response: ApiResponse<typeof out.value> = { success: true, data: out.value };
      return {
        status: 201,
        body: response,
        location: locationOf('trips', tripId, 'destinations', destId, 'days', dayId, 'activities', out.value.id),
      };
    };

    // WP-11: with an `Idempotency-Key` a repeat of the same request answers the first answer and creates nothing.
    const key = readIdempotencyKey(c);
    if (key.kind === 'invalid') return invalidKeyResponse(c);
    if (key.kind === 'key') return respondIdempotent(c, db, userId, key.value, body, create);
    return sendCreated(c, await create(db));
  },
);

/**
 * PATCH /api/trips/:tripId/destinations/:destId/days/:dayId/activities/:actId
 * Updates an activity.
 */
tripsRoute.patch(
  '/:tripId/destinations/:destId/days/:dayId/activities/:actId',
  zValidator('json', UpdateActivitySchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const dayId = parseId(c.req.param('dayId'));
    const actId = parseId(c.req.param('actId'));
    const body = c.req.valid('json');

    if (isNaN(tripId) || isNaN(destId) || isNaN(dayId) || isNaN(actId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveActivity(db, tripId, destId, dayId, actId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Activity not found');

    // COLLAB-02: a save says which version of the row it saw (If-Match); a different one is somebody else's change.
    const pre = await checkPrecondition(c, db, tripId, result.role, result.act.version);
    if (pre instanceof Response) return pre;
    const updated = await updateActivity(db, actId, body, pre.expected ?? undefined, { tripId, userId });
    if (!updated) {
      // Deleted (e.g. with its trip) between the ownership check and the write: the 404, also with If-Match (review
      // round 3, item 2). Still there: the stored version moved after the check, a stale save.
      const gone = () => problem(c, 404, 'not_found', { error: 'Activity not found' });
      return pre.expected !== null ? staleOrGone(c, db, { kind: 'activity', id: actId }, gone) : gone();
    }
    setEtag(c, updated.version);
    const response: ApiResponse<typeof updated> = { success: true, data: updated };
    return c.json(response);
  },
);

/**
 * DELETE /api/trips/:tripId/destinations/:destId/days/:dayId/activities/:actId
 * Deletes an activity.
 */
tripsRoute.delete(
  '/:tripId/destinations/:destId/days/:dayId/activities/:actId',
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const dayId = parseId(c.req.param('dayId'));
    const actId = parseId(c.req.param('actId'));

    if (isNaN(tripId) || isNaN(destId) || isNaN(dayId) || isNaN(actId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveActivity(db, tripId, destId, dayId, actId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Activity not found');

    const pre = await checkPrecondition(c, db, tripId, result.role, result.act.version);
    if (pre instanceof Response) return pre;
    const gone = await deleteActivity(db, actId, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } });
    if (!gone) {
      const notFound = () => denied(c, { error: 'not_found' }, 'Activity not found');
      return pre.expected !== null ? staleOrGone(c, db, { kind: 'activity', id: actId }, notFound) : notFound();
    }
    const response: ApiResponse<never> = { success: true, message: 'Activity deleted' };
    return c.json(response);
  },
);

/**
 * POST /api/trips/:tripId/destinations/:destId/days/:dayId/activities/reorder
 * Reorders activities within a day.
 */
tripsRoute.post(
  '/:tripId/destinations/:destId/days/:dayId/activities/reorder',
  zValidator('json', ReorderActivitiesSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const dayId = parseId(c.req.param('dayId'));
    const body = c.req.valid('json');

    if (isNaN(tripId) || isNaN(destId) || isNaN(dayId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }
    // BE-08 point 6: with API_STATUS_V2 a list that names a place twice is a malformed body, 422 like any other, before
    // anything is read. Off, it stays the 400 below.
    const v2 = apiStatusV2(c.env);
    const twice = v2 ? firstRepeated(body.ordered_ids) : undefined;
    if (twice !== undefined) {
      return problem(c, 422, 'invalid_order', {
        error: 'ordered_ids lists a place more than once',
        extensions: { issues: [{ path: 'ordered_ids', code: 'duplicate_id', message: 'lists a place more than once', params: { id: twice } }] },
      });
    }

    const result = await resolveDay(db, tripId, destId, dayId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Day not found');

    // SV-04: the order of the day's places has its own version (days.order_version, 0037), required like the rows people
    // edit together: a reorder based on an old order is 409 `stale_trip`, none from an editor is 428. Its own counter, so
    // a drag never stales a label edit of the day, nor the trip.
    const pre = await checkPrecondition(c, db, tripId, result.role, result.day.order_version);
    if (pre instanceof Response) return pre;

    try {
      const out = await withTripWriteLock(db, tripId, userId, 'content', async (t) => {
        const version = await claimDayOrder(t, dayId, pre.expected);
        if (version === null) return null;
        // Review round 3, item 1: the order only moves on when the places did. A refused list (thrown before any write)
        // or a reorder that touched nothing gives the claim back, so other clients' ETags stay valid. In a transaction
        // the throw also rolls it back; without one (Neon HTTP) the release is what undoes it.
        let reordered: Awaited<ReturnType<typeof reorderActivities>>;
        try {
          reordered = await reorderActivities(t, dayId, body.ordered_ids, { writer: { tripId, userId } });
        } catch (err) {
          if (err instanceof InvalidActivityOrderError) await releaseDayOrder(t, dayId, version);
          throw err;
        }
        if (reordered.length === 0 && body.ordered_ids.length > 0) await releaseDayOrder(t, dayId, version);
        return { version, reordered };
      });
      if (out.kind !== 'ok') return sendCreated(c, lostAccess(out.kind, 'Day not found'));
      if (out.value === null) {
        const notFound = () => denied(c, { error: 'not_found' }, 'Day not found');
        return pre.expected !== null ? staleOrGone(c, db, { kind: 'day', id: dayId }, notFound) : notFound();
      }
      const { version, reordered } = out.value;
      if (reordered.length === 0 && body.ordered_ids.length > 0) {
        // The caller lost the right to edit between the role check and the write (DB-03): nothing was reordered.
        return denied(c, { error: 'not_found' }, 'Day not found');
      }
      setEtag(c, version);
      const response: ApiResponse<typeof reordered> = { success: true, data: reordered };
      return c.json(response);
    } catch (err) {
      if (err instanceof InvalidActivityOrderError) {
        // BE-08 point 6: the list is not the day's places (one was added, removed or moved meanwhile, or is not of this
        // day): with API_STATUS_V2 a 409 the client resolves by reloading. Off, the 400 with the raw message of before.
        if (v2) return problem(c, 409, 'ordering_mismatch', { error: ORDERING_MISMATCH_MESSAGE, instance: true });
        return problem(c, 400, 'invalid_order', { error: err.message });
      }
      throw err; // M-09: logged by the global onError handler
    }
  },
);

/**
 * POST /api/trips/:tripId/destinations/:destId/days/:dayId/activities/:actId/move
 * Moves an activity to another day of the same trip ({ target_day_id, index? })
 * and renumbers both days in one statement. The source is checked through the
 * full ownership cascade; the target must be a day of the same (owned) trip.
 */
tripsRoute.post(
  '/:tripId/destinations/:destId/days/:dayId/activities/:actId/move',
  zValidator('json', MoveActivitySchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const dayId = parseId(c.req.param('dayId'));
    const actId = parseId(c.req.param('actId'));
    const body = c.req.valid('json');

    if (isNaN(tripId) || isNaN(destId) || isNaN(dayId) || isNaN(actId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const source = await resolveActivity(db, tripId, destId, dayId, actId, userId, 'edit_content');
    if ('error' in source) return denied(c, source, 'Activity not found');

    // An If-Match on a move is honoured (SV-02): a place edited since the client saw it is not moved (409). It is not
    // required, and a move does not bump the version (row-versions.test.ts: a neighbour's next save stays good).
    const pre = optionalIfMatch(c);
    if (pre instanceof Response) return pre;

    if (body.target_day_id === dayId) {
      // Within a day the order is changed by /reorder; a move must change the day.
      return problem(c, 422, 'validation_error', { error: 'Validation failed', extensions: { issues: [apiIssue('target_day_id', 'same_day', 'Must be a different day than the current one')] } });
    }

    const target = await resolveTripDay(db, tripId, body.target_day_id, userId, 'edit_content');
    if ('error' in target) return denied(c, target, 'Target day not found');

    const moved = await moveActivityToDay(db, {
      tripId,
      actId,
      fromDayId: dayId,
      targetDayId: body.target_day_id,
      index: body.index,
    }, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } });
    if (!moved && pre.expected !== null) {
      return staleOrGone(c, db, { kind: 'activity', id: actId }, () => problem(c, 404, 'not_found', { error: 'Activity not found' }));
    }
    if (!moved) {
      // Deleted or moved by a concurrent request between the check and the write.
      return problem(c, 404, 'not_found', { error: 'Activity not found' });
    }
    const response: ApiResponse<typeof moved> = { success: true, data: moved };
    return c.json(response);
  },
);

// ===========================================================================
// PLACE BANK (0039, docs/design/PLACE-BANK.md): ideas of a trip without a day
// ===========================================================================

/** The bank of a trip: every member reads it (GET /trips/:id carries it too). */
tripsRoute.get('/:tripId/bank', async (c) => {
  const db = c.get('db');
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  const result = await resolveTrip(db, tripId, c.get('dbUserId'), 'read');
  if ('error' in result) return denied(c, result, 'Trip not found');
  const response: ApiResponse<Awaited<ReturnType<typeof getBankPlaces>>> = { success: true, data: await getBankPlaces(db, tripId) };
  return c.json(response);
});

/** Add an idea. Content (owner and editor), at most TRIP_QUOTAS.bank_places per trip, `Idempotency-Key` honoured. */
tripsRoute.post('/:tripId/bank', zValidator('json', CreateBankPlaceSchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const body = c.req.valid('json');
  if (isNaN(tripId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });

  const result = await resolveTrip(db, tripId, userId, 'edit_content');
  if ('error' in result) return denied(c, result, 'Trip not found');

  const create = async (handle: typeof db): Promise<CreateResult> => {
    // The city (0043) is checked under the trip's lock: a city deleted meanwhile is refused, never a foreign-key error.
    const out = await withTripWriteLock(handle, tripId, userId, 'content', async (t) =>
      (await cityOfTrip(t, tripId, body.destination_id)) ? withinTripQuota(t, tripId, 'bank_places', () => createBankPlace(t, tripId, body)) : NOT_A_CITY,
    );
    if (out.kind !== 'ok') return lostAccess(out.kind, 'Trip not found');
    if (out.value === NOT_A_CITY) return { status: 422, body: notACityBody() };
    if (out.value instanceof TripQuotaExceeded) return { status: 422, body: quotaProblem(out.value) };
    const response: ApiResponse<typeof out.value> = { success: true, data: out.value };
    return { status: 201, body: response, location: locationOf('trips', tripId, 'bank', out.value.id) };
  };

  const key = readIdempotencyKey(c);
  if (key.kind === 'invalid') return invalidKeyResponse(c);
  if (key.kind === 'key') return respondIdempotent(c, db, userId, key.value, body, create);
  return sendCreated(c, await create(db));
});

/** An idea's city (0043) must be a city of its trip; none (null or omitted) is the whole trip. */
const NOT_A_CITY = Symbol('not a city of this trip');
async function cityOfTrip(db: Parameters<typeof stopsBelongToTrip>[0], tripId: number, destinationId: number | null | undefined): Promise<boolean> {
  return destinationId === null || destinationId === undefined || stopsBelongToTrip(db, tripId, [destinationId]);
}
function notACityBody() {
  return problemBody(422, 'validation_error', {
    error: 'Validation failed',
    extensions: { issues: [apiIssue('destination_id', 'stop_not_in_trip', 'destination_id must be a city of this trip')] },
  });
}

/**
 * Edit an idea: its name, notes, city (0043) or place. `If-Match` as for a place (required once two people can write); the
 * answer is the idea at its new version, with it as ETag.
 */
tripsRoute.patch('/:tripId/bank/:bankId', zValidator('json', UpdateBankPlaceSchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const bankId = parseId(c.req.param('bankId'));
  const body = c.req.valid('json');
  if (isNaN(tripId) || isNaN(bankId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });

  const result = await resolveTrip(db, tripId, userId, 'edit_content');
  if ('error' in result) return denied(c, result, 'Idea not found');
  const idea = await getBankPlace(db, tripId, bankId);
  if (!idea) return problem(c, 404, 'not_found', { error: 'Idea not found' });

  const pre = await checkPrecondition(c, db, tripId, result.role, idea.version);
  if (pre instanceof Response) return pre;
  const out = await withTripWriteLock(db, tripId, userId, 'content', async (t) =>
    (await cityOfTrip(t, tripId, body.destination_id))
      ? updateBankPlace(t, tripId, bankId, body, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } })
      : NOT_A_CITY,
  );
  if (out.kind === 'gone') return problem(c, 409, 'conflict', { error: 'Conflict' });
  if (out.kind !== 'ok') return problem(c, 404, 'not_found', { error: 'Idea not found' });
  if (out.value === NOT_A_CITY) {
    return problem(c, 422, 'validation_error', { error: 'Validation failed', extensions: { issues: [apiIssue('destination_id', 'stop_not_in_trip', 'destination_id must be a city of this trip')] } });
  }
  if (!out.value) {
    const gone = () => problem(c, 404, 'not_found', { error: 'Idea not found' });
    return pre.expected !== null ? staleOrGone(c, db, { kind: 'bank', id: bankId, tripId }, gone) : gone();
  }
  setEtag(c, out.value.version);
  const response: ApiResponse<typeof out.value> = { success: true, data: out.value };
  return c.json(response);
});

/** Remove an idea. `If-Match` as for a place: required once two people can write. */
tripsRoute.delete('/:tripId/bank/:bankId', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const bankId = parseId(c.req.param('bankId'));
  if (isNaN(tripId) || isNaN(bankId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });

  const result = await resolveTrip(db, tripId, userId, 'edit_content');
  if ('error' in result) return denied(c, result, 'Idea not found');
  const idea = await getBankPlace(db, tripId, bankId);
  if (!idea) return problem(c, 404, 'not_found', { error: 'Idea not found' });

  const pre = await checkPrecondition(c, db, tripId, result.role, idea.version);
  if (pre instanceof Response) return pre;
  const gone = await deleteBankPlace(db, tripId, bankId, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } });
  if (!gone) {
    const notFound = () => problem(c, 404, 'not_found', { error: 'Idea not found' });
    return pre.expected !== null ? staleOrGone(c, db, { kind: 'bank', id: bankId, tripId }, notFound) : notFound();
  }
  const response: ApiResponse<never> = { success: true, message: 'Idea deleted' };
  return c.json(response);
});

/**
 * Give an idea a day: in one transaction the idea leaves the bank and becomes a place of `day_id` (a day of the same trip)
 * at `index` (omitted = last); the answer is the new place (200). `If-Match` is the idea's version, required like a
 * delete, since the idea is gone after. With an `Idempotency-Key` a repeat answers the first answer even though the idea is
 * gone by then (the outbox resends a change whose answer was lost); the checks of the idea and of If-Match run inside.
 */
tripsRoute.post('/:tripId/bank/:bankId/schedule', zValidator('json', ScheduleBankPlaceSchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const bankId = parseId(c.req.param('bankId'));
  const body = c.req.valid('json');
  if (isNaN(tripId) || isNaN(bankId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });

  const result = await resolveTrip(db, tripId, userId, 'edit_content');
  if ('error' in result) return denied(c, result, 'Idea not found');
  const header = optionalIfMatch(c);
  if (header instanceof Response) return header;

  const asResult = async (res: Response): Promise<CreateResult> => ({ status: res.status, body: await res.json() });
  const schedule = async (handle: typeof db): Promise<CreateResult> => {
    const idea = await getBankPlace(handle, tripId, bankId);
    if (!idea) return { status: 404, body: problemBody(404, 'not_found', { error: 'Idea not found' }) };
    const pre = await checkPrecondition(c, handle, tripId, result.role, idea.version);
    if (pre instanceof Response) return asResult(pre);
    const target = await resolveTripDay(handle, tripId, body.day_id, userId, 'edit_content');
    if ('error' in target) return asResult(denied(c, target, 'Target day not found'));

    const out = await withTripWriteLock(handle, tripId, userId, 'content', (t) =>
      withinTripQuota(t, tripId, 'activities', () =>
        scheduleBankPlace(t, { tripId, bankId, dayId: body.day_id, index: body.index, authorId: userId }, {
          expectedVersion: pre.expected ?? undefined,
          writer: { tripId, userId },
        }),
      ),
    );
    if (out.kind !== 'ok') return lostAccess(out.kind, 'Idea not found');
    if (out.value instanceof TripQuotaExceeded) return { status: 422, body: quotaProblem(out.value) };
    if (out.value === null) {
      // The idea moved on (another version) or went away between the read and the write.
      const notFound = () => problem(c, 404, 'not_found', { error: 'Idea not found' });
      return asResult(pre.expected !== null ? await staleOrGone(c, handle, { kind: 'bank', id: bankId, tripId }, notFound) : notFound());
    }
    const response: ApiResponse<typeof out.value> = { success: true, data: out.value };
    return { status: 200, body: response };
  };

  const key = readIdempotencyKey(c);
  if (key.kind === 'invalid') return invalidKeyResponse(c);
  if (key.kind === 'key') return respondIdempotent(c, db, userId, key.value, body, schedule);
  return sendCreated(c, await schedule(db));
});

/**
 * Give a place of a day back to the bank, the way back of /schedule: in one transaction, under the trip's lock, the place
 * is deleted at its version and an idea with its name, place, notes and Maps link is created for its city (0043); the
 * answer is the new idea (200). `If-Match` is the place's version, required like a delete, since the place is gone after.
 * The bank quota counts (422 trip_quota_exceeded, nothing moves). With an `Idempotency-Key` a repeat answers the first
 * answer even though the place is gone by then (the outbox resends a change whose answer was lost); the checks of the place
 * and of If-Match run inside. The viewer gets 403 insufficient_role; a stranger, 404.
 */
tripsRoute.post('/:tripId/destinations/:destId/days/:dayId/activities/:actId/to-bank', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const destId = parseId(c.req.param('destId'));
  const dayId = parseId(c.req.param('dayId'));
  const actId = parseId(c.req.param('actId'));
  if (isNaN(tripId) || isNaN(destId) || isNaN(dayId) || isNaN(actId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });

  const result = await resolveTrip(db, tripId, userId, 'edit_content');
  if ('error' in result) return denied(c, result, 'Activity not found');
  const header = optionalIfMatch(c);
  if (header instanceof Response) return header;

  const asResult = async (res: Response): Promise<CreateResult> => ({ status: res.status, body: await res.json() });
  const toBank = async (handle: typeof db): Promise<CreateResult> => {
    const place = await resolveActivity(handle, tripId, destId, dayId, actId, userId, 'edit_content');
    if ('error' in place) return asResult(denied(c, place, 'Activity not found'));
    const pre = await checkPrecondition(c, handle, tripId, result.role, place.act.version);
    if (pre instanceof Response) return asResult(pre);

    const out = await withTripWriteLock(handle, tripId, userId, 'content', (t) =>
      withinTripQuota(t, tripId, 'bank_places', () =>
        unscheduleActivity(t, { tripId, actId, dayId, destinationId: destId }, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } }),
      ),
    );
    if (out.kind !== 'ok') return lostAccess(out.kind, 'Activity not found');
    if (out.value instanceof TripQuotaExceeded) return { status: 422, body: quotaProblem(out.value) };
    if (out.value === null) {
      // The place moved on (another version) or went away between the read and the write.
      const notFound = () => problem(c, 404, 'not_found', { error: 'Activity not found' });
      return asResult(pre.expected !== null ? await staleOrGone(c, handle, { kind: 'activity', id: actId }, notFound) : notFound());
    }
    const response: ApiResponse<typeof out.value> = { success: true, data: out.value };
    return { status: 200, body: response };
  };

  const key = readIdempotencyKey(c);
  if (key.kind === 'invalid') return invalidKeyResponse(c);
  if (key.kind === 'key') return respondIdempotent(c, db, userId, key.value, {}, toBank);
  return sendCreated(c, await toBank(db));
});

// ===========================================================================
// HOTEL
// ===========================================================================

/**
 * GET /api/trips/:tripId/destinations/:destId/hotel
 * Returns the hotel for a destination, if any.
 */
tripsRoute.get(
  '/:tripId/destinations/:destId/hotel',
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));

    if (isNaN(tripId) || isNaN(destId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDestination(db, tripId, destId, userId, 'read');
    if ('error' in result) return denied(c, result, 'Destination not found');

    const hotelRows = await db
      .select()
      .from(hotels)
      .where(eq(hotels.destination_id, destId))
      .limit(1);

    if (!hotelRows[0]) {
      // Distinguishable from the SEC-22 "Destination not found" 404 so the
      // editor can show an empty form only here (review N1). Safe: this
      // branch is reached only for a destination the caller owns.
      return problem(c, 404, 'hotel_not_found', { error: 'Hotel not found' });
    }

    const response: ApiResponse<typeof hotelRows[0]> = { success: true, data: hotelRows[0] };
    return c.json(response);
  },
);

/**
 * PUT /api/trips/:tripId/destinations/:destId/hotel
 * Creates or replaces the hotel for a destination.
 */
tripsRoute.put(
  '/:tripId/destinations/:destId/hotel',
  zValidator('json', UpsertHotelSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));
    const body = c.req.valid('json');

    if (isNaN(tripId) || isNaN(destId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDestination(db, tripId, destId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Destination not found');

    // COLLAB-02: replacing an existing hotel says which version it saw; creating one has nothing to protect.
    // DB-03: the read of the current hotel, the precondition and the write happen under the trip's write lock, so a
    // hotel created by someone else in between is not silently replaced by a request that never saw it, and a caller
    // whose access was taken away in between writes nothing.
    const out = await withTripWriteLock(db, tripId, userId, 'content', async (t): Promise<Response | Hotel> => {
      const existing = await getHotelByDestination(t, destId);
      const pre = await checkPrecondition(c, t, tripId, result.role, existing?.version ?? null);
      if (pre instanceof Response) return pre;
      if (existing && pre.expected !== null) {
        return (await replaceHotelIfVersion(t, destId, body, pre.expected)) ?? staleTripResponse(c);
      }
      return upsertHotel(t, destId, body);
    });
    if (out.kind !== 'ok') return sendCreated(c, lostAccess(out.kind, 'Destination not found'));
    if (out.value instanceof Response) return out.value;
    const hotel = out.value;
    setEtag(c, hotel.version);
    const response: ApiResponse<typeof hotel> = { success: true, data: hotel };
    return c.json(response);
  },
);

/**
 * DELETE /api/trips/:tripId/destinations/:destId/hotel
 * Removes the hotel for a destination.
 */
tripsRoute.delete(
  '/:tripId/destinations/:destId/hotel',
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const destId = parseId(c.req.param('destId'));

    if (isNaN(tripId) || isNaN(destId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const result = await resolveDestination(db, tripId, destId, userId, 'edit_content');
    if ('error' in result) return denied(c, result, 'Destination not found');

    // No hotel: nothing to delete, answered 200 as before (this DELETE is idempotent). Review round 3, item 2: that holds
    // with an If-Match too, for a hotel deleted meanwhile; a version can only be stale for a hotel that is still there.
    const deleted = () => c.json({ success: true, message: 'Hotel deleted' } satisfies ApiResponse<never>);
    const existing = await getHotelByDestination(db, destId);
    if (!existing) {
      const format = optionalIfMatch(c);
      return format instanceof Response ? format : deleted();
    }
    const pre = await checkPrecondition(c, db, tripId, result.role, existing.version);
    if (pre instanceof Response) return pre;
    const gone = await deleteHotel(db, destId, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } });
    if (!gone && pre.expected !== null) return staleOrGone(c, db, { kind: 'hotel', id: destId }, deleted);
    return deleted();
  },
);

// ===========================================================================
// TRANSIT LEGS (TRANSIT-01)
// ===========================================================================
// A leg connects two stops of one trip. Authorization is the trip cascade: the trip must be the
// caller's (resolveTrip), the leg is always looked up inside that trip, and both stops must belong
// to it. A foreign or missing trip, leg or stop answers the same 404/422 as a missing one (SEC-21/22).
// Booking references (reference_code) are user data: no handler here logs a request or row body.

const TRANSIT_NOT_FOUND = 'Transit not found';

/**
 * Booking references and prices are the owner's private data (the price is budget data, owner only).
 * A collaborator with edit rights can change a leg but neither reads nor writes those fields: they are
 * dropped from their request body and from their answer.
 */
const withoutReference = withoutOwnerFields;

/** 422 in the validation-error shape, so the editor can show it next to the field. */
function transitInvalid(c: Context, path: string, code: RuleCode, message: string, params?: IssueParams) {
  return problem(c, 422, 'validation_error', { error: 'Validation failed', extensions: { issues: [apiIssue(path, code, message, params)] } });
}

/**
 * GET /api/trips/:tripId/transits
 * Legs of the trip in route order.
 */
tripsRoute.get('/:tripId/transits', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));

  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }
  const access = await resolveTrip(db, tripId, userId, 'read');
  if ('error' in access) return denied(c, access, 'Trip not found');

  // Booking references are the owner's private data: a collaborator gets the leg without them.
  const rows = await getTransitsByTrip(db, tripId);
  const legs = can(access.role, 'owner_data') ? rows : rows.map(withoutReference);
  const response: ApiResponse<typeof legs> = { success: true, data: legs };
  return c.json(response);
});

/**
 * POST /api/trips/:tripId/transits
 * Adds a leg between two stops of the trip.
 */
tripsRoute.post('/:tripId/transits', zValidator('json', CreateTransitSchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const body = c.req.valid('json');

  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }
  const access = await resolveTrip(db, tripId, userId, 'edit_content');
  if ('error' in access) return denied(c, access, 'Trip not found');
  if (!(await stopsBelongToTrip(db, tripId, [body.from_destination_id, body.to_destination_id]))) {
    return transitInvalid(c, 'from_destination_id', 'stop_not_in_trip', 'both stops must belong to this trip');
  }

  const owner = can(access.role, 'owner_data');
  // DB-03: the insert runs under the trip's write lock, after checking again that the caller may still edit.
  const created = await withTripWriteLock(db, tripId, userId, 'content', (t) =>
    createTransit(t, tripId, owner ? body : withoutReference(body)),
  );
  if (created.kind !== 'ok') return sendCreated(c, lostAccess(created.kind, 'Trip not found'));
  const out = owner ? created.value : withoutReference(created.value);
  const response: ApiResponse<typeof out> = { success: true, data: out };
  setLocation(c, 'trips', tripId, 'transits', created.value.id);
  return c.json(response, 201);
});

/**
 * PATCH /api/trips/:tripId/transits/:transitId
 * Updates a leg. A PATCH that sends only one of the two times is checked against the stored other.
 */
tripsRoute.patch('/:tripId/transits/:transitId', zValidator('json', UpdateTransitSchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const transitId = parseId(c.req.param('transitId'));
  const body = c.req.valid('json');

  if (isNaN(tripId) || isNaN(transitId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }
  const access = await resolveTrip(db, tripId, userId, 'edit_content');
  if ('error' in access) return denied(c, access, TRANSIT_NOT_FOUND);
  const current = await getTransit(db, tripId, transitId);
  if (!current) {
    return problem(c, 404, 'not_found', { error: TRANSIT_NOT_FOUND });
  }

  const fromId = body.from_destination_id ?? current.from_destination_id;
  const toId = body.to_destination_id ?? current.to_destination_id;
  if (fromId === toId) {
    return transitInvalid(c, 'to_destination_id', 'same_stop', 'a leg must connect two different stops');
  }
  const moved = [body.from_destination_id, body.to_destination_id].filter((id): id is number => id !== undefined);
  if (moved.length > 0 && !(await stopsBelongToTrip(db, tripId, moved))) {
    return transitInvalid(c, 'from_destination_id', 'stop_not_in_trip', 'both stops must belong to this trip');
  }

  // Stored times read back with a space; the schema normalises input to 'T'. Compare on one format.
  const stored = (v: string | null) => (v ? v.replace(' ', 'T') : v);
  const departAt = body.depart_at !== undefined ? body.depart_at : stored(current.depart_at);
  const arriveAt = body.arrive_at !== undefined ? body.arrive_at : stored(current.arrive_at);
  if (departAt && arriveAt && arriveAt < departAt) {
    return transitInvalid(c, 'arrive_at', 'date_order', 'arrive_at must be on or after depart_at', { start: 'depart_at', end: 'arrive_at' });
  }

  // COLLAB-02: a save says which version of the leg it saw (If-Match); a different one is somebody else's change.
  const pre = await checkPrecondition(c, db, tripId, access.role, current.version);
  if (pre instanceof Response) return pre;
  const owner = can(access.role, 'owner_data');
  const updated = await updateTransit(db, tripId, transitId, owner ? body : withoutReference(body), pre.expected ?? undefined, { tripId, userId });
  if (!updated) {
    // Deleted (e.g. with its trip or stop) between the check and the write: the 404, also with If-Match (round 3, item 2).
    const gone = () => problem(c, 404, 'not_found', { error: TRANSIT_NOT_FOUND });
    return pre.expected !== null ? staleOrGone(c, db, { kind: 'transit', id: transitId, tripId }, gone) : gone();
  }
  setEtag(c, updated.version);
  const out = owner ? updated : withoutReference(updated);
  const response: ApiResponse<typeof out> = { success: true, data: out };
  return c.json(response);
});

/**
 * DELETE /api/trips/:tripId/transits/:transitId
 */
tripsRoute.delete('/:tripId/transits/:transitId', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const transitId = parseId(c.req.param('transitId'));

  if (isNaN(tripId) || isNaN(transitId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }
  const access = await resolveTrip(db, tripId, userId, 'edit_content');
  if ('error' in access) return denied(c, access, TRANSIT_NOT_FOUND);
  const current = await getTransit(db, tripId, transitId);
  if (!current) {
    return problem(c, 404, 'not_found', { error: TRANSIT_NOT_FOUND });
  }
  const pre = await checkPrecondition(c, db, tripId, access.role, current.version);
  if (pre instanceof Response) return pre;
  if (!(await deleteTransit(db, tripId, transitId, { expectedVersion: pre.expected ?? undefined, writer: { tripId, userId } }))) {
    const gone = () => problem(c, 404, 'not_found', { error: TRANSIT_NOT_FOUND });
    return pre.expected !== null ? staleOrGone(c, db, { kind: 'transit', id: transitId, tripId }, gone) : gone();
  }

  const response: ApiResponse<never> = { success: true, message: 'Transit deleted' };
  return c.json(response);
});

// ===========================================================================
// COLLABORATORS (COLLAB-01)
// ===========================================================================

/** What every invitation attempt answers, whatever the address is (no account-existence oracle). */
export const INVITATION_ACCEPTED_MESSAGE = 'If that person has an account, they will see the invitation.';

/**
 * The data of that 202: `notice` says whether this server e-mails invited addresses (INVITE_EMAIL_ENABLED), so the app can
 * tell the owner "we e-mailed them" or "let them know yourself". It depends on the server's switch only, never on the
 * address, so it tells nothing about accounts.
 */
export interface InviteAnswer {
  notice: 'email' | 'none';
}

/** Start the e-mail an invitation outcome may produce (background; see inviteByEmail and the switch). */
function notifyInvitation(c: Context<{ Bindings: Env; Variables: ContextVariables }>, db: Db, outcome: InviteOutcome, ownerId: number, emailOn: boolean): void {
  const gap = emailOn ? { resendGapHours: INVITE_RESEND_GAP_HOURS } : {};
  if (outcome.kind === 'member') notifyInvited(c, db, { collaboratorId: outcome.id, ownerId, ...gap });
  else if (!emailOn) return;
  else if (outcome.kind === 'pending_member') notifyInvited(c, db, { collaboratorId: outcome.id, ownerId, ...gap });
  else if (outcome.kind === 'address') notifyAddressInvited(c, db, { invitationId: outcome.id, ownerId });
}

/**
 * GET /api/trips/:tripId/collaborators
 * The owner sees everyone invited (pending included) with e-mail addresses. A member sees the owner's and
 * the other accepted members' display names and roles only (the owner invited them; no e-mails, no ids,
 * no pending invitations).
 */
tripsRoute.get('/:tripId/collaborators', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }

  const access = await resolveTrip(db, tripId, userId, 'read');
  if ('error' in access) return denied(c, access, 'Trip not found');

  const owner_name = await getTripOwnerName(db, tripId);
  const collaborators =
    access.role === 'owner'
      ? await listCollaboratorsForOwner(db, tripId)
      : await listMembersForMember(db, tripId);
  // The owner also sees the open ownership offer, if any (members do not: it is between the two people).
  const transfer = access.role === 'owner' ? ((await getPendingTransfer(db, tripId)) ?? null) : undefined;
  return c.json({
    success: true,
    data: { role: access.role, owner_name, collaborators, ...(transfer === undefined ? {} : { transfer }) },
  });
});

/**
 * The 409 of an invitation refused by a ceiling: `limit` says which one (`trip_members`: this trip's people and pending
 * invitations; `pending_invitations`: the owner's live pending invitations across all trips) and `maximum` its number.
 * About the owner's own list, never about the address.
 */
function limitProblem(c: Context, limit: LimitReached): Response {
  return problem(c, 409, 'collaborator_limit', {
    error: 'Invitation limit reached',
    extensions: { limit, maximum: limitMaximum(limit) },
  });
}

/**
 * POST /api/trips/:tripId/collaborators   { email, role }
 * Owner only. Invites a registered, e-mail-verified account that has signed in at least once (the app row in
 * `users` is created at the first signed-in request, and an invitation points at that row). The answer is the same
 * 202 whether the address has such an account or not, or was already invited (so the form cannot be used to find out
 * who is registered); the one exception is the caller's OWN address: 422 `invite_self`, which says nothing about anyone else; the invited user sees the invitation after signing in. A row that was really
 * created gets an optional notification e-mail in the background (switch and caps: db/queries/collab-notices.ts). Quotas: members + pending per trip, pending per owner (409 `collaborator_limit`, about the
 * owner's own list, not about the address), and attempts per user per day / per IP per hour (429).
 */
tripsRoute.post(
  '/:tripId/collaborators',
  rateLimit(POLICIES.collabInvitePerUser),
  zValidator('json', InviteCollaboratorSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const body = c.req.valid('json');
    if (isNaN(tripId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
    }

    const access = await resolveTrip(db, tripId, userId, 'manage_collaborators');
    if ('error' in access) return denied(c, access, 'Trip not found');
    // Per trip, with INVITE_EMAIL_ENABLED (docs/design/INVITATIONS.md: every invitation may then mail somebody): counted
    // only once the caller is known to own the trip, so nobody else can spend the owner's quota. Counts attempts, whatever
    // the address, like the per-user and per-IP buckets. Off, nothing changes.
    const emailOn = inviteEmailEnabled(c.env);
    const limited = emailOn ? await checkRateLimit(c, POLICIES.collabInvitePerTrip) : null;
    if (limited) return limited;

    // SV-03: the ceilings are counted and the invitation written under the trip's write lock, so two invitations sent at
    // once cannot both pass the last free place of the trip; invitationLimitReached also takes the owner's invitation
    // lock, so two invitations on two different trips cannot both take the owner's last place.
    const out = await withTripWriteLock(db, tripId, userId, 'owner', async (t): Promise<Response | InviteOutcome> => {
      const limit = await invitationLimitReached(t, tripId, userId);
      if (limit) return limitProblem(c, limit);
      // Your own address is the one case that is said out loud: it tells the owner nothing about anyone else's account.
      if (await isOwnAddress(t, userId, body.email)) {
        return problem(c, 422, 'invite_self', { error: 'You cannot invite yourself' });
      }
      return inviteByEmail(t, { tripId, ownerId: userId, email: body.email, role: body.role });
    });
    if (out.kind !== 'ok') return problem(c, 404, 'not_found', { error: 'Trip not found' });
    if (out.value instanceof Response) return out.value;
    // The e-mail to the invitee is decided after the answer (background): the owner's 202 is the same whatever happens
    // here, and whether the address has an account never changes its content or its timing. Off (default), only a row
    // that was really created or renewed gets the COLLAB-02 notice; on, also a re-invite (24-hour gap) and an address
    // with no verified account (0040).
    notifyInvitation(c, db, out.value, userId, emailOn);
    const response: ApiResponse<InviteAnswer> = { success: true, message: INVITATION_ACCEPTED_MESSAGE, data: { notice: emailOn ? 'email' : 'none' } };
    return c.json(response, 202);
  },
);

/**
 * PATCH /api/trips/:tripId/collaborators/:collaboratorId   { role }
 * Owner only: change the role of a collaborator or pending invitation.
 */
tripsRoute.patch(
  '/:tripId/collaborators/:collaboratorId',
  zValidator('json', UpdateCollaboratorSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    const collaboratorId = parseId(c.req.param('collaboratorId'));
    const body = c.req.valid('json');
    if (isNaN(tripId) || isNaN(collaboratorId)) {
      return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
    }

    const access = await resolveTrip(db, tripId, userId, 'manage_collaborators');
    if ('error' in access) return denied(c, access, 'Trip not found');

    const updated = await updateCollaboratorRole(db, tripId, collaboratorId, body.role);
    if (!updated) {
      return problem(c, 404, 'not_found', { error: 'Collaborator not found' });
    }
    const response: ApiResponse<typeof updated> = { success: true, data: updated };
    return c.json(response);
  },
);

/**
 * POST /api/trips/:tripId/collaborators/:collaboratorId/resend
 * Owner only: give a pending invitation (usually an expired one) a new expiry. Role and person are unchanged.
 * Counts as an invitation attempt (rate limit) and, for a row that was expired, against the owner's live pending
 * quota (409 `collaborator_limit`). Only pending rows of this trip: anything else is the same 404.
 */
tripsRoute.post('/:tripId/collaborators/:collaboratorId/resend', rateLimit(POLICIES.collabInvitePerUser), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const collaboratorId = parseId(c.req.param('collaboratorId'));
  if (isNaN(tripId) || isNaN(collaboratorId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }

  const access = await resolveTrip(db, tripId, userId, 'manage_collaborators');
  if ('error' in access) return denied(c, access, 'Trip not found');

  // Under the trip's write lock and the owner's invitation lock, like a new invitation: Resends of expired rows on
  // several trips sent at once cannot each take the owner's last live place.
  const out = await withTripWriteLock(db, tripId, userId, 'owner', async (t): Promise<Response | { id: number; expires_at: Date } | undefined> => {
    const limit = await invitationLimitReached(t, tripId, userId, { renewing: true });
    if (limit) return limitProblem(c, limit);
    return resendInvitation(t, tripId, collaboratorId);
  });
  if (out.kind !== 'ok') return problem(c, 404, 'not_found', { error: 'Collaborator not found' });
  if (out.value instanceof Response) return out.value;
  const renewed = out.value;
  if (!renewed) {
    return problem(c, 404, 'not_found', { error: 'Collaborator not found' });
  }
  notifyInvited(c, db, {
    collaboratorId: renewed.id,
    ownerId: userId,
    ...(inviteEmailEnabled(c.env) ? { resendGapHours: INVITE_RESEND_GAP_HOURS } : {}),
  });
  const response: ApiResponse<{ expires_at: Date }> = { success: true, data: { expires_at: renewed.expires_at } };
  return c.json(response);
});

/**
 * POST /api/trips/:tripId/transfer   { collaborator_id }   |   DELETE /api/trips/:tripId/transfer
 * Owner only. Offer the trip to one accepted member with a verified address (the offer expires in 14 days and
 * replaces an earlier one), or withdraw the open offer (idempotent). Nothing changes hands until the member accepts.
 * A collaborator id that is not an accepted member of this trip is the same 404 as any unknown id.
 */
tripsRoute.post('/:tripId/transfer', rateLimit(POLICIES.collabInvitePerUser), zValidator('json', ProposeTransferSchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const body = c.req.valid('json');
  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }

  const access = await resolveTrip(db, tripId, userId, 'manage_collaborators');
  if ('error' in access) return denied(c, access, 'Trip not found');

  const offer = await proposeTransfer(db, { tripId, ownerId: userId, collaboratorId: body.collaborator_id });
  if (!offer) {
    return problem(c, 404, 'not_found', { error: 'Collaborator not found' });
  }
  const response: ApiResponse<{ expires_at: Date }> = { success: true, data: { expires_at: offer.expires_at } };
  // The open offer of a trip is one resource (DELETE withdraws it).
  setLocation(c, 'trips', tripId, 'transfer');
  return c.json(response, 201);
});

tripsRoute.delete('/:tripId/transfer', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }
  const access = await resolveTrip(db, tripId, userId, 'manage_collaborators');
  if ('error' in access) return denied(c, access, 'Trip not found');

  await cancelTransfer(db, tripId, userId);
  const response: ApiResponse<never> = { success: true, message: 'Offer withdrawn' };
  return c.json(response);
});

/**
 * DELETE /api/trips/:tripId/collaborators/:collaboratorId
 * Owner only: remove a collaborator, or withdraw a pending invitation.
 */
tripsRoute.delete('/:tripId/collaborators/:collaboratorId', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const collaboratorId = parseId(c.req.param('collaboratorId'));
  if (isNaN(tripId) || isNaN(collaboratorId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  }

  const access = await resolveTrip(db, tripId, userId, 'manage_collaborators');
  if ('error' in access) return denied(c, access, 'Trip not found');

  if (!(await removeCollaborator(db, tripId, collaboratorId))) {
    return problem(c, 404, 'not_found', { error: 'Collaborator not found' });
  }
  const response: ApiResponse<never> = { success: true, message: 'Collaborator removed' };
  return c.json(response);
});

/**
 * DELETE /api/trips/:tripId/membership
 * A collaborator leaves the trip. Removes only the caller's own membership. The owner cannot leave
 * (403 `owner_cannot_leave`: delete the trip instead); anyone without a role gets 404.
 */
tripsRoute.delete('/:tripId/membership', async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }

  const access = await resolveTrip(db, tripId, userId, 'read');
  if ('error' in access) return denied(c, access, 'Trip not found');
  if (access.role === 'owner') {
    return problem(c, 403, 'owner_cannot_leave', { error: 'The owner cannot leave the trip' });
  }

  await leaveTrip(db, tripId, userId);
  const response: ApiResponse<never> = { success: true, message: 'You left the trip' };
  return c.json(response);
});

export default tripsRoute;
