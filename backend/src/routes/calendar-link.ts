import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  disableCalendarFeed,
  enableCalendarFeed,
  getCalendarLink,
  resetCalendarFeed,
  type CalendarFeedLink,
} from '../db/queries/calendar';
import { resolveTrip } from '../db/queries/ownership';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import type { ApiResponse, ContextVariables, Env } from '../types';
import { parseId } from '../validation/ids';
import { problem } from '../http/problem';
import { setLocation } from './idempotency';

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

/**
 * The owner's switch for the calendar subscription feed (EXPORT-02). Mounted by routes/trips.ts at
 * `/:tripId`, so authMiddleware, dbMiddleware, user provisioning and the verified-e-mail gate already ran.
 * Owner only (COLLAB-01: the `calendar` action; a collaborator gets 403, anyone without a role 404, SEC-22):
 * holding the link shows the whole plan.
 *
 *   GET    /calendar        { enabled, path?, created_at?, rotated_at? }
 *   POST   /calendar        turn on; already on -> the same link (201 when it was created, else 200)
 *   POST   /calendar/reset  new token; the old link stops working at once (also turns the feed on)
 *   DELETE /calendar        turn off; the link stops working at once
 *
 * `path` is `/api/calendar/<token>.ics`; the browser puts its own API origin in front. These responses carry
 * the token, so they are `Cache-Control: no-store`, and nothing here logs it.
 */
const calendarLinkRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

const writeLimit = rateLimit(POLICIES.calendarLinkWritePerUser);

export interface CalendarLinkStatus {
  enabled: boolean;
  path?: string;
  created_at?: string;
  rotated_at?: string;
}

function status(link: CalendarFeedLink | undefined): CalendarLinkStatus {
  if (!link) return { enabled: false };
  return {
    enabled: true,
    path: `/api/calendar/${link.token}.ics`,
    created_at: link.created_at.toISOString(),
    rotated_at: link.rotated_at.toISOString(),
  };
}

function reply(c: Ctx, link: CalendarFeedLink | undefined, code: 200 | 201 = 200): Response {
  c.header('Cache-Control', 'no-store');
  const response: ApiResponse<CalendarLinkStatus> = { success: true, data: status(link) };
  return c.json(response, code);
}

/** The trip id when the caller owns that trip; otherwise the response to return. */
async function ownedTrip(c: Ctx): Promise<number | Response> {
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }
  const access = await resolveTrip(c.get('db'), tripId, c.get('dbUserId'), 'calendar');
  if ('error' in access) {
    // A collaborator knows the trip exists: 403. Anyone else cannot tell it from a missing one (SEC-22).
    if (access.error === 'forbidden') {
      return problem(c, 403, 'insufficient_role', { error: 'Your role on this trip does not allow this', extensions: { role: access.role } });
    }
    return problem(c, 404, 'not_found', { error: 'Trip not found' });
  }
  return tripId;
}

calendarLinkRoute.get('/calendar', async (c) => {
  const tripId = await ownedTrip(c);
  if (tripId instanceof Response) return tripId;
  return reply(c, await getCalendarLink(c.get('db'), tripId));
});

calendarLinkRoute.post('/calendar', writeLimit, async (c) => {
  const tripId = await ownedTrip(c);
  if (tripId instanceof Response) return tripId;
  const { link, created } = await enableCalendarFeed(c.get('db'), tripId);
  // BE-08 point 5: the link of a trip is one resource, read and turned off at this same path.
  if (created) setLocation(c, 'trips', tripId, 'calendar');
  return reply(c, link, created ? 201 : 200);
});

calendarLinkRoute.post('/calendar/reset', writeLimit, async (c) => {
  const tripId = await ownedTrip(c);
  if (tripId instanceof Response) return tripId;
  return reply(c, await resetCalendarFeed(c.get('db'), tripId));
});

calendarLinkRoute.delete('/calendar', writeLimit, async (c) => {
  const tripId = await ownedTrip(c);
  if (tripId instanceof Response) return tripId;
  await disableCalendarFeed(c.get('db'), tripId);
  return reply(c, undefined);
});

export default calendarLinkRoute;
