// "Places within X metres of the hotel, nearest first" (roadmap ficha 07). Two engines that must give the same list:
//   postgis   : ST_DWithin / ST_Distance on the sphere (use_spheroid = false), over the GiST expression index of
//               migration 0042. Used when the postgis extension is installed (any schema; every call is qualified).
//   haversine : the same great-circle distance in plain SQL, for a server without PostGIS (postgres:16-alpine).
// Both measure on PostGIS's sphere for WGS84 (radius (2a + b) / 3), so they agree to well under a millimetre; the list
// is ordered by the distance rounded to the centimetre, then by id, so float noise cannot swap two places.
import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '..';
import { postgisSchema } from '../postgis';

/** The radius of PostGIS's sphere for WGS84: (2 * 6378137 + 6356752.314245179) / 3. */
export const EARTH_RADIUS_M = (2 * 6378137 + 6356752.314245179) / 3;

export type NearbyEngine = 'postgis' | 'haversine';

export interface NearbyPlace {
  id: number;
  name: string;
  day_id: number;
  lat: number;
  lng: number;
  /** Whole metres. */
  distance_m: number;
}

export interface NearbyQuery {
  tripId: number;
  center: { lat: number; lng: number };
  radiusM: number;
  limit: number;
}

/** Great-circle distance on the same sphere, in metres: the reference the tests compare both engines with. */
export function haversineMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Which engine this server has is read once a minute: the owner installs the extension on a running server.
const ENGINE_TTL_MS = 60_000;
let cached: { schema: string | null; at: number } | null = null;

/** Test hook: forget the cached answer. */
export function __resetNearbyEngineForTests(): void {
  cached = null;
}

async function extensionSchema(db: Db): Promise<string | null> {
  const now = Date.now();
  if (cached && now - cached.at < ENGINE_TTL_MS) return cached.schema;
  const schema = await postgisSchema(db);
  cached = { schema, at: now };
  return schema;
}

/** The engine `placesNear` uses on this database when it is not told which. */
export async function nearbyEngine(db: Db): Promise<NearbyEngine> {
  return (await extensionSchema(db)) ? 'postgis' : 'haversine';
}

function distanceSql(engine: NearbyEngine, schema: string | null, center: { lat: number; lng: number }): { distance: SQL; within: (r: number) => SQL } {
  if (engine === 'postgis') {
    if (!schema) throw new Error('PostGIS is not installed in this database');
    const s = sql.identifier(schema);
    // The same expression as the index of migration 0042, so ST_DWithin can use it.
    const place = sql`${s}.geography(${s}.st_setsrid(${s}.st_makepoint(a.lng::double precision, a.lat::double precision), 4326))`;
    const point = sql`${s}.geography(${s}.st_setsrid(${s}.st_makepoint(${center.lng}::double precision, ${center.lat}::double precision), 4326))`;
    return {
      distance: sql`${s}.st_distance(${place}, ${point}, false)`,
      within: (r) => sql`${s}.st_dwithin(${place}, ${point}, ${r}::double precision, false)`,
    };
  }
  const distance = sql`(2 * ${EARTH_RADIUS_M}::double precision * asin(least(1::double precision, sqrt(
      power(sin(radians(a.lat::double precision - ${center.lat}::double precision) / 2), 2)
      + cos(radians(${center.lat}::double precision)) * cos(radians(a.lat::double precision))
        * power(sin(radians(a.lng::double precision - ${center.lng}::double precision) / 2), 2)))))`;
  return { distance, within: (r) => sql`${distance} <= ${r}::double precision` };
}

/**
 * The trip's places (activities with coordinates) within `radiusM` of `center`, nearest first, at most `limit`.
 * `engine` defaults to PostGIS when the extension is installed, haversine otherwise.
 */
export async function placesNear(db: Db, q: NearbyQuery, engine?: NearbyEngine): Promise<{ engine: NearbyEngine; places: NearbyPlace[] }> {
  const schema = await extensionSchema(db);
  const use: NearbyEngine = engine ?? (schema ? 'postgis' : 'haversine');
  const { distance, within } = distanceSql(use, schema, q.center);
  const result = await db.execute(sql`
    SELECT a.id, a.name, a.day_id, a.lat::double precision AS lat, a.lng::double precision AS lng, ${distance} AS distance
      FROM activities a
      JOIN days d ON d.id = a.day_id
      JOIN destinations de ON de.id = d.destination_id
     WHERE de.trip_id = ${q.tripId}
       AND a.lat IS NOT NULL AND a.lng IS NOT NULL
       AND ${within(q.radiusM)}
     ORDER BY round((${distance})::numeric, 2), a.id
     LIMIT ${q.limit}`);
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Array<{
    id: number;
    name: string;
    day_id: number;
    lat: number | string;
    lng: number | string;
    distance: number | string;
  }>;
  return {
    engine: use,
    places: rows.map((r) => ({
      id: Number(r.id),
      name: r.name,
      day_id: Number(r.day_id),
      lat: Number(r.lat),
      lng: Number(r.lng),
      distance_m: Math.round(Number(r.distance)),
    })),
  };
}
