import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { coverBytesUsedBy, getCover, putCover, removeCover, type StoredCover } from '../db/queries/covers';
import { resolveTrip } from '../db/queries/ownership';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import type { ApiResponse, ContextVariables, Env } from '../types';
import {
  COVER_MAX_BYTES,
  COVER_QUOTA_BYTES,
  COVER_VERSION_RE,
  coverVersion,
  inspectCover,
  type CoverProblem,
} from '../validation/cover-image';
import { parseId } from '../validation/ids';
import { problem } from '../http/problem';

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

/**
 * The cover picture of a trip (migration 0033, docs/design/ux-redesign-v3/02-cover-image.md). Mounted by routes/trips.ts at
 * `/:tripId`, so authentication, the DB handle, user provisioning and the verified-e-mail gate already ran.
 *
 *   PUT    /:tripId/cover   raw WebP or JPEG body (the browser's re-encode); owner only (`edit_trip`)
 *   GET    /:tripId/cover   the picture; the owner and every accepted collaborator (`read`), nobody else
 *   DELETE /:tripId/cover   owner only
 *
 * A trip nobody may read answers 404 like a missing one (SEC-22); a collaborator who may not change the cover gets 403.
 * The picture is served only through an authenticated request (the page fetches it with its token), so a private trip's
 * cover is as private as the trip. The public twin (GET /api/public/trips/:slug/cover) is in routes/public.ts.
 */
const coverRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

const PROBLEM_TEXT: Record<CoverProblem, { status: 400 | 413 | 415 | 422; error: string }> = {
  empty: { status: 400, error: 'Send the picture as the request body' },
  too_large: { status: 413, error: 'That picture is too large. Choose a smaller one.' },
  unsupported_type: { status: 415, error: 'Only WebP and JPEG pictures are accepted' },
  type_mismatch: { status: 415, error: 'The Content-Type does not match the picture' },
  malformed: { status: 422, error: 'That is not a valid picture' },
  dimensions: { status: 422, error: 'That picture is too big in pixels' },
};

const tooLarge = (c: Ctx) =>
  problem(c, 413, 'cover_too_large', { error: PROBLEM_TEXT.too_large.error, extensions: { max_bytes: COVER_MAX_BYTES } });

/** The headers every cover answer carries: a fixed image type that no client may reinterpret, in no page, on its own. */
export function coverHeaders(cover: StoredCover): Record<string, string> {
  return {
    'Content-Type': cover.contentType,
    'Content-Length': String(cover.bytes.length),
    ETag: `"${cover.version}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Disposition': 'inline; filename="cover"',
  };
}

/** True when `If-None-Match` names this version (the browser already holds it). */
export function notModified(c: Ctx, version: string): boolean {
  const header = c.req.header('if-none-match');
  return header !== undefined && header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === `"${version}"`);
}

/** Answer with the picture, or 304. `cacheable`: the cache lifetime of a URL that names this exact version. */
export function coverResponse(c: Ctx, cover: StoredCover, cacheControl: { versioned: string; unversioned: string }): Response {
  const asked = c.req.query('v');
  // `?v=<version>` names these exact bytes, so that URL can be kept for good; without it (or with an old one) the
  // browser must ask again, and an unchanged picture is a 304.
  const immutable = asked !== undefined && COVER_VERSION_RE.test(asked) && asked === cover.version;
  const headers: Record<string, string> = { ...coverHeaders(cover), 'Cache-Control': immutable ? cacheControl.versioned : cacheControl.unversioned };
  if (notModified(c, cover.version)) {
    for (const name of ['Content-Type', 'Content-Length', 'Content-Disposition']) delete headers[name];
    return new Response(null, { status: 304, headers });
  }
  return new Response(cover.bytes, { status: 200, headers });
}

export const PRIVATE_COVER_CACHE = { versioned: 'private, max-age=31536000, immutable', unversioned: 'private, no-cache' };
export const PUBLIC_COVER_CACHE = { versioned: 'public, max-age=86400', unversioned: 'public, no-cache' };

function tripIdOf(c: Ctx): number | Response {
  const id = parseId(c.req.param('tripId'));
  if (isNaN(id)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }
  return id;
}

function denied(c: Ctx, result: { error: 'not_found' } | { error: 'forbidden'; role: string }): Response {
  if (result.error === 'forbidden') {
    return problem(c, 403, 'insufficient_role', { error: 'Your role on this trip does not allow this', extensions: { role: result.role } });
  }
  return problem(c, 404, 'not_found', { error: 'Trip not found' });
}

coverRoute.put(
  '/cover',
  rateLimit(POLICIES.coverWritePerUser),
  // A little over the cap so the route (not the middleware) answers a picture that is just too big, with its own code.
  bodyLimit({ maxSize: COVER_MAX_BYTES * 4, onError: (c) => tooLarge(c as Ctx) }),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = tripIdOf(c);
    if (tripId instanceof Response) return tripId;

    const access = await resolveTrip(db, tripId, userId, 'edit_trip');
    if ('error' in access) return denied(c, access);

    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const checked = inspectCover(bytes, c.req.header('content-type'));
    if (!checked.ok) {
      if (checked.problem === 'too_large') return tooLarge(c);
      const { status, error } = PROBLEM_TEXT[checked.problem];
      return problem(c, status, `cover_${checked.problem}`, { error });
    }

    // The owner's whole collection is capped, not only one picture: unbounded growth of the database is the cost to bound.
    if ((await coverBytesUsedBy(db, userId, tripId)) + bytes.length > COVER_QUOTA_BYTES) {
      return problem(c, 413, 'cover_quota_exceeded', { error: 'You have reached the space for cover pictures. Remove the cover of another trip first.' });
    }

    const version = await coverVersion(bytes);
    const saved = await putCover(db, tripId, { ...checked, bytes, version });
    if (!saved) return problem(c, 404, 'not_found', { error: 'Trip not found' });
    const response: ApiResponse<{ cover_version: string; cover_image_url: null; bytes: number }> = {
      success: true,
      data: { cover_version: saved, cover_image_url: null, bytes: bytes.length },
    };
    return c.json(response);
  },
);

coverRoute.get('/cover', async (c) => {
  const db = c.get('db');
  const tripId = tripIdOf(c);
  if (tripId instanceof Response) return tripId;
  const access = await resolveTrip(db, tripId, c.get('dbUserId'), 'read');
  if ('error' in access) return denied(c, access);
  const cover = await getCover(db, tripId);
  if (!cover) return problem(c, 404, 'no_cover', { error: 'This trip has no uploaded cover' });
  return coverResponse(c, cover, PRIVATE_COVER_CACHE);
});

coverRoute.delete('/cover', rateLimit(POLICIES.coverWritePerUser), async (c) => {
  const db = c.get('db');
  const tripId = tripIdOf(c);
  if (tripId instanceof Response) return tripId;
  const access = await resolveTrip(db, tripId, c.get('dbUserId'), 'edit_trip');
  if ('error' in access) return denied(c, access);
  if (!(await removeCover(db, tripId))) return problem(c, 404, 'not_found', { error: 'Trip not found' });
  const response: ApiResponse<never> = { success: true, message: 'Cover removed' };
  return c.json(response);
});

export default coverRoute;
