// Places near the hotel, nearest first (roadmap ficha 07), off unless PLACES_NEARBY_ENABLED is "true" or "1".
//
//   GET /api/nearby/trips/:tripId/destinations/:destId?radius_m=1000&limit=50
//       The trip's places (activities with coordinates, every stop of the trip) within radius_m metres of the hotel of
//       that stop, nearest first, with their distance in whole metres. Anyone who can read the trip may ask.
//
// Off, every path here answers the same 404 as a route that does not exist, before authentication. On, the database
// measures with PostGIS when the extension is installed and with the haversine formula otherwise: the same list
// either way (db/queries/nearby.ts), so the switch can go on before the Postgres image change.
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { hotels } from '../db/schema';
import { placesNear } from '../db/queries/nearby';
import { resolveDestination, type OwnershipError } from '../db/queries/ownership';
import { problem } from '../http/problem';
import { authMiddleware } from '../middleware/auth';
import { dbMiddleware } from '../middleware/db';
import { ensureUserProvisioned } from '../middleware/user';
import { requireVerifiedEmail } from '../middleware/verified-email';
import type { ContextVariables, Env } from '../types';
import { parseId } from '../validation/ids';
import { zValidator } from '../validation/validator';

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

/** The environment variable that turns the route on. Anything but "true" or "1" means off. */
export const PLACES_NEARBY_FLAG = 'PLACES_NEARBY_ENABLED';

export function nearbyEnabled(env: { PLACES_NEARBY_ENABLED?: string | undefined } | undefined): boolean {
  const v = env?.PLACES_NEARBY_ENABLED?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

export const NEARBY_DEFAULT_RADIUS_M = 1_000;
export const NEARBY_MAX_RADIUS_M = 50_000;
export const NEARBY_DEFAULT_LIMIT = 50;
export const NEARBY_MAX_LIMIT = 200;

export const NearbyQuerySchema = z
  .object({
    radius_m: z.coerce.number().int().min(1).max(NEARBY_MAX_RADIUS_M).default(NEARBY_DEFAULT_RADIUS_M),
    limit: z.coerce.number().int().min(1).max(NEARBY_MAX_LIMIT).default(NEARBY_DEFAULT_LIMIT),
  })
  .strict();

const nearbyRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Off: the same answer as app.notFound, before anything else runs (no auth, no database).
nearbyRoute.use('*', async (c, next) => {
  if (!nearbyEnabled(c.env)) return problem(c, 404, 'not_found', { error: 'Not found' });
  await next();
});
nearbyRoute.use('*', authMiddleware, dbMiddleware, ensureUserProvisioned, requireVerifiedEmail);

function denied(c: Ctx, result: OwnershipError) {
  if (result.error === 'forbidden') {
    return problem(c, 403, 'insufficient_role', { error: 'Your role on this trip does not allow this', extensions: { role: result.role } });
  }
  return problem(c, 404, 'not_found', { error: 'Destination not found' });
}

nearbyRoute.get('/trips/:tripId/destinations/:destId', zValidator('query', NearbyQuerySchema), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const tripId = parseId(c.req.param('tripId'));
  const destId = parseId(c.req.param('destId'));
  if (isNaN(tripId) || isNaN(destId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  const { radius_m: radiusM, limit } = c.req.valid('query');

  const access = await resolveDestination(db, tripId, destId, userId, 'read');
  if ('error' in access) return denied(c, access);

  const [hotel] = await db.select().from(hotels).where(eq(hotels.destination_id, destId)).limit(1);
  if (!hotel || hotel.lat === null || hotel.lng === null) {
    return problem(c, 409, 'hotel_without_location', { error: 'This stop has no hotel with a location yet' });
  }
  const center = { lat: Number(hotel.lat), lng: Number(hotel.lng) };
  const { places } = await placesNear(db, { tripId, center, radiusM, limit });
  return c.json({
    success: true,
    data: { hotel: { id: hotel.id, name: hotel.name, lat: center.lat, lng: center.lng }, radius_m: radiusM, places },
  });
});

export default nearbyRoute;
