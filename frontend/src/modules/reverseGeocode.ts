/**
 * The name of a point on the map, for "add here" (docs/design/MAP-CANVAS.md): GET /api/geocode/reverse, the server's
 * Nominatim proxy, which holds the upstream to 1 request per second, applies the per-user limits and caches for a day.
 *
 * This side adds what keeps the requests few: the point is rounded to 4 decimals (about 11 m, the same rounding as the
 * server) so a second press near the first one is answered from memory; two asks for the same point share one request; and
 * a failure is never cached (the next press may try again). A demo-only build (no API) has no proxy and asks nobody: the
 * caller then uses its own fallback name.
 */
import { fetchBounded } from './boundedFetch';
import { geocoderLanguage, geocoderMode, GEOCODER_TIMEOUT_MS } from './geocoder';

export interface PointName {
  /** Short name (the place's own name, else the first part of the label). */
  name: string;
  /** Full label as the geocoder wrote it. */
  label: string;
}

export const REVERSE_DECIMALS = 4;
const MAX_CACHED = 100;

/** The point as it is cached and sent. */
export function roundPoint(lat: number, lng: number): { lat: number; lng: number } {
  const f = 10 ** REVERSE_DECIMALS;
  return { lat: Math.round(lat * f) / f, lng: Math.round(lng * f) / f };
}

export interface ReverseDeps {
  /** One GET to the API (path under /api), answering the parsed body; rejects on a failure. */
  get(path: string, signal?: AbortSignal): Promise<unknown>;
  /** The UI language the name should come in (part of the cache key). */
  language(): string;
}

export type ReverseGeocoder = (lat: number, lng: number, signal?: AbortSignal) => Promise<PointName | null>;

export function createReverseGeocoder(deps: ReverseDeps): ReverseGeocoder {
  const cache = new Map<string, PointName | null>();
  const inflight = new Map<string, Promise<PointName | null>>();
  return async (lat, lng, signal) => {
    const p = roundPoint(lat, lng);
    const key = `${deps.language()}|${p.lat}|${p.lng}`;
    if (cache.has(key)) {
      const hit = cache.get(key)!;
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    let pending = inflight.get(key);
    if (!pending) {
      pending = deps.get(`/geocode/reverse?lat=${p.lat}&lon=${p.lng}`, signal).then((body) => {
        const data = (body as { success?: boolean; data?: unknown } | null)?.data;
        if (!(body as { success?: boolean } | null)?.success) throw new Error('Reverse geocoder error');
        const d = data as { name?: unknown; display_name?: unknown } | null;
        const named = d && typeof d.name === 'string' && d.name.trim() && typeof d.display_name === 'string'
          ? { name: d.name.trim(), label: d.display_name }
          : null;
        cache.set(key, named);
        while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
        return named;
      }).finally(() => { inflight.delete(key); });
      inflight.set(key, pending);
    }
    return pending;
  };
}

let shared: ReverseGeocoder | null = null;

/** The app's reverse geocoder; null in a demo-only build (no API to ask). */
export function reverseGeocoder(): ReverseGeocoder | null {
  if (geocoderMode() !== 'proxy') return null;
  shared ??= createReverseGeocoder({
    language: geocoderLanguage,
    async get(path, signal) {
      const [{ apiUrl }, { getToken }] = await Promise.all([import('@/api/client'), import('@/auth/keycloak')]);
      const token = await getToken();
      return fetchBounded(apiUrl(path), (r) => r.json() as Promise<unknown>, GEOCODER_TIMEOUT_MS, {
        headers: { Authorization: `Bearer ${token}`, 'Accept-Language': geocoderLanguage() },
        signal,
      });
    },
  });
  return shared;
}
