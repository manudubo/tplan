// Places near the hotel (roadmap ficha 07): off by default (the plain 404, before authentication), then who may ask,
// the hotel it measures from, the radius and the order. Real routes and Postgres; the engine is whichever the test
// server has (haversine on plain Postgres, PostGIS in the upgrade-compat workflow): both give the same list.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertHotel, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';
import { __resetNearbyEngineForTests } from '../db/queries/nearby';
import { nearbyEnabled } from './nearby';

const ON = testEnv({ PLACES_NEARBY_ENABLED: 'true' });

beforeEach(async () => {
  await resetDb();
  __resetNearbyEngineForTests();
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function person(sub: string) {
  return insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name: sub, email_verified_at: new Date() });
}

/** Kyoto: the hotel near Gojo, two places within a kilometre or two and one across the city, one without a location. */
async function world() {
  const owner = await person('owner');
  const viewer = await person('viewer');
  await person('stranger');
  const trip = await insertTrip(owner.id, { name: 'Kansai' });
  const dest = await insertDestination(trip.id, { city_name: 'Kyoto' });
  const hotel = await insertHotel(dest.id, { name: 'Hotel Gojo', lat: '34.9968', lng: '135.7665' });
  const day = await insertDay(dest.id, { date: '2026-03-01' });
  const kiyomizu = await insertActivity(day.id, { name: 'Kiyomizu-dera', lat: '34.9949', lng: '135.7850', order_index: 0 });
  const nishiki = await insertActivity(day.id, { name: 'Nishiki Market', lat: '35.0050', lng: '135.7649', order_index: 1 });
  const kinkaku = await insertActivity(day.id, { name: 'Kinkaku-ji', lat: '35.0394', lng: '135.7292', order_index: 2 });
  await insertActivity(day.id, { name: 'Free time', order_index: 3 });
  await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at) VALUES ($1, $2, 'viewer', 'accepted', $3, now())`,
    [trip.id, viewer.id, owner.id],
  );
  return { trip, dest, hotel, kiyomizu, nishiki, kinkaku };
}

describe('the switch', () => {
  it('reads "true" and "1" as on, anything else as off', () => {
    expect(nearbyEnabled({ PLACES_NEARBY_ENABLED: 'true' })).toBe(true);
    expect(nearbyEnabled({ PLACES_NEARBY_ENABLED: ' 1 ' })).toBe(true);
    for (const v of [undefined, '', 'false', '0', 'yes']) expect(nearbyEnabled({ PLACES_NEARBY_ENABLED: v })).toBe(false);
    expect(nearbyEnabled(undefined)).toBe(false);
  });

  it('off by default: the same 404 as a route that does not exist, even without a token', async () => {
    const w = await world();
    const path = `/api/nearby/trips/${w.trip.id}/destinations/${w.dest.id}`;
    const missing = await call('GET', '/api/no-such-route', { sub: 'owner' });
    const off = await call('GET', path, { sub: 'owner' });
    expect(off.status).toBe(404);
    expect(off.body).toEqual(missing.body);
    expect((await call('GET', path)).status).toBe(404);
  });
});

describe('on', () => {
  it('lists the places within the radius of the hotel, nearest first, in whole metres', async () => {
    const w = await world();
    const res = await call('GET', `/api/nearby/trips/${w.trip.id}/destinations/${w.dest.id}?radius_m=2000`, { sub: 'owner', env: ON });
    expect(res.status).toBe(200);
    const data = res.body['data'] as { hotel: Record<string, unknown>; radius_m: number; places: Array<Record<string, unknown>> };
    expect(data.hotel).toEqual({ id: w.hotel.id, name: 'Hotel Gojo', lat: 34.9968, lng: 135.7665 });
    expect(data.radius_m).toBe(2000);
    expect(data.places.map((p) => p['name'])).toEqual(['Nishiki Market', 'Kiyomizu-dera']);
    const [first, second] = data.places;
    expect(first).toMatchObject({ id: w.nishiki.id, lat: 35.005, lng: 135.7649 });
    expect(first!['distance_m']).toBeGreaterThan(800);
    expect(first!['distance_m']).toBeLessThan(1000);
    expect(second!['distance_m']).toBeGreaterThan(1500);
    expect(second!['distance_m']).toBeLessThan(2000);
    expect(Number.isInteger(first!['distance_m'])).toBe(true);
  });

  it('defaults to one kilometre and fifty places; a wider radius reaches across the city', async () => {
    const w = await world();
    const near = await call('GET', `/api/nearby/trips/${w.trip.id}/destinations/${w.dest.id}`, { sub: 'owner', env: ON });
    expect((near.body['data'] as { radius_m: number }).radius_m).toBe(1000);
    expect((near.body['data'] as { places: unknown[] }).places).toHaveLength(1);
    const far = await call('GET', `/api/nearby/trips/${w.trip.id}/destinations/${w.dest.id}?radius_m=10000&limit=2`, { sub: 'owner', env: ON });
    expect((far.body['data'] as { places: Array<{ id: number }> }).places.map((p) => p.id)).toEqual([w.nishiki.id, w.kiyomizu.id]);
    const all = await call('GET', `/api/nearby/trips/${w.trip.id}/destinations/${w.dest.id}?radius_m=10000`, { sub: 'owner', env: ON });
    expect((all.body['data'] as { places: Array<{ id: number }> }).places.map((p) => p.id)).toEqual([w.nishiki.id, w.kiyomizu.id, w.kinkaku.id]);
  });

  it('a viewer of the trip may ask; a stranger gets the 404 of a stop that does not exist', async () => {
    const w = await world();
    const path = `/api/nearby/trips/${w.trip.id}/destinations/${w.dest.id}`;
    expect((await call('GET', path, { sub: 'viewer', env: ON })).status).toBe(200);
    const stranger = await call('GET', path, { sub: 'stranger', env: ON });
    expect(stranger.status).toBe(404);
    expect(stranger.body['code']).toBe('not_found');
  });

  it('a stop whose hotel has no location is 409 hotel_without_location', async () => {
    const owner = await person('owner');
    const trip = await insertTrip(owner.id);
    const dest = await insertDestination(trip.id);
    const res = await call('GET', `/api/nearby/trips/${trip.id}/destinations/${dest.id}`, { sub: 'owner', env: ON });
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('hotel_without_location');
    await insertHotel(dest.id, { name: 'Somewhere' });
    expect((await call('GET', `/api/nearby/trips/${trip.id}/destinations/${dest.id}`, { sub: 'owner', env: ON })).status).toBe(409);
  });

  it.each(['radius_m=0', 'radius_m=50001', 'radius_m=1.5', 'limit=0', 'limit=201', 'radius_m=abc', 'other=1'])(
    'refuses %s with 422 validation_error',
    async (query) => {
      const w = await world();
      const res = await call('GET', `/api/nearby/trips/${w.trip.id}/destinations/${w.dest.id}?${query}`, { sub: 'owner', env: ON });
      expect(res.status).toBe(422);
      expect(res.body['code']).toBe('validation_error');
    },
  );

  it('a malformed id is 400 invalid_id', async () => {
    const res = await call('GET', '/api/nearby/trips/abc/destinations/1', { sub: 'owner', env: ON });
    expect(res.status).toBe(400);
    expect(res.body['code']).toBe('invalid_id');
  });
});
