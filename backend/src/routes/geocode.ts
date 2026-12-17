import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth';
import { dbMiddleware } from '../middleware/db';
import { ensureUserProvisioned } from '../middleware/user';
import { requireVerifiedEmail } from '../middleware/verified-email';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { isDevelopment } from '../config/environment';
import { log } from '../observability/logger';
import type { ContextVariables, Env } from '../types';
import { problem } from '../http/problem';

/**
 * GET /api/geocode?q=… — Nominatim proxy (SEC-18).
 *
 * Why a proxy: the OSM Nominatim usage policy asks for an identifying
 * User-Agent with contact details (browsers cannot set one), at most 1 request
 * per second for the whole application, and caching of results. Calling it
 * from every visitor's browser also leaked each search plus the visitor's IP
 * to a third party.
 *
 *  - authenticated users only (it is an editor feature; an open relay would
 *    let anyone spend our Nominatim quota and get our UA banned);
 *  - per-IP and per-user rate limits (POLICIES.geocode*);
 *  - a process-wide 1 req/s gate to the upstream; callers wait for a slot up
 *    to MAX_QUEUE_WAIT_MS, then get 429 geocoder_busy;
 *  - normalised query cache (24 h, bounded LRU) — repeated lookups cost nothing;
 *  - the upstream answer is reduced to {lat, lon, display_name} plus the OSM `category` and `type` when both are plain
 *    tags (a-z and _ only), so the list can say what each row is ("station" next to the shrine of the same name);
 *  - optional scope, forwarded to Nominatim: `countrycodes=jp,es` (ISO alpha-2, restricts the
 *    results to those countries) and `viewbox=minLng,minLat,maxLng,maxLat` with `bounded=1`
 *    (restricts them to the box; without `bounded` the box only ranks). Both are part of the cache
 *    key, so a scoped search never answers an unscoped one. A malformed scope is a 400, never
 *    silently dropped: ignoring it would show the owner places from other countries.
 *
 * Config: NOMINATIM_CONTACT (email or URL, required outside development),
 * NOMINATIM_URL (default the public instance; https only outside development),
 * NOMINATIM_USER_AGENT (optional product token(s), e.g. "TravelMap-selfhost/1.0";
 * default DEFAULT_USER_AGENT_PRODUCT; an invalid value falls back to the default
 * and is refused at boot by the Node server, node/config.ts).
 */
/**
 * Machine-readable `code` of an error that a third-party service caused (Nominatim, Google News), not this server
 * (UX-01). It still answers 502 (the upstream failed us), but with our JSON envelope and this code, so the browser
 * can tell it apart from a proxy's 502 when the app itself is down: the screen that asked says "that service is not
 * answering", and the global "cannot reach the server" banner stays away.
 */
export const UPSTREAM_UNAVAILABLE = 'upstream_unavailable';

export const DEFAULT_NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const MIN_INTERVAL_MS = 1000;
const MAX_QUEUE_WAIT_MS = 5000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 1000;
const UPSTREAM_TIMEOUT_MS = 8000;
const MAX_UPSTREAM_BYTES = 256 * 1024;
const MAX_RESULTS = 5;

export interface GeocodeResult {
  lat: string;
  lon: string;
  display_name: string;
  /** OSM main tag key ("railway", "amenity", "tourism"), when it is a plain tag. */
  category?: string;
  /** OSM main tag value ("station", "place_of_worship", "museum"), when it is a plain tag. */
  type?: string;
}

/** An OSM tag key or value as Nominatim sends it: anything else is dropped, never passed on. */
const OSM_TAG = /^[a-z][a-z0-9_]{0,39}$/;

const cache = new Map<string, { at: number; results: GeocodeResult[] }>();
let nextSlotAt = 0;
let clock: () => number = () => Date.now();
let sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Test hook. */
export function __resetGeocoderForTests(opts: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
  cache.clear();
  reverseCache.clear();
  nextSlotAt = 0;
  clock = opts.now ?? (() => Date.now());
  sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
}

const MAX_COUNTRYCODES = 30;

/**
 * `countrycodes` as Nominatim wants it (lower-case alpha-2, comma separated), sorted and
 * deduplicated so equivalent scopes share a cache entry. '' = no restriction; null = malformed.
 */
export function normaliseCountrycodes(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return '';
  const codes = raw.split(',').map((c) => c.trim().toLowerCase());
  if (codes.length > MAX_COUNTRYCODES || codes.some((c) => !/^[a-z]{2}$/.test(c))) return null;
  return [...new Set(codes)].sort().join(',');
}

/**
 * `viewbox` as "minLng,minLat,maxLng,maxLat": four plain decimals inside the world, west < east and
 * south < north. A box over the antimeridian or a pole is not representable here, the client sends
 * none and filters by distance instead. '' = none; null = malformed.
 */
export function normaliseViewbox(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return '';
  const parts = raw.split(',').map((p) => p.trim());
  if (parts.length !== 4 || parts.some((p) => !/^-?\d{1,3}(\.\d{1,7})?$/.test(p))) return null;
  const [minLng, minLat, maxLng, maxLat] = parts.map(Number) as [number, number, number, number];
  if (Math.abs(minLng) > 180 || Math.abs(maxLng) > 180 || Math.abs(minLat) > 90 || Math.abs(maxLat) > 90) return null;
  if (minLng >= maxLng || minLat >= maxLat) return null;
  return [minLng, minLat, maxLng, maxLat].join(',');
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Normalised query, or null when unusable. */
export function normaliseQuery(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || raw.length > 1000 || CONTROL.test(raw)) return null;
  const q = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (q.length < 2 || q.length > 200 || CONTROL.test(q)) return null;
  return q;
}

/** Only simple language ranges pass through; anything else becomes the default. */
export function acceptLanguage(raw: string | undefined): string {
  const v = raw?.trim() ?? '';
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?(\s*;\s*q=[01](\.\d{1,3})?)?(\s*,\s*[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?(\s*;\s*q=[01](\.\d{1,3})?)?){0,5}$/.test(v) &&
    v.length <= 64
    ? v
    : 'es,en';
}

export const DEFAULT_USER_AGENT_PRODUCT = 'TPlan/1.0';
const TOKEN = "[A-Za-z0-9!#$%&'*+.^_`|~-]+";
const PRODUCTS = new RegExp(`^${TOKEN}(/${TOKEN})?( ${TOKEN}(/${TOKEN})?){0,2}$`);

/** NOMINATIM_USER_AGENT as product token(s) (RFC 9110 `product`, up to 3), or null when unusable. */
export function userAgentProduct(raw: string | undefined): string | null {
  const v = raw?.trim() ?? '';
  return v.length > 0 && v.length <= 100 && PRODUCTS.test(v) ? v : null;
}

export function userAgent(contact: string, product?: string): string {
  return `${userAgentProduct(product) ?? DEFAULT_USER_AGENT_PRODUCT} (+${contact})`;
}

function upstreamUrl(env: Env): URL | null {
  const raw = env.NOMINATIM_URL?.trim() || DEFAULT_NOMINATIM_URL;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || (u.protocol === 'http:' && isDevelopment(env))) return u;
  } catch {
    /* fallthrough */
  }
  return null;
}

/** Rows of one place closer than this and with the same short name are listed once (V4-05). */
const DEDUPE_RADIUS_M = 150;
/** Two rows with the same full label are indistinguishable in the list: one is enough within this distance (a city node and its municipality). */
const SAME_LABEL_RADIUS_M = 50_000;

function labelKey(displayName: string): string {
  return displayName.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function nameKey(displayName: string): string {
  const first = displayName.split(',')[0] ?? '';
  return first.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function metres(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLng = (bLng - aLng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371008 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** Nominatim answers one real place as several objects (node, way, relation): keep the best-ranked one. Exported for tests. */
export function dedupeResults(rows: readonly GeocodeResult[]): GeocodeResult[] {
  const kept: GeocodeResult[] = [];
  for (const r of rows) {
    const key = nameKey(r.display_name);
    const full = labelKey(r.display_name);
    const dup = key !== '' && kept.some((k) => {
      const d = metres(Number(k.lat), Number(k.lon), Number(r.lat), Number(r.lon));
      return (nameKey(k.display_name) === key && d <= DEDUPE_RADIUS_M) || (labelKey(k.display_name) === full && d <= SAME_LABEL_RADIUS_M);
    });
    if (!dup) kept.push(r);
  }
  return kept;
}

function sanitise(data: unknown): GeocodeResult[] | null {
  if (!Array.isArray(data)) return null;
  const out: GeocodeResult[] = [];
  for (const item of data.slice(0, MAX_RESULTS)) {
    if (typeof item !== 'object' || item === null) continue;
    const { lat, lon, display_name, category, type } = item as Record<string, unknown>;
    const latN = Number(lat);
    const lonN = Number(lon);
    if (typeof lat !== 'string' || typeof lon !== 'string' || typeof display_name !== 'string') continue;
    if (!Number.isFinite(latN) || !Number.isFinite(lonN) || Math.abs(latN) > 90 || Math.abs(lonN) > 180) continue;
    const row: GeocodeResult = { lat, lon, display_name: display_name.slice(0, 500) };
    if (typeof category === 'string' && typeof type === 'string' && OSM_TAG.test(category) && OSM_TAG.test(type)) {
      row.category = category;
      row.type = type;
    }
    out.push(row);
  }
  return dedupeResults(out);
}

async function takeUpstreamSlot(): Promise<boolean> {
  const now = clock();
  const slot = Math.max(now, nextSlotAt);
  if (slot - now > MAX_QUEUE_WAIT_MS) return false;
  nextSlotAt = slot + MIN_INTERVAL_MS;
  if (slot > now) await sleep(slot - now);
  return true;
}

const geocode = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

geocode.use('*', rateLimit(POLICIES.geocodePerIp), authMiddleware, dbMiddleware, ensureUserProvisioned, requireVerifiedEmail, rateLimit(POLICIES.geocodePerUser));

geocode.get('/', async (c) => {
  const q = normaliseQuery(c.req.query('q'));
  if (!q) return problem(c, 400, 'invalid_query');

  const countrycodes = normaliseCountrycodes(c.req.query('countrycodes'));
  if (countrycodes === null) return problem(c, 400, 'invalid_countrycodes');
  const viewbox = normaliseViewbox(c.req.query('viewbox'));
  if (viewbox === null) return problem(c, 400, 'invalid_viewbox');
  const bounded = viewbox !== '' && c.req.query('bounded') === '1';

  const contact = c.env.NOMINATIM_CONTACT?.trim() || (isDevelopment(c.env) ? 'development@localhost' : '');
  const upstream = upstreamUrl(c.env);
  if (!contact || !upstream) {
    log.error('geocode.not_configured', { missing: !contact ? 'NOMINATIM_CONTACT' : 'NOMINATIM_URL (https)' });
    return problem(c, 503, 'geocoder_not_configured');
  }

  const lang = acceptLanguage(c.req.header('accept-language'));
  const key = `${lang}|${countrycodes}|${viewbox}|${bounded ? 'b' : ''}|${q.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && clock() - hit.at < CACHE_TTL_MS) {
    cache.delete(key); // refresh LRU position
    cache.set(key, hit);
    c.header('Cache-Control', 'private, max-age=3600');
    return c.json({ success: true, data: hit.results });
  }

  if (!(await takeUpstreamSlot())) {
    return problem(c, 429, 'geocoder_busy', { retryAfter: 5 });
  }

  const url = new URL(upstream.href);
  url.searchParams.set('q', q);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', String(MAX_RESULTS));
  if (countrycodes) url.searchParams.set('countrycodes', countrycodes);
  if (viewbox) {
    url.searchParams.set('viewbox', viewbox);
    if (bounded) url.searchParams.set('bounded', '1');
  }
  let results: GeocodeResult[] | null = null;
  try {
    const res = await fetch(url.href, {
      headers: { 'User-Agent': userAgent(contact, c.env.NOMINATIM_USER_AGENT), 'Accept-Language': lang, Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'error',
    });
    if (res.ok) {
      const text = await res.text();
      if (text.length <= MAX_UPSTREAM_BYTES) results = sanitise(JSON.parse(text));
    } else {
      log.warn('geocode.upstream_status', { status: res.status });
    }
  } catch (err) {
    log.warn('geocode.upstream_error', { error: err });
  }
  if (!results) return problem(c, 502, UPSTREAM_UNAVAILABLE, { error: 'geocoder_unavailable' });

  cache.set(key, { at: clock(), results });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  c.header('Cache-Control', 'private, max-age=3600');
  return c.json({ success: true, data: results });
});

/**
 * GET /api/geocode/reverse?lat=…&lon=… — the name of a point (Nominatim `reverse`), for "add here" on the editor's map
 * (docs/design/MAP-CANVAS.md). Same proxy rules as the search above: authenticated, the same per-IP and per-user limits
 * (the middleware of this router), the same process-wide 1 req/s gate to the upstream and a 24 h bounded cache.
 *
 *  - the point is rounded to 4 decimals (about 11 m) before it is cached or sent: a finger is less precise than that, nearby
 *    presses share an answer, and the upstream never sees more precision than the name needs;
 *  - the answer is reduced to {name, display_name}; a point with no address (open sea) answers `data: null`, which is cached
 *    too (asking again will not find one);
 *  - the upstream URL is NOMINATIM_URL with its last segment `search` replaced by `reverse` (a self-hosted Nominatim
 *    serves both under one base).
 */
export const REVERSE_DECIMALS = 4;

export interface ReverseResult {
  name: string;
  display_name: string;
}

const reverseCache = new Map<string, { at: number; result: ReverseResult | null }>();

/** A coordinate as the query gives it: plain decimal, inside `limit`, rounded to REVERSE_DECIMALS. null = malformed. */
export function parseCoordinate(raw: string | undefined, limit: number): number | null {
  const v = raw?.trim() ?? '';
  if (!/^-?\d{1,3}(\.\d{1,12})?$/.test(v)) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || Math.abs(n) > limit) return null;
  const f = 10 ** REVERSE_DECIMALS;
  return Math.round(n * f) / f;
}

/** NOMINATIM_URL's sibling `reverse` endpoint (same origin and base path). */
export function reverseUrlOf(search: URL): URL {
  const u = new URL(search.href);
  u.search = '';
  u.pathname = /\/search\/?$/.test(u.pathname) ? u.pathname.replace(/\/search\/?$/, '/reverse') : u.pathname.replace(/\/?$/, '/reverse');
  return u;
}

function sanitiseReverse(data: unknown): ReverseResult | null | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  const { name, display_name, error } = data as Record<string, unknown>;
  if (typeof error === 'string') return null; // "Unable to geocode": nothing there, a real answer
  if (typeof display_name !== 'string' || display_name.trim() === '') return undefined;
  const label = display_name.replace(CONTROL_ALL, ' ').trim().slice(0, 500);
  const own = typeof name === 'string' ? name.replace(CONTROL_ALL, ' ').trim() : '';
  const first = label.split(',')[0]?.trim() ?? '';
  return { name: (own || first || label).slice(0, 255), display_name: label };
}

// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f]/g;

geocode.get('/reverse', async (c) => {
  const lat = parseCoordinate(c.req.query('lat'), 90);
  const lon = parseCoordinate(c.req.query('lon'), 180);
  if (lat === null || lon === null) return problem(c, 400, 'invalid_coordinates');

  const contact = c.env.NOMINATIM_CONTACT?.trim() || (isDevelopment(c.env) ? 'development@localhost' : '');
  const upstream = upstreamUrl(c.env);
  if (!contact || !upstream) {
    log.error('geocode.not_configured', { missing: !contact ? 'NOMINATIM_CONTACT' : 'NOMINATIM_URL (https)' });
    return problem(c, 503, 'geocoder_not_configured');
  }

  const lang = acceptLanguage(c.req.header('accept-language'));
  const key = `${lang}|${lat}|${lon}`;
  const hit = reverseCache.get(key);
  if (hit && clock() - hit.at < CACHE_TTL_MS) {
    reverseCache.delete(key);
    reverseCache.set(key, hit);
    c.header('Cache-Control', 'private, max-age=3600');
    return c.json({ success: true, data: hit.result });
  }

  if (!(await takeUpstreamSlot())) {
    return problem(c, 429, 'geocoder_busy', { retryAfter: 5 });
  }

  const url = reverseUrlOf(upstream);
  url.searchParams.set('lat', String(lat));
  url.searchParams.set('lon', String(lon));
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('zoom', '18');
  let result: ReverseResult | null | undefined;
  try {
    const res = await fetch(url.href, {
      headers: { 'User-Agent': userAgent(contact, c.env.NOMINATIM_USER_AGENT), 'Accept-Language': lang, Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'error',
    });
    if (res.ok) {
      const text = await res.text();
      if (text.length <= MAX_UPSTREAM_BYTES) result = sanitiseReverse(JSON.parse(text));
    } else {
      log.warn('geocode.upstream_status', { status: res.status, reverse: true });
    }
  } catch (err) {
    log.warn('geocode.upstream_error', { error: err, reverse: true });
  }
  if (result === undefined) return problem(c, 502, UPSTREAM_UNAVAILABLE, { error: 'geocoder_unavailable' });

  reverseCache.set(key, { at: clock(), result });
  while (reverseCache.size > CACHE_MAX) reverseCache.delete(reverseCache.keys().next().value as string);
  c.header('Cache-Control', 'private, max-age=3600');
  return c.json({ success: true, data: result });
});

export default geocode;
