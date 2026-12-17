import { Hono } from 'hono';
import type { Context } from 'hono';
import { buildTripIcs } from '../calendar/ics';
import { findCalendarFeedByToken, getTripForFeed, recordFeedContent } from '../db/queries/calendar';
import { dbMiddleware } from '../middleware/db';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import type { ContextVariables, Env } from '../types';
import { problem } from '../http/problem';
import { setRlsContext } from '../db/rls';

/**
 * GET | HEAD /api/calendar/<token>.ics (EXPORT-02): the private calendar subscription feed of one trip.
 *
 * The token in the path is the only credential. There is no Authorization header, no cookie and no
 * session: Google, Apple and Outlook fetch this URL on their own, so it deliberately sits outside the
 * bearer cascade (authMiddleware is never mounted here). Rules, pinned by routes/calendar.test.ts:
 *  - unknown, malformed, reset and turned-off links all answer the SAME 404 (status, headers, body), so
 *    a link cannot be told from one that never existed;
 *  - the document is the plan only: the same fields a public share shows, no booking reference codes,
 *    no budget, no collaborators, no owner (db/queries/calendar.ts getTripForFeed);
 *  - the token is never logged: the access log carries the route pattern, not the path, and the limiter
 *    logs only the bucket kind;
 *  - a client that repeats the request is answered 304 from its ETag / If-Modified-Since.
 */
const calendarRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

const FILE_RE = /^([A-Za-z0-9_-]{43})\.ics$/;
/** DTSTAMP used to fingerprint the content: the real stamp is only known after the fingerprint is compared. */
const FINGERPRINT_TIME = new Date(0);

/** One response for every reason a link does not work. */
function uniformNotFound(c: Ctx): Response {
  c.header('Cache-Control', 'no-store');
  return problem(c, 404, 'not_found', { error: 'Not found' });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** True when an If-None-Match header names `etag` (weak comparison, a list, or `*`). */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((part) => {
    const v = part.trim().replace(/^W\//, '');
    return v === '*' || v === etag;
  });
}

calendarRoute.get('/:file', rateLimit(POLICIES.calendarFeedPerIp, POLICIES.calendarFeedPerLink), dbMiddleware, async (c) => {
  const match = FILE_RE.exec(c.req.param('file') ?? '');
  if (!match) return uniformNotFound(c);

  const db = c.get('db');
  // RLS (db/rls.ts): the token is the only credential, and the policies open exactly its trip's plan.
  await setRlsContext(c, 'feedToken', match[1]!);
  const feed = await findCalendarFeedByToken(db, match[1]!);
  if (!feed) return uniformNotFound(c);
  const trip = await getTripForFeed(db, feed.trip_id);
  if (!trip) return uniformNotFound(c);

  // The fingerprint ignores DTSTAMP, so it changes only when the plan does. When it changes, that instant
  // becomes Last-Modified and DTSTAMP (child rows of a trip do not bump trips.updated_at, so the feed keeps its own).
  const hash = await sha256Hex(buildTripIcs(trip, FINGERPRINT_TIME));
  const modifiedAt = await recordFeedContent(db, feed, hash);
  const etag = `"${hash.slice(0, 32)}"`;
  // HTTP dates have whole-second resolution.
  const modifiedSeconds = Math.floor(modifiedAt.getTime() / 1000);

  const headers: Record<string, string> = {
    ETag: etag,
    'Last-Modified': new Date(modifiedSeconds * 1000).toUTCString(),
    // The URL is a secret: no shared cache may keep it. `no-cache` = store, but ask again every time (a 304 is cheap).
    'Cache-Control': 'private, no-cache',
    'X-Robots-Tag': 'noindex, nofollow',
  };

  const inm = c.req.header('if-none-match');
  const ims = c.req.header('if-modified-since');
  const imsMs = ims ? Date.parse(ims) : NaN;
  const notModified = inm !== undefined ? etagMatches(inm, etag) : Number.isFinite(imsMs) && modifiedSeconds * 1000 <= imsMs;
  if (notModified) {
    return new Response(null, { status: 304, headers });
  }

  const body = buildTripIcs(trip, new Date(modifiedSeconds * 1000));
  return new Response(body, {
    status: 200,
    headers: {
      ...headers,
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Length': String(new TextEncoder().encode(body).length),
      // Shown if someone opens the link in a browser tab; the name carries no trip data.
      'Content-Disposition': 'inline; filename="calendar.ics"',
    },
  });
});

export default calendarRoute;
