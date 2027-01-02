import { createHash } from 'node:crypto';
import type { Page, Route } from '@playwright/test';
import { mockUserApiResponse } from './mockTrip';
import { apiContract, apiError, apiStatus, apiStatusV2, validationFailure } from './contracts';
import { collabRoute } from './collabRoutes';
import { rejectUnmodelled } from './unmodelled';
import type { Violation } from './unmodelled';
import { answerCityFeed, cityFeedMock, type CityFeedMock } from './mockCityFeed';
import { activityRow, bankPlaceRow, dayRow, destinationRow, hotelRow, slugFor, transitRow, tripDetail, tripRow } from './apiRows';
import { checkPrecondition, etagHeader, honouredIfMatch, optionalIfMatch, versionOf } from './preconditions';
import type { CallerAs, Refusal } from './preconditions';

/**
 * Stateful in-memory backend for the trip editor: what the editor writes is what
 * a reload reads back, like the real API (ids assigned on create, nested
 * destinations -> days -> activities, order by order_index, cascade deletes).
 * Also answers /geocode from a small gazetteer, with switchable failure modes.
 */

export interface ApiCall { method: string; path: string; body: unknown; /** Query string as the app sent it (the geocoder's q / countrycodes / viewbox). */ query?: Record<string, string> }

/**
 * What the real route does with `countries` (backend/src/validation/schemas.ts, tripCountries): trimmed and
 * upper-cased ISO alpha-2 codes, deduplicated, at most 30; null = the request is a 422.
 */
export function normaliseCountries(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > 30) return null;
  const out: string[] = [];
  for (const c of raw) {
    const code = typeof c === 'string' ? c.trim().toUpperCase() : '';
    if (!/^[A-Z]{2}$/.test(code)) return null;
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

type Row = Record<string, unknown> & { id: number };
interface Activity extends Row { order_index: number }
interface Day extends Row { activities: Activity[]; order_index: number }
interface Dest extends Row { days: Day[]; hotel: Row | null; order_index: number }
interface Trip extends Row { destinations: Dest[]; transits?: Row[]; bank?: Row[] }

/** A geocoder row; `cc` (ISO alpha-2, lower case) is what the fake filters `countrycodes` by, like Nominatim, and is not sent. */
type GazetteerHit = { lat: string; lon: string; display_name: string; cc: string };

export const GAZETTEER: Array<{ q: RegExp; hits: GazetteerHit[] }> = [
  { q: /tokyo|tokio/i, hits: [{ lat: '35.6768', lon: '139.7638', display_name: 'Tokyo, Japan', cc: 'jp' }] },
  { q: /kyoto/i, hits: [{ lat: '35.0116', lon: '135.7681', display_name: 'Kyoto, Kyoto Prefecture, Japan', cc: 'jp' }] },
  { q: /osaka/i, hits: [{ lat: '34.6937', lon: '135.5023', display_name: 'Osaka, Osaka Prefecture, Japan', cc: 'jp' }] },
  { q: /merlo/i, hits: [{ lat: '-32.3453', lon: '-65.0172', display_name: 'Merlo, San Luis, Argentina', cc: 'ar' }] },
  { q: /kinkaku|golden/i, hits: [{ lat: '35.0394', lon: '135.7292', display_name: 'Kinkaku-ji, Kita Ward, Kyoto, Japan', cc: 'jp' }] },
  { q: /fushimi/i, hits: [{ lat: '34.9671', lon: '135.7727', display_name: 'Fushimi Inari Taisha, Fushimi Ward, Kyoto, Japan', cc: 'jp' }] },
  { q: /granvia/i, hits: [{ lat: '34.9858', lon: '135.7588', display_name: 'Hotel Granvia Kyoto, Shimogyo Ward, Kyoto, Japan', cc: 'jp' }] },
  // Spain, and the homonyms that sent the owner to the wrong country: a "Retiro" in Lima, one in Buenos Aires.
  { q: /madrid/i, hits: [{ lat: '40.4168', lon: '-3.7038', display_name: 'Madrid, Comunidad de Madrid, España', cc: 'es' }] },
  { q: /toledo/i, hits: [{ lat: '39.8628', lon: '-4.0273', display_name: 'Toledo, Castilla-La Mancha, España', cc: 'es' }] },
  { q: /barcelona/i, hits: [{ lat: '41.3874', lon: '2.1686', display_name: 'Barcelona, Cataluña, España', cc: 'es' }] },
  {
    q: /retiro/i,
    hits: [
      { lat: '40.4153', lon: '-3.6844', display_name: 'Parque del Retiro, Madrid, España', cc: 'es' },
      { lat: '-12.0464', lon: '-77.0428', display_name: 'Retiro, Lima, Perú', cc: 'pe' },
      { lat: '-34.5875', lon: '-58.3744', display_name: 'Retiro, Buenos Aires, Argentina', cc: 'ar' },
      { lat: '41.3874', lon: '2.1686', display_name: 'Retiro del Cid, Barcelona, España', cc: 'es' },
    ],
  },
];

export interface StoreOptions {
  trips?: unknown[];
  geocode?: 'ok' | 'down' | 'empty' | 'slow';
  /** Candidates GET /suggestions answers (a BARE array, like the real route); default none; 'down' = the route fails. */
  suggestions?: unknown[] | 'down';
  /** Delay (ms) added to every write — to probe double submit and in-flight states. */
  writeDelayMs?: number;
  /** Probe unmodelled requests on purpose: they still answer 599 and are recorded in `violations`, but do not fail the test. */
  allowUnmodelled?: boolean;
  /** GET /city-feed (news and events on the trip city view): behaviour and recorded requests. Default: a believable answer. */
  cityFeed?: CityFeedMock;
  /**
   * Who the caller is on the trip, for the If-Match rules (fixtures/preconditions.ts, QA-01): an editor, or the owner of a
   * trip that has an editor, must send If-Match on the rows people edit together (else 428). Default: the owner alone.
   */
  as?: CallerAs;
}

export interface TripStore {
  calls: ApiCall[];
  trips: Trip[];
  /** Fail the next N non-GET calls with this status (or 'abort' for a network error). */
  failNext(status: number | 'abort', count?: number, match?: RegExp): void;
  failAlways(status: number | 'abort' | null, match?: RegExp): void;
  setGeocode(mode: NonNullable<StoreOptions['geocode']>): void;
  writes(method?: string): ApiCall[];
  geocodeCalls(): number;
  /** The uploaded cover pictures by trip id (what PUT /trips/:id/cover stored), and how many GETs of one the app made. */
  covers: Map<number, { type: string; bytes: Buffer; version: string }>;
  coverFetches(): number;
  /** Requests the fake does not model (answered 599 `mock_unmodelled`; they also fail the running test unless allowUnmodelled). */
  violations: Violation[];
}

// The page and the API are different origins, so a header the client reads (ETag: the reorder answers a list, so its version
// travels only there) has to be exposed, as the real backend's CORS does (backend/src/middleware/cors.ts exposeHeaders).
const json = (status: number, body: unknown, headers?: Record<string, string>) => ({
  status, contentType: 'application/json', body: JSON.stringify(body),
  ...(headers ? { headers: { 'access-control-expose-headers': 'ETag, Retry-After, X-Request-Id', ...headers } } : {}),
});

/** What GET /trips/:id says an editor may do (backend access.ts GRANTS). */
const EDITOR_PERMISSIONS = ['read', 'edit_content'];

export async function mockTripStore(page: Page, options: StoreOptions = {}): Promise<TripStore> {
  const calls: ApiCall[] = [];
  const violations: Violation[] = [];
  let nextId = 1000;
  const trips: Trip[] = ((options.trips ?? []) as Trip[]).map((t) => JSON.parse(JSON.stringify(t)) as Trip);
  let geocode = options.geocode ?? 'ok';
  let geocodeCount = 0;
  let failures: Array<{ status: number | 'abort'; left: number; match?: RegExp }> = [];
  let always: { status: number | 'abort'; match?: RegExp } | null = null;
  let meServed = false;
  const defaultFeed = cityFeedMock();
  const covers = new Map<number, { type: string; bytes: Buffer; version: string }>();
  let coverFetchCount = 0;
  const as: CallerAs = options.as ?? { role: 'owner' };
  /** Idempotency-Key replays of the bank writes (POST /bank, POST /bank/:id/schedule): the first answer, as the backend stores it. */
  const replays = new Map<string, { status: number; body: unknown }>();

  const sorted = <T extends { order_index: number }>(a: T[]): T[] => a.sort((x, y) => x.order_index - y.order_index);

  function find(tripId: number): Trip | undefined { return trips.find((t) => t.id === tripId); }

  /**
   * A trip as GET /trips/:id sends it. Seeds written by hand in a spec (numeric coordinates, missing
   * columns) go through the row builders, so the app always sees the backend's shape (apiRows.ts).
   */
  function view(t: Trip): Trip {
    const c = JSON.parse(JSON.stringify(t)) as Trip;
    sorted(c.destinations);
    for (const d of c.destinations) {
      sorted(d.days);
      for (const day of d.days) sorted(day.activities);
    }
    return {
      ...tripRow({ ...c }),
      ...(as.role === 'editor' ? { role: 'editor', permissions: [...EDITOR_PERMISSIONS] } : {}),
      // Legs between two stops (TRANSIT-01), in route order, every column present (apiRows.transitRow).
      ...(c.transits ? { transits: sorted(c.transits.map((l) => transitRow({ ...l }) as Row & { order_index: number })) } : {}),
      // The place bank (0039): GET /trips/:id always carries it, oldest idea first (the backend orders by created_at, id).
      bank: (c.bank ?? []).map((b) => bankPlaceRow({ trip_id: c.id, ...b })),
      destinations: c.destinations.map((d) => ({
        ...destinationRow({ ...d }),
        hotel: d.hotel ? hotelRow({ destination_id: d.id, ...d.hotel }) : null,
        days: d.days.map((day) => ({
          ...dayRow({ destination_id: d.id, ...day }),
          activities: day.activities.map((a) => activityRow({ day_id: day.id, ...a })),
        })),
      })),
    } as unknown as Trip;
  }

  await page.route('**/api/**', async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^.*?\/api/, '');
    const method = req.method();
    // The planner agent (backend routes/agent.ts) is off on the real server unless AI_AGENT_ENABLED: the trip editor asks
    // GET /agent/status once and gets the plain 404 of a missing route. Answered here the same way and not recorded (it is
    // not what a spec asserts on); a spec that turns the agent on routes /api/agent/** itself (trip-edit-agent.spec.ts).
    if (path.startsWith('/agent/')) {
      return route.fulfill({ status: 404, contentType: 'application/problem+json', body: JSON.stringify({ success: false, error: 'Not found', code: 'not_found', status: 404, title: 'Not Found' }) });
    }
    // Field Web Vitals (only in a build with VITE_WEB_VITALS_BEACON, on in production): the real route answers 204 with an
    // empty body (backend/src/routes/web-vitals.ts), the page never reads it, and no spec asserts on a sample.
    if (method === 'POST' && path === '/web-vitals') return route.fulfill({ status: 204 });
    let body: Record<string, unknown> = {};
    const raw = req.postData();
    if (raw) { try { body = JSON.parse(raw) as Record<string, unknown>; } catch { body = {}; } }
    calls.push({ method, path, body, query: Object.fromEntries(url.searchParams) });

    if (method === 'OPTIONS') return route.fulfill({ status: 204 });
    const unmodelled = (reason: string) => rejectUnmodelled(route, violations, { method, path, reason }, options.allowUnmodelled);
    if (path === '/users/me') {
      if (method !== 'GET' && method !== 'PATCH') return unmodelled('only GET and PATCH are modelled on /users/me');
      // The first call of an account provisions its row (201), like the backend.
      const status = method === 'GET' && !meServed ? apiStatus('meFirstCall') : apiContract.statuses['me']!;
      if (method === 'GET') meServed = true;
      return route.fulfill(json(status, { success: true, data: (mockUserApiResponse as { data: unknown }).data }));
    }

    if (path === '/city-feed') {
      if (method !== 'GET') return unmodelled('only GET is modelled on /city-feed');
      return answerCityFeed(route, options.cityFeed ?? defaultFeed);
    }

    if (path === '/geocode') {
      geocodeCount += 1;
      if (geocode === 'down') return route.fulfill(json(502, { success: false, error: 'bad_gateway' }));
      if (geocode === 'empty') return route.fulfill(json(200, { success: true, data: [] }));
      if (geocode === 'slow') await new Promise((r) => setTimeout(r, 1500));
      const q = url.searchParams.get('q') ?? '';
      const hit = GAZETTEER.find((g) => g.q.test(q));
      // Like Nominatim: `countrycodes` restricts the rows to those countries. `bounded` is NOT honoured here on
      // purpose: the app must filter by distance itself (a bound is a request, not a guarantee).
      const codes = (url.searchParams.get('countrycodes') ?? '').split(',').filter(Boolean);
      const rows = (hit ? hit.hits : []).filter((g) => codes.length === 0 || codes.includes(g.cc));
      return route.fulfill(json(200, { success: true, data: rows.map(({ cc: _cc, ...row }) => row) }));
    }

    // The city view's Wikidata suggestions: the real route answers a BARE array (no envelope), `[]` when the upstream
    // has nothing or is unreachable (backend/src/routes/suggestions.ts), which is what a hermetic run is. A spec that
    // needs candidates passes `suggestions`.
    if (path === '/suggestions') {
      if (method !== 'GET') return unmodelled('only GET is modelled on /suggestions');
      if (options.suggestions === 'down') return route.fulfill(json(502, { error: 'bad_gateway' }));
      return route.fulfill(json(200, options.suggestions ?? []));
    }

    if (method !== 'GET') {
      const fail = failures.find((f) => f.left > 0 && (!f.match || f.match.test(`${method} ${path}`)));
      const forced = fail ?? (always && (!always.match || always.match.test(`${method} ${path}`)) ? always : null);
      if (forced) {
        if (fail) fail.left -= 1;
        if (forced.status === 'abort') return route.abort('failed');
        if (forced.status === 422) return route.fulfill(validationFailure([{ path: 'name', message: 'Rejected by the mock' }]));
        if (forced.status === 500) return route.fulfill(apiError('internal'));
        if (forced.status === 429) return route.fulfill({ ...apiError('rateLimited', { retryAfter: 30 }), headers: { 'retry-after': '30' } });
        return route.fulfill(json(forced.status, { success: false, error: 'mock_failure' }));
      }
      if (options.writeDelayMs) await new Promise((r) => setTimeout(r, options.writeDelayMs));
    }

    // Optimistic concurrency (COLLAB-02, QA-01), the backend's rules in fixtures/preconditions.ts: a PATCH, PUT or DELETE of a
    // destination, day, place, hotel or leg checks If-Match against the row's version (409 stale, 428 missing for two writers,
    // 400 malformed); a save bumps the version and answers it as ETag. A reorder is checked the same way against the day's
    // `order_version` (SV-04). The trip itself, only the owner's, honours If-Match (409 stale, never 428) and bumps its
    // version; a move honours it when sent without bumping. A spec plays "somebody else saved" by raising `version` on the row in `trips`.
    const ifMatch = req.headers()['if-match'];
    const refuse = (r: Refusal) => route.fulfill(json(r.status, r.body));
    const versioned = (row: object | null | undefined): Refusal | null => checkPrecondition(ifMatch, as, row ? versionOf(row) : null);
    const bump = <T extends object>(row: T): T => { (row as { version?: unknown }).version = versionOf(row) + 1; return row; };
    const ok = (data: unknown, status = 200, headers?: Record<string, string>) => route.fulfill(json(status, { success: true, data }, headers));
    const saved = (row: object, data: unknown) => ok(data, 200, etagHeader(versionOf(row)));
    const notFound = (what = 'Not found') => route.fulfill(json(404, { success: false, error: what }));
    const deleted = (kind: keyof typeof apiContract.deleteMessages) => route.fulfill(json(apiContract.statuses['delete']!, { success: true, message: apiContract.deleteMessages[kind] }));
    const bare = (row: object, ...children: string[]): Record<string, unknown> => {
      const copy: Record<string, unknown> = { ...row };
      for (const c of children) delete copy[c];
      return copy;
    };
    const parts = path.split('/').filter(Boolean); // trips, id, destinations, id, days, id, activities, id

    if (parts[0] !== 'trips') return unmodelled('no such route in the fake');

    // Collaboration writes (invite, role, remove, resend, leave, answer an invitation): fixtures/collabRoutes.ts.
    const collab = collabRoute(method, path, body);
    if (collab) return route.fulfill(json(collab.status, collab.body));

    // The dashboard's lazily imported "Shared with me" section: nothing is shared with the caller and nothing is pending.
    if (parts.length === 2 && (parts[1] === 'shared' || parts[1] === 'invitations')) {
      if (method !== 'GET') return unmodelled(`only GET is modelled on /trips/${parts[1]}`);
      return ok([]);
    }

    if (parts.length === 1) {
      if (method === 'GET') return ok(trips.map(view));
      if (method === 'POST') {
        const name = body['name'];
        if (typeof name !== 'string' || !name.trim() || name.length > 255) return route.fulfill(validationFailure([{ path: 'name', message: 'String must contain at least 1 character(s)' }]));
        if ('countries' in body) {
          const countries = normaliseCountries(body['countries']);
          if (!countries) return route.fulfill(validationFailure([{ path: 'countries', message: 'must be ISO 3166-1 alpha-2 codes' }]));
          body = { ...body, countries };
        }
        const id = nextId++;
        const t = { ...tripRow({ id, ...body }), destinations: [] } as unknown as Trip;
        trips.push(t);
        return ok(bare(view(t), 'destinations'), 201);
      }
    }

    const trip = find(Number(parts[1]));
    if (!trip) return route.fulfill(apiError('tripNotFound'));
    if (parts.length === 2) {
      if (method === 'GET') return ok(view(trip));
      // The trip's own facts (SV-04): If-Match honoured, never required; a PATCH bumps the version and answers it as ETag.
      if (method === 'PATCH' || method === 'DELETE') { const pre = honouredIfMatch(ifMatch, versionOf(trip)); if (pre) return refuse(pre); }
      if (method === 'PATCH') {
        if ('countries' in body) {
          const countries = normaliseCountries(body['countries']);
          if (!countries) return route.fulfill(validationFailure([{ path: 'countries', message: 'must be ISO 3166-1 alpha-2 codes' }]));
          body = { ...body, countries };
        }
        Object.assign(trip, body);
        if (typeof body['cover_image_url'] === 'string') { trip['cover_version'] = null; covers.delete(Number(parts[1])); }
        if (trip.is_public && !trip.public_slug) trip.public_slug = slugFor(trip.id);
        bump(trip);
        return saved(trip, bare(view(trip), 'destinations'));
      }
      if (method === 'DELETE') { trips.splice(trips.indexOf(trip), 1); return deleted('trip'); }
    }

    // The uploaded cover (backend routes/cover.ts): PUT keeps the re-encoded picture (WebP or JPEG, at most 120 000 bytes, the
    // type must match the bytes), points the trip at it and drops any link; GET answers the bytes with the version as ETag;
    // DELETE removes it. The version is the first 16 hex digits of the SHA-256, like the real one.
    if (parts.length === 3 && parts[2] === 'cover') {
      const tripNo = Number(parts[1]);
      if (method === 'GET') {
        coverFetchCount += 1;
        const c = covers.get(tripNo);
        if (!c) return route.fulfill(json(404, { success: false, error: 'This trip has no uploaded cover', code: 'no_cover' }));
        return route.fulfill({ status: 200, contentType: c.type, headers: { etag: `"${c.version}"` }, body: c.bytes });
      }
      if (method === 'PUT') {
        const bytes = req.postDataBuffer() ?? Buffer.alloc(0);
        const type = (req.headers()['content-type'] ?? '').split(';')[0]!.trim();
        const isWebp = bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
        const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (bytes.length > 120_000) return route.fulfill(json(413, { success: false, error: 'That picture is too large.', code: 'cover_too_large', max_bytes: 120_000 }));
        if (!(isWebp && type === 'image/webp') && !(isJpeg && type === 'image/jpeg')) return route.fulfill(json(415, { success: false, error: 'Only WebP and JPEG pictures are accepted', code: 'cover_unsupported_type' }));
        const version = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
        covers.set(tripNo, { type, bytes, version });
        trip['cover_version'] = version;
        trip['cover_image_url'] = null;
        return ok({ cover_version: version, cover_image_url: null, bytes: bytes.length });
      }
      if (method === 'DELETE') {
        covers.delete(tripNo);
        trip['cover_version'] = null;
        return route.fulfill(json(apiContract.statuses['delete']!, { success: true, message: 'Cover removed' }));
      }
      return unmodelled('only GET, PUT and DELETE are modelled on /trips/:id/cover');
    }

    // The editor's share step: collaborator panel and "Add to calendar" panel (lazily imported). The caller owns the trip,
    // nobody else is invited and no calendar link exists.
    if (parts.length === 3 && (parts[2] === 'collaborators' || parts[2] === 'calendar')) {
      if (method !== 'GET') return unmodelled(`only GET is modelled on /trips/:id/${parts[2]}`);
      return ok(parts[2] === 'collaborators' ? { role: 'owner', owner_name: undefined, collaborators: [] } : { enabled: false });
    }

    // Transit legs (TRANSIT-01), like backend/src/routes/trips.ts: GET lists in route order; POST and PATCH validate with the
    // real schema's rules (known mode, two different stops of THIS trip, arrival not before departure, price = amount + currency
    // together, at least one field on PATCH), times are stored the way the database reads them back (`YYYY-MM-DD HH:MM:SS`);
    // PATCH honours If-Match (409 stale_trip) and bumps the version; DELETE answers 'Transit deleted'; an unknown leg is a 404.
    if (parts[2] === 'transits') {
      const legs = (trip.transits ??= []);
      const invalid = (path: string, message: string) => route.fulfill(validationFailure([{ path, message }]));
      const MODES = ['flight', 'train', 'bus', 'car', 'ferry', 'other'];
      const stored = (v: unknown) => (typeof v === 'string' ? v.trim().replace('T', ' ').replace(/^(\S+ \d\d:\d\d)$/, '$1:00') : v);
      const timeOk = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(v.trim()));
      const problem = (b: Record<string, unknown>, creating: boolean, current?: Row): [string, string] | null => {
        if (creating || 'mode' in b) if (typeof b['mode'] !== 'string' || !MODES.includes(b['mode'])) return ['mode', 'Invalid enum value'];
        const stopIds = trip.destinations.map((d) => d.id);
        for (const k of ['from_destination_id', 'to_destination_id']) {
          if (creating || k in b) if (!Number.isInteger(b[k]) || (b[k] as number) <= 0) return [k, 'Expected a positive integer'];
        }
        for (const k of ['depart_at', 'arrive_at']) if (k in b && !timeOk(b[k])) return [k, 'must be a local date and time like 2026-03-01T09:30'];
        const hasAmount = b['price_minor'] !== undefined && b['price_minor'] !== null;
        const hasCurrency = b['price_currency'] !== undefined && b['price_currency'] !== null;
        if (('price_minor' in b || 'price_currency' in b) && hasAmount !== hasCurrency) return [hasAmount ? 'price_currency' : 'price_minor', 'price_minor and price_currency must be sent together (both null clears the price)'];
        if (hasAmount && (!Number.isInteger(b['price_minor']) || (b['price_minor'] as number) < 0)) return ['price_minor', 'Expected a non-negative integer'];
        const from = (b['from_destination_id'] ?? current?.['from_destination_id']) as number | undefined;
        const to = (b['to_destination_id'] ?? current?.['to_destination_id']) as number | undefined;
        if (from === to) return ['to_destination_id', 'a leg must connect two different stops'];
        const moved = ['from_destination_id', 'to_destination_id'].filter((k) => k in b).map((k) => b[k] as number);
        if (moved.some((id) => !stopIds.includes(id))) return ['from_destination_id', 'both stops must belong to this trip'];
        const dep = stored('depart_at' in b ? b['depart_at'] : current?.['depart_at']) as string | null | undefined;
        const arr = stored('arrive_at' in b ? b['arrive_at'] : current?.['arrive_at']) as string | null | undefined;
        if (dep && arr && arr < dep) return ['arrive_at', 'arrive_at must be on or after depart_at'];
        return null;
      };
      const normalised = (b: Record<string, unknown>): Record<string, unknown> => {
        const out = { ...b };
        for (const k of ['depart_at', 'arrive_at']) if (typeof out[k] === 'string') out[k] = stored(out[k]);
        return out;
      };
      if (parts.length === 3) {
        if (method !== 'GET' && method !== 'POST') return unmodelled('only GET and POST are modelled on /trips/:id/transits');
        if (method === 'GET') return ok(sorted(legs.map((l) => transitRow({ ...l }) as Row & { order_index: number })));
        if (method === 'POST') {
          const bad = problem(body, true);
          if (bad) return invalid(bad[0], bad[1]);
          const leg = transitRow({ id: nextId++, trip_id: trip.id, ...normalised(body) }) as Row;
          legs.push(leg);
          return ok(leg, 201);
        }
      }
      if (parts.length === 4) {
        if (method !== 'PATCH' && method !== 'DELETE') return unmodelled('only PATCH and DELETE are modelled on /trips/:id/transits/:transitId');
        const leg = legs.find((l) => l.id === Number(parts[3]));
        if (!leg) return notFound('Transit not found');
        if (method === 'PATCH') {
          if (Object.keys(body).length === 0) return invalid('body', 'at least one field is required');
          const bad = problem(body, false, leg);
          if (bad) return invalid(bad[0], bad[1]);
          const pre = versioned(leg);
          if (pre) return refuse(pre);
          Object.assign(leg, normalised(body)); bump(leg);
          return saved(leg, transitRow({ ...leg }));
        }
        if (method === 'DELETE') { const pre = versioned(leg); if (pre) return refuse(pre); legs.splice(legs.indexOf(leg), 1); return route.fulfill(json(apiContract.statuses['delete']!, { success: true, message: 'Transit deleted' })); }
      }
      return unmodelled('no such verb or path under /trips/:id/transits in the fake');
    }

    // The place bank (0039, docs/design/PLACE-BANK.md), like backend/src/routes/trips.ts: ideas of the trip without a day.
    // An idea is a `required` row (fixtures/preconditions.ts): DELETE and schedule check If-Match against its version; a
    // schedule removes the idea and adds a place to a day of the trip (appended, or at `index`). Both creates honour
    // Idempotency-Key (the first answer is replayed); a trip holds at most 200 ideas (TRIP_QUOTAS.bank_places). An idea may
    // name a city of the trip (`destination_id`, 0043; another trip's city is 422 stop_not_in_trip); PATCH edits it like a
    // place (If-Match required, version bumped, ETag).
    const notACity = (id: unknown) => id !== undefined && id !== null && !trip.destinations.some((d) => d.id === id);
    const cityRefused = () => route.fulfill(json(422, { success: false, error: 'Validation failed', code: 'validation_error', issues: [{ path: 'destination_id', code: 'stop_not_in_trip', message: 'destination_id must be a city of this trip' }] }));
    if (parts[2] === 'bank') {
      const bank = (trip.bank ??= []);
      const key = req.headers()['idempotency-key'];
      const once = async (answer: () => { status: number; body: unknown }) => {
        const seen = key ? replays.get(`${req.method()} ${path} ${key}`) : undefined;
        const out = seen ?? answer();
        if (key && !seen && out.status < 400) replays.set(`${req.method()} ${path} ${key}`, out);
        return route.fulfill(json(out.status, out.body));
      };
      if (parts.length === 3) {
        if (method === 'GET') return ok(bank.map((b) => bankPlaceRow({ trip_id: trip.id, ...b })));
        if (method !== 'POST') return unmodelled('only GET and POST are modelled on /trips/:id/bank');
        const name = body['name'];
        if (typeof name !== 'string' || !name.trim() || name.length > 255) return route.fulfill(validationFailure([{ path: 'name', message: 'String must contain at least 1 character(s)' }]));
        return once(() => {
          if (notACity(body['destination_id'])) return { status: 422, body: { success: false, error: 'Validation failed', code: 'validation_error', issues: [{ path: 'destination_id', code: 'stop_not_in_trip', message: 'destination_id must be a city of this trip' }] } };
          if (bank.length >= 200) return { status: 422, body: { success: false, error: 'A trip can have at most 200 bank_places', code: 'trip_quota_exceeded', resource: 'bank_places', maximum: 200 } };
          const idea = bankPlaceRow({ id: nextId++, trip_id: trip.id, name, lat: body['lat'] ?? null, lng: body['lng'] ?? null, notes: body['notes'] ?? null, maps_url: body['maps_url'] ?? null, destination_id: body['destination_id'] ?? null });
          bank.push(idea);
          return { status: 201, body: { success: true, data: idea } };
        });
      }
      const idea = bank.find((b) => b.id === Number(parts[3]));
      if (parts.length === 4) {
        if (method !== 'DELETE' && method !== 'PATCH') return unmodelled('only PATCH and DELETE are modelled on /trips/:id/bank/:bankId');
        if (!idea) return notFound('Idea not found');
        if (method === 'PATCH') {
          const fields = ['name', 'lat', 'lng', 'notes', 'maps_url', 'destination_id'].filter((k) => k in body);
          if (fields.length === 0) return route.fulfill(validationFailure([{ path: 'body', message: 'at least one field is required' }]));
          if ('name' in body && (typeof body['name'] !== 'string' || !body['name'].trim() || body['name'].length > 255)) return route.fulfill(validationFailure([{ path: 'name', message: 'String must contain at least 1 character(s)' }]));
          const pre = versioned(idea);
          if (pre) return refuse(pre);
          if (notACity(body['destination_id'])) return cityRefused();
          for (const k of fields) idea[k] = body[k];
          bump(idea);
          return saved(idea, bankPlaceRow({ trip_id: trip.id, ...idea }));
        }
        const pre = versioned(idea);
        if (pre) return refuse(pre);
        bank.splice(bank.indexOf(idea), 1);
        return route.fulfill(json(apiContract.statuses['delete']!, { success: true, message: 'Idea deleted' }));
      }
      if (parts.length === 5 && parts[4] === 'schedule' && method === 'POST') {
        // Like the backend: a malformed If-Match first; then (inside the replayable answer) the idea, If-Match, the day.
        const malformed = optionalIfMatch(ifMatch, 1);
        if (malformed && malformed.status === 400) return refuse(malformed);
        const dayId = body['day_id'];
        if (!Number.isInteger(dayId) || (dayId as number) <= 0) return route.fulfill(validationFailure([{ path: 'day_id', message: 'Expected a positive integer' }]));
        return once(() => {
          const live = bank.find((b) => b.id === Number(parts[3]));
          if (!live) return { status: 404, body: { success: false, error: 'Idea not found' } };
          const pre = versioned(live);
          if (pre) return pre;
          const day = trip.destinations.flatMap((d) => d.days).find((d) => d.id === dayId);
          if (!day) return { status: 404, body: { success: false, error: 'Target day not found' } };
          const ordered = sorted(day.activities.slice());
          const at = typeof body['index'] === 'number' ? Math.max(0, Math.min(ordered.length, body['index'] as number)) : ordered.length;
          const placed = activityRow({ id: nextId++, day_id: day.id, name: live['name'], lat: live['lat'] ?? null, lng: live['lng'] ?? null, notes: live['notes'] ?? null, maps_url: live['maps_url'] ?? null }) as unknown as Activity;
          ordered.splice(at, 0, placed);
          ordered.forEach((a, i) => { a.order_index = i; });
          day.activities.push(placed);
          bank.splice(bank.indexOf(live), 1);
          return { status: 200, body: { success: true, data: activityRow({ ...placed }) } };
        });
      }
      return unmodelled('no such verb or path under /trips/:id/bank in the fake');
    }

    if (parts[2] === 'destinations') {
      if (parts.length === 3 && method === 'POST') {
        const d: Dest = { ...destinationRow({ id: nextId++, trip_id: trip.id, ...body }), days: [], hotel: null } as unknown as Dest;
        trip.destinations.push(d);
        return ok(bare(d, 'days', 'hotel'), 201);
      }
      const dest = trip.destinations.find((d) => d.id === Number(parts[3]));
      if (!dest) return notFound('Destination not found');
      if (parts.length === 4) {
        if (method === 'PATCH') { const pre = versioned(dest); if (pre) return refuse(pre); Object.assign(dest, body); bump(dest); return saved(dest, destinationRow(bare(dest, 'days', 'hotel'))); }
        if (method === 'DELETE') {
          const pre = versioned(dest); if (pre) return refuse(pre);
          trip.destinations.splice(trip.destinations.indexOf(dest), 1);
          // 0043: its ideas stay in the bank for the whole trip (ON DELETE SET NULL).
          for (const b of trip.bank ?? []) if (b['destination_id'] === dest.id) b['destination_id'] = null;
          return deleted('destination');
        }
      }
      if (parts[4] === 'hotel') {
        // A hotel that does not exist yet has nothing to protect: no header creates it, a version for it is stale.
        if (method === 'PUT') { const pre = versioned(dest.hotel); if (pre) return refuse(pre); const was = dest.hotel ? versionOf(dest.hotel) : 0; dest.hotel = hotelRow({ ...(dest.hotel ?? {}), id: dest.hotel?.id ?? nextId++, destination_id: dest.id, ...body, version: was + 1 }) as unknown as Dest['hotel']; return saved(dest.hotel!, dest.hotel); }
        if (method === 'DELETE') { const pre = versioned(dest.hotel); if (pre) return refuse(pre); dest.hotel = null; return deleted('hotel'); }
        if (method === 'GET') return dest.hotel ? ok(dest.hotel) : route.fulfill(apiError('hotelNotFound'));
      }
      if (parts[4] === 'days') {
        if (parts.length === 5 && method === 'POST') {
          const day: Day = { ...dayRow({ id: nextId++, destination_id: dest.id, ...body }), activities: [] } as unknown as Day;
          dest.days.push(day);
          return ok(bare(day, 'activities'), 201);
        }
        const day = dest.days.find((d) => d.id === Number(parts[5]));
        if (!day) return notFound('Day not found');
        if (parts.length === 6) {
          if (method === 'PATCH') { const pre = versioned(day); if (pre) return refuse(pre); Object.assign(day, body); bump(day); return saved(day, dayRow(bare(day, 'activities'))); }
          if (method === 'DELETE') { const pre = versioned(day); if (pre) return refuse(pre); dest.days.splice(dest.days.indexOf(day), 1); return deleted('day'); }
        }
        if (parts[6] === 'activities') {
          if (parts.length === 7 && method === 'POST') {
            const a = activityRow({ id: nextId++, day_id: day.id, ...body }) as unknown as Activity;
            day.activities.push(a);
            return ok(a, 201);
          }
          if (parts[7] === 'reorder' && method === 'POST') {
            // The order is versioned by the day's own `order_version` (SV-04), apart from the day's label and colour.
            // Like the backend (BE-08 point 6): a list that is not the day's places is 400 invalid_order; with
            // API_STATUS_V2 a repeated id is 422 invalid_order before anything else, any other mismatch 409
            // ordering_mismatch after If-Match.
            const ids = (body['ordered_ids'] as number[]) ?? [];
            const refusal = reorderRefusal(ids, day.activities.map((a) => a.id));
            if (refusal?.status === 422) return route.fulfill(json(refusal.status, refusal.body));
            const orderVersion = Number((day as { order_version?: unknown }).order_version ?? 1);
            const pre = checkPrecondition(ifMatch, as, orderVersion);
            if (pre) return refuse(pre);
            if (refusal) return route.fulfill(json(refusal.status, refusal.body));
            ids.forEach((id, i) => { const a = day.activities.find((x) => x.id === id); if (a) a.order_index = i; });
            (day as { order_version?: unknown }).order_version = orderVersion + 1;
            return ok(sorted(day.activities.slice()).map((a) => activityRow({ ...a })), 200, etagHeader(orderVersion + 1));
          }
          // A to-bank resent with its Idempotency-Key answers the first answer, even though the place is gone by then.
          const toBankKey = parts[8] === 'to-bank' && method === 'POST' ? req.headers()['idempotency-key'] : undefined;
          const toBankSeen = toBankKey ? replays.get(`${req.method()} ${path} ${toBankKey}`) : undefined;
          if (toBankSeen) return route.fulfill(json(toBankSeen.status, toBankSeen.body));
          const act = day.activities.find((a) => a.id === Number(parts[7]));
          if (!act) return notFound('Activity not found');
          if (method === 'PATCH') { const pre = versioned(act); if (pre) return refuse(pre); Object.assign(act, body); bump(act); return saved(act, activityRow({ ...act })); }
          if (method === 'DELETE') { const pre = versioned(act); if (pre) return refuse(pre); day.activities.splice(day.activities.indexOf(act), 1); return deleted('activity'); }
          if (parts[8] === 'to-bank' && method === 'POST') {
            // Like the backend (0043): the place leaves its day and becomes an idea of its city in one step; If-Match is the
            // place's version and required like a delete; the bank quota counts; an Idempotency-Key replays the first answer.
            const pre = versioned(act);
            if (pre) return refuse(pre);
            const bank = (trip.bank ??= []);
            if (bank.length >= 200) return route.fulfill(json(422, { success: false, error: 'A trip can have at most 200 bank_places', code: 'trip_quota_exceeded', resource: 'bank_places', maximum: 200 }));
            day.activities.splice(day.activities.indexOf(act), 1);
            const idea = bankPlaceRow({ id: nextId++, trip_id: trip.id, name: act['name'], lat: act['lat'] ?? null, lng: act['lng'] ?? null, notes: act['notes'] ?? null, maps_url: act['maps_url'] ?? null, destination_id: dest.id });
            bank.push(idea);
            const out = { status: 200, body: { success: true, data: idea } };
            if (toBankKey) replays.set(`${req.method()} ${path} ${toBankKey}`, out);
            return route.fulfill(json(out.status, out.body));
          }
          if (parts[8] === 'move' && method === 'POST') {
            // Like the backend: a malformed If-Match is refused first, a stale one only once the target day checks out;
            // a move does not bump the place's version.
            const pre = optionalIfMatch(ifMatch, versionOf(act));
            if (pre && pre.status === 400) return refuse(pre);
            const target = dest.days.find((d) => d.id === Number(body['target_day_id']));
            if (!target) return notFound('Day not found');
            if (target === day) return route.fulfill(json(422, { success: false, error: { code: 'validation_error', message: 'The activity is already on that day' } }));
            if (pre) return refuse(pre);
            day.activities.splice(day.activities.indexOf(act), 1);
            const at = typeof body['index'] === 'number' ? Math.max(0, Math.min(target.activities.length, body['index'] as number)) : target.activities.length;
            target.activities.splice(at, 0, act);
            act.day_id = target.id;
            [day, target].forEach((d) => d.activities.forEach((a, i) => { a.order_index = i; }));
            return ok({ activity: activityRow({ ...act }), target: target.activities.map((a) => activityRow({ ...a })), source: day.activities.map((a) => activityRow({ ...a })) });
          }
        }
      }
    }
    return unmodelled('no such verb or path under /trips in the fake');
  }).then(() => undefined);

  return {
    calls,
    trips,
    failNext(status, count = 1, match) { failures.push({ status, left: count, match }); },
    failAlways(status, match) { always = status === null ? null : { status, match }; failures = []; },
    setGeocode(mode) { geocode = mode; },
    writes: (method) => calls.filter((c) => c.method !== 'GET' && c.path !== '/geocode' && (!method || c.method === method)),
    geocodeCalls: () => geocodeCount,
    covers,
    coverFetches: () => coverFetchCount,
    violations,
  };
}

export const emptyTrip = (over: Record<string, unknown> = {}) =>
  tripDetail({ id: 1, name: 'Japan 2026', start_date: '2026-02-22', end_date: '2026-03-02', ...over });

/** BE-08 point 6: the backend's answer to a reorder whose ids are not a permutation of the day's places, or null. */
export function reorderRefusal(ids: readonly number[], dayIds: readonly number[]): { status: 400 | 409 | 422; body: Record<string, unknown> } | null {
  const unique = new Set(ids);
  const complete = unique.size === ids.length && ids.length === dayIds.length && dayIds.every((id) => unique.has(id));
  if (complete) return null;
  const raw = 'ordered_ids must list every activity of the day exactly once';
  if (!apiStatusV2) return { status: 400, body: { success: false, error: raw, code: 'invalid_order' } };
  if (unique.size !== ids.length) {
    const twice = ids.find((id, i) => ids.indexOf(id) !== i)!;
    return {
      status: 422,
      body: { success: false, error: 'ordered_ids lists a place more than once', code: 'invalid_order', issues: [{ path: 'ordered_ids', code: 'duplicate_id', message: 'lists a place more than once', params: { id: twice } }] },
    };
  }
  return { status: 409, body: { success: false, error: 'The places of this day changed since this order was made. Reload and try again.', code: 'ordering_mismatch' } };
}
