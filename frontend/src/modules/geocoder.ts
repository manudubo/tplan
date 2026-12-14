import { fetchBounded, FetchStatusError } from './boundedFetch';
import { locale } from '@/i18n/locale';

/** One time budget for a geocoder request (headers + body). */
export const GEOCODER_TIMEOUT_MS = 10000;

/** Keeps the HTTP status in the message and as `status`, so the search box can say who failed (UX-01). */
function keepStatusMessage(label: string) {
  return (err: unknown): never => {
    throw err instanceof FetchStatusError ? Object.assign(new Error(`${label} ${err.status}`), { status: err.status }) : err;
  };
}

export interface NominatimResult {
  lat: string;
  lon: string;
  display_name: string;
}

/**
 * SEC-18: with a backend (VITE_API_URL set, absolute or a same-origin path)
 * the editor geocodes through GET /api/geocode, which sends the OSM-required
 * identifying User-Agent, holds the upstream to 1 request/second and caches.
 * Only a demo-only build (no backend) calls Nominatim from the browser, and
 * only that build's CSP allows nominatim.openstreetmap.org (cspPlugin.ts).
 */
export function geocoderMode(raw: unknown = import.meta.env.VITE_API_URL): 'proxy' | 'direct' {
  return typeof raw === 'string' && raw.trim() !== '' ? 'proxy' : 'direct';
}

/**
 * Language the place names should come back in: the UI language first, English as the fallback. A fixed
 * "es,en" returned Spanish names to English readers and, where a place has no Spanish name, the local script,
 * which is how one list showed mixed languages.
 */
export function geocoderLanguage(): string {
  return locale() === 'es' ? 'es,en;q=0.5' : 'en';
}

/**
 * Load what the first search needs (API client, token) ahead of time, e.g. when the search box gets focus, so the
 * first request does not pay for the lazy imports and the token check on top of the network. Never throws.
 */
export function warmGeocoder(): void {
  if (geocoderMode() !== 'proxy') return;
  void Promise.all([import('@/api/client'), import('@/auth/keycloak')])
    .then(([, k]) => k.getToken())
    .catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Nominatim search
// ---------------------------------------------------------------------------

/**
 * Search places by name.
 * IMPORTANT: Only call on explicit button click — never on keypress (OSM rate limit: 1 req/s).
 * No custom User-Agent from the browser: it is a forbidden header in fetch and
 * is silently replaced by the browser's own; the proxy sets the real one.
 *
 * @param options.countrycodes  Comma-separated lower-case ISO 3166-1 alpha-2 codes: results are RESTRICTED to them.
 * @param options.viewbox       Box "minLng,minLat,maxLng,maxLat"; it only ranks results unless `bounded` is set.
 * @param options.signal       Aborts the request (a newer search made this one stale); the promise then rejects.
 * @param options.bounded      Restrict the results to `viewbox` (Nominatim's bounded=1). Ignored without a viewbox.
 *                              Callers still filter by distance: a bound is a request, not a guarantee.
 */
export async function searchNominatim(
  query: string,
  options?: { countrycodes?: string; viewbox?: string; bounded?: boolean; signal?: AbortSignal },
): Promise<NominatimResult[]> {
  const countrycodes = options?.countrycodes ?? '';
  const viewbox = options?.viewbox ?? '';
  const bounded = viewbox !== '' && options?.bounded === true;

  if (geocoderMode() === 'proxy') {
    // Loaded lazily so the demo-only path does not pull in the API client.
    const [{ apiUrl }, { getToken }] = await Promise.all([import('@/api/client'), import('@/auth/keycloak')]);
    const token = await getToken();
    let qs = `/geocode?q=${encodeURIComponent(query)}`;
    if (countrycodes) qs += `&countrycodes=${encodeURIComponent(countrycodes)}`;
    if (viewbox) qs += `&viewbox=${encodeURIComponent(viewbox)}`;
    if (bounded) qs += '&bounded=1';
    const body = await fetchBounded(
      apiUrl(qs),
      r => r.json() as Promise<{ success?: boolean; data?: NominatimResult[] }>,
      GEOCODER_TIMEOUT_MS,
      { headers: { Authorization: `Bearer ${token}`, 'Accept-Language': geocoderLanguage() }, signal: options?.signal },
    ).catch(keepStatusMessage('Geocoder error'));
    if (!body.success || !Array.isArray(body.data)) throw new Error('Geocoder error');
    return body.data;
  }

  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', '5');
  if (countrycodes) url.searchParams.set('countrycodes', countrycodes);
  if (viewbox) { url.searchParams.set('viewbox', viewbox); url.searchParams.set('bounded', bounded ? '1' : '0'); }

  return fetchBounded(
    url.toString(),
    r => r.json() as Promise<NominatimResult[]>,
    GEOCODER_TIMEOUT_MS,
    { headers: { 'Accept-Language': geocoderLanguage() }, signal: options?.signal },
  ).catch(keepStatusMessage('Nominatim error'));
}

/**
 * Detect if input string is a Google Maps URL.
 */
export function isGoogleMapsUrl(input: string): boolean {
  return (
    input.includes('google.com/maps') ||
    input.includes('maps.google.com') ||
    input.includes('goo.gl/maps')
  );
}

/**
 * Extract lat/lng from a Google Maps URL.
 * Handles three patterns:
 *  1. /@lat,lng,zoom  (place URL)
 *  2. ?q=lat,lng       (query URL)
 *  3. !3d<lat>!4d<lng> (embedded data URL)
 * Returns null if no coordinate pattern is found.
 */
export function extractCoordsFromGoogleMapsUrl(
  url: string,
): { lat: string; lng: string } | null {
  const atMatch = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (atMatch) return { lat: atMatch[1], lng: atMatch[2] };

  const qMatch = url.match(/[?&]q=(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (qMatch) return { lat: qMatch[1], lng: qMatch[2] };

  const dataMatch = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (dataMatch) return { lat: dataMatch[1], lng: dataMatch[2] };

  return null;
}
