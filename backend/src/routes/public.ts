import { Hono } from 'hono';
import { getTripBySlug } from '../db/queries/trips';
import { getPublicCover } from '../db/queries/covers';
import { coverResponse, PUBLIC_COVER_CACHE } from './cover';
import { dbMiddleware } from '../middleware/db';
import type { Env, ContextVariables, ApiResponse } from '../types';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { problem } from '../http/problem';
import { setRlsContext } from '../db/rls';

const publicRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Rate limit before touching the DB: slugs are random UUIDs, so this mostly
// bounds enumeration attempts and scraping (SEC-21 follow-up).
publicRoute.use('*', rateLimit(POLICIES.publicPerIp), dbMiddleware);

/** Canonical 8-4-4-4-12 hex UUID (public_slug is a Postgres uuid column). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ===========================================================================
// PUBLIC ROUTES — no authentication required
// ===========================================================================

/**
 * GET /api/public/trips/:slug
 * Returns the full nested details of a trip that has is_public = true.
 * No authentication is required. Slug must be a valid UUID.
 */
publicRoute.get('/trips/:slug', async (c) => {
  const db = c.get('db');
  const slug = c.req.param('slug');

  if (!slug || !UUID_RE.test(slug)) {
    return problem(c, 400, 'invalid_slug', { error: 'Invalid slug' });
  }

  await setRlsContext(c, 'shareSlug', slug);
  const result = await getTripBySlug(db, slug);

  if (!result) {
    return problem(c, 404, 'not_found', { error: 'Trip not found' });
  }

  const response: ApiResponse = { success: true, data: result };
  return c.json(response);
});

/**
 * GET /api/public/trips/:slug/cover
 * The uploaded cover of a public trip, for a page that is not signed in. Same rules as the trip itself: an unknown slug,
 * a private trip and a trip without an uploaded cover all answer 404, and revoking the share (new slug) ends it.
 */
publicRoute.get('/trips/:slug/cover', async (c) => {
  const slug = c.req.param('slug');
  if (!slug || !UUID_RE.test(slug)) return problem(c, 400, 'invalid_slug', { error: 'Invalid slug' });
  await setRlsContext(c, 'shareSlug', slug);
  const cover = await getPublicCover(c.get('db'), slug);
  if (!cover) return problem(c, 404, 'not_found', { error: 'Trip not found' });
  return coverResponse(c, cover, PUBLIC_COVER_CACHE);
});

export default publicRoute;
