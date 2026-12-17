// Ficha 07, metric: "the same result as the calculation without PostGIS on the seed trips". Every stop of the seed
// (backend/src/db/seed.ts, the Japan demo) becomes a trip with its hotel and its places; the haversine engine (plain
// Postgres) must match a reference computed here, and where the server has PostGIS (upgrade-compat workflow,
// REQUIRE_POSTGIS=1 there) the PostGIS engine must give exactly the haversine list: same places, same order, same metres.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDbPools } from '..';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertHotel, insertTrip, insertUser, resetDb, testDb, testPool } from '../../test-utils/db';
import { __resetNearbyEngineForTests, EARTH_RADIUS_M, haversineMeters, nearbyEngine, placesNear, type NearbyPlace } from './nearby';

interface SeedStop {
  hotel: { lat: number; lng: number };
  places: { name: string; lat: number; lng: number }[];
}

/** The seed's stops, read as text (seed.ts runs its script on import), as seed-demo.test.ts reads it. */
function seedStops(): SeedStop[] {
  const text = readFileSync(resolve(__dirname, '../seed.ts'), 'utf8');
  const body = text.slice(text.indexOf('const ITINERARY'));
  const hotels = [...body.matchAll(/hotel:\s*\{\s*name:\s*(['"]).+?\1,\s*coords:\s*\[\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\]/g)];
  return hotels.map((h, i) => {
    const chunk = body.slice(h.index! + h[0].length, hotels[i + 1]?.index ?? body.length);
    const places = [...chunk.matchAll(/\{\s*name:\s*(['"])(.+?)\1,\s*coords:\s*\[\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\]/g)].map((m) => ({
      name: m[2]!,
      lat: Number(m[3]),
      lng: Number(m[4]),
    }));
    return { hotel: { lat: Number(h[2]), lng: Number(h[3]) }, places };
  });
}

const STOPS = seedStops();
const RADII = [500, 1_000, 3_000, 10_000, 50_000];
let trips: { tripId: number; stop: SeedStop }[] = [];
let postgis = false;

beforeAll(async () => {
  await resetDb();
  __resetNearbyEngineForTests();
  const user = await insertUser();
  trips = [];
  for (const stop of STOPS) {
    const trip = await insertTrip(user.id);
    const dest = await insertDestination(trip.id);
    await insertHotel(dest.id, { lat: String(stop.hotel.lat), lng: String(stop.hotel.lng) });
    const day = await insertDay(dest.id, { date: '2026-03-01' });
    for (const [i, p] of stop.places.entries()) await insertActivity(day.id, { name: p.name, lat: String(p.lat), lng: String(p.lng), order_index: i });
    // A place without coordinates is never listed.
    await insertActivity(day.id, { name: 'Free time', order_index: stop.places.length });
    trips.push({ tripId: trip.id, stop });
  }
  const { rows } = await testPool().query(`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`);
  postgis = rows.length > 0;
  if (!postgis && process.env['REQUIRE_POSTGIS'] === '1') {
    throw new Error('REQUIRE_POSTGIS=1 but the test database has no postgis extension (migration 0042 did not install it)');
  }
});

afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const db = () => testDb() as unknown as Parameters<typeof placesNear>[0];

describe('the seed trips', () => {
  it('are the demo stops: eight hotels, every one with places', () => {
    expect(STOPS.length).toBeGreaterThanOrEqual(8);
    for (const s of STOPS) expect(s.places.length).toBeGreaterThan(0);
  });
});

describe('haversine engine (plain Postgres, the fallback)', () => {
  it('uses the radius of PostGIS sphere for WGS84', () => {
    expect(EARTH_RADIUS_M).toBeCloseTo(6371008.7714, 3);
  });

  it('lists exactly the places a reference computation puts inside each radius, nearest first, in whole metres', async () => {
    let listed = 0;
    for (const { tripId, stop } of trips) {
      for (const radiusM of RADII) {
        const { engine, places } = await placesNear(db(), { tripId, center: stop.hotel, radiusM, limit: 200 }, 'haversine');
        expect(engine).toBe('haversine');
        const want = stop.places
          .map((p, i) => ({ i, name: p.name, d: haversineMeters(stop.hotel, p) }))
          .filter((p) => p.d <= radiusM)
          .sort((a, b) => Math.round(a.d * 100) - Math.round(b.d * 100) || a.i - b.i);
        expect(places.map((p) => p.name), `trip ${tripId} r=${radiusM}`).toEqual(want.map((p) => p.name));
        expect(places.map((p) => p.distance_m)).toEqual(want.map((p) => Math.round(p.d)));
        listed += places.length;
      }
    }
    expect(listed).toBeGreaterThan(50);
  });

  it('keeps to its trip and its limit', async () => {
    const [a, b] = trips;
    const all = await placesNear(db(), { tripId: a!.tripId, center: a!.stop.hotel, radiusM: 50_000, limit: 200 }, 'haversine');
    expect(all.places.length).toBeGreaterThan(3);
    const three = await placesNear(db(), { tripId: a!.tripId, center: a!.stop.hotel, radiusM: 50_000, limit: 3 }, 'haversine');
    expect(three.places).toEqual(all.places.slice(0, 3));
    // Trip b asked around trip a's hotel: none of trip a's places, ever.
    const other = await placesNear(db(), { tripId: b!.tripId, center: a!.stop.hotel, radiusM: 50_000, limit: 200 }, 'haversine');
    const ofA = new Set(all.places.map((p) => p.id));
    expect(other.places.filter((p) => ofA.has(p.id))).toEqual([]);
  });

  it('is what the route uses on a server without PostGIS', async () => {
    __resetNearbyEngineForTests();
    expect(await nearbyEngine(db())).toBe(postgis ? 'postgis' : 'haversine');
  });
});

// Written for the upgrade-compat workflow (postgis/postgis image); skipped on a plain server, where it cannot run.
describe('PostGIS engine gives the same list as haversine on every seed trip', () => {
  it('same places, same order, same metres', async (ctx) => {
    if (!postgis) ctx.skip();
    for (const { tripId, stop } of trips) {
      for (const radiusM of RADII) {
        const q = { tripId, center: stop.hotel, radiusM, limit: 200 };
        const viaPostgis: NearbyPlace[] = (await placesNear(db(), q, 'postgis')).places;
        const viaHaversine: NearbyPlace[] = (await placesNear(db(), q, 'haversine')).places;
        expect(viaPostgis, `trip ${tripId} r=${radiusM}`).toEqual(viaHaversine);
      }
    }
  });

  it('the PostGIS query can use the GiST index of migration 0042', async (ctx) => {
    if (!postgis) ctx.skip();
    const client = await testPool().connect();
    try {
      await client.query('SET enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT a.id FROM activities a
          WHERE a.lat IS NOT NULL AND a.lng IS NOT NULL
            AND postgis.st_dwithin(postgis.geography(postgis.st_setsrid(postgis.st_makepoint(a.lng::double precision, a.lat::double precision), 4326)),
                                   postgis.geography(postgis.st_setsrid(postgis.st_makepoint(135.7665, 34.9968), 4326)), 1000, false)`,
      );
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('activities_geog_gist_idx');
    } finally {
      await client.query('RESET enable_seqscan');
      client.release();
    }
  });
});
