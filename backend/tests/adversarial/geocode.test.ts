/**
 * Adversarial: GET /api/geocode (Nominatim proxy, SEC-18) through the real app
 * and real JWT verification; only the network edges are faked.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import { __resetGeocoderForTests, userAgent } from '../../src/routes/geocode';
import { POLICIES, __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../../src/middleware/rate-limit';
import { createSigner, createTestDatabase, installFakeNetwork, makeEnv, makeUser, type Signer } from './harness';
import type { Env } from '../../src/types';

let signer: Signer;
let token: string;
let upstream: { url: URL; headers: Headers }[];
let reply: () => Response | Promise<Response>;
let waits: number[];
let now: number;

// SV-06: the route provisions the user (token epoch, deletion state), so it needs a real database.
let dbUrl = '';
const env = (extra: Record<string, string> = {}): Env =>
  makeEnv(dbUrl, { ENVIRONMENT: 'production', NOMINATIM_CONTACT: 'owner@example.org', ...extra });

const OK_BODY = [
  { lat: '35.0116', lon: '135.7681', display_name: 'Kyoto, Japan', osm_id: 1, extratags: { secret: 1 } },
  { lat: '999', lon: '1', display_name: 'bad coords' },
  { lat: 35, lon: '1', display_name: 'number lat' },
  { lat: '34.98', lon: '135.75', display_name: 'Kyoto Station' },
];

async function geocode(q: string | null, opts: { token?: string | null; env?: Env; headers?: Record<string, string>; params?: Record<string, string> } = {}) {
  const qs = new URLSearchParams(opts.params ?? {});
  if (q !== null) qs.set('q', q);
  const url = qs.size ? `/api/geocode?${qs.toString()}` : '/api/geocode';
  const headers: Record<string, string> = { ...opts.headers };
  const t = opts.token === undefined ? token : opts.token;
  if (t) headers['Authorization'] = `Bearer ${t}`;
  const res = await app.request(url, { headers }, opts.env ?? env());
  return { status: res.status, body: (await res.json()) as Record<string, any>, headers: res.headers };
}

beforeAll(async () => {
  dbUrl = await createTestDatabase('geocode');
  signer = await createSigner();
});

beforeEach(async () => {
  installFakeNetwork([signer]);
  const harnessFetch = globalThis.fetch;
  upstream = [];
  reply = () => new Response(JSON.stringify(OK_BODY), { headers: { 'Content-Type': 'application/json' } });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (u.hostname === 'nominatim.openstreetmap.org' || u.hostname === 'geo.internal') {
      upstream.push({ url: u, headers: new Headers(init?.headers) });
      return reply();
    }
    return harnessFetch(input, init);
  });
  waits = [];
  now = 1_000_000;
  __resetGeocoderForTests({
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  });
  token = (await makeUser(signer)).token;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __setRateLimitingEnabledForTests(false);
});

describe('GET /api/geocode', () => {
  it('requires a valid access token; no upstream call without one', async () => {
    expect((await geocode('Kyoto', { token: null })).status).toBe(401);
    expect((await geocode('Kyoto', { token: 'x.y.z' })).status).toBe(401);
    expect(upstream).toHaveLength(0);
  });

  it('proxies with an identifying User-Agent, strips the result to lat/lon/display_name, drops bad rows', async () => {
    const r = await geocode('Kyoto');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([
      { lat: '35.0116', lon: '135.7681', display_name: 'Kyoto, Japan' },
      { lat: '34.98', lon: '135.75', display_name: 'Kyoto Station' },
    ]);
    expect(upstream).toHaveLength(1);
    const { url, headers } = upstream[0]!;
    expect(headers.get('User-Agent')).toBe(userAgent('owner@example.org'));
    expect(headers.get('Accept-Language')).toBe('es,en');
    expect(headers.get('Authorization')).toBeNull(); // the user's token never leaves
    expect(url.searchParams.get('q')).toBe('Kyoto');
    expect(url.searchParams.get('format')).toBe('jsonv2');
    expect(url.searchParams.get('limit')).toBe('5');
  });

  it('lists one real place once: same short name within 150 m is a duplicate, the same name far away is not (V4-05)', async () => {
    reply = () =>
      new Response(
        JSON.stringify([
          { lat: '35.0394', lon: '135.7292', display_name: 'Kinkaku-ji, Kita Ward, Kyoto, Japan' },
          { lat: '35.0395', lon: '135.7293', display_name: 'Kinkakuji, Kyoto, Japan' },
          { lat: '39.8', lon: '-89.6', display_name: 'Springfield, Illinois, United States' },
          { lat: '42.1', lon: '-72.5', display_name: 'Springfield, Massachusetts, United States' },
        ]),
        { headers: { 'Content-Type': 'application/json' } },
      );
    const r = await geocode('Kinkaku');
    expect(r.body.data.map((x: { display_name: string }) => x.display_name)).toEqual([
      'Kinkaku-ji, Kita Ward, Kyoto, Japan',
      'Springfield, Illinois, United States',
      'Springfield, Massachusetts, United States',
    ]);
  });

  it('lists a city once when two rows carry the identical label a few km apart (production finding: "Lisbon, Portugal" twice)', async () => {
    reply = () =>
      new Response(
        JSON.stringify([
          { lat: '38.7077', lon: '-9.1365', display_name: 'Lisbon, Portugal' },
          { lat: '38.7453', lon: '-9.1549', display_name: 'Lisbon, Portugal' },
          { lat: '41.8', lon: '-91.4', display_name: 'Lisbon, Linn County, Iowa, United States' },
        ]),
        { headers: { 'Content-Type': 'application/json' } },
      );
    const r = await geocode('Lisbon');
    expect(r.body.data.map((x: { display_name: string }) => x.display_name)).toEqual(['Lisbon, Portugal', 'Lisbon, Linn County, Iowa, United States']);
  });

  it('keeps the OSM category/type of a row (so the box can say "Station" or "Temple") only when both are plain tags', async () => {
    reply = () =>
      new Response(
        JSON.stringify([
          { lat: '34.9671', lon: '135.7727', display_name: 'Fushimi Inari Taisha, Kyoto, Japan', category: 'amenity', type: 'place_of_worship' },
          { lat: '34.9677', lon: '135.7705', display_name: 'Fushimi-Inari, Kyoto, Japan', category: 'railway', type: 'station' },
          { lat: '34.95', lon: '135.75', display_name: 'Odd row, Kyoto, Japan', category: '<script>', type: 'station' },
          { lat: '34.94', lon: '135.74', display_name: 'Long row, Kyoto, Japan', category: 'tourism', type: 'x'.repeat(41) },
        ]),
        { headers: { 'Content-Type': 'application/json' } },
      );
    const r = await geocode('Fushimi Inari');
    expect(r.body.data).toEqual([
      { lat: '34.9671', lon: '135.7727', display_name: 'Fushimi Inari Taisha, Kyoto, Japan', category: 'amenity', type: 'place_of_worship' },
      { lat: '34.9677', lon: '135.7705', display_name: 'Fushimi-Inari, Kyoto, Japan', category: 'railway', type: 'station' },
      { lat: '34.95', lon: '135.75', display_name: 'Odd row, Kyoto, Japan' },
      { lat: '34.94', lon: '135.74', display_name: 'Long row, Kyoto, Japan' },
    ]);
  });

  it('passes the UI language through (English only for an English reader)', async () => {
    await geocode('Kyoto', { headers: { 'Accept-Language': 'en' } });
    expect(upstream[0]!.headers.get('Accept-Language')).toBe('en');
  });

  describe('scope: countrycodes and viewbox', () => {
    it('forwards countrycodes (lower-cased, sorted, deduplicated) so the results stay in the trip countries', async () => {
      const r = await geocode('Retiro', { params: { countrycodes: 'ES, pt,es' } });
      expect(r.status).toBe(200);
      expect(upstream[0]!.url.searchParams.get('countrycodes')).toBe('es,pt');
    });

    it('forwards a viewbox and bounded=1 only together; a viewbox alone ranks (no bounded)', async () => {
      await geocode('Toledo', { params: { viewbox: '-8.5,36.7,2.3,44.1', bounded: '1' } });
      const bounded = upstream[0]!.url.searchParams;
      expect(bounded.get('viewbox')).toBe('-8.5,36.7,2.3,44.1');
      expect(bounded.get('bounded')).toBe('1');
      await geocode('Segovia', { params: { viewbox: '-8.5,36.7,2.3,44.1' } });
      expect(upstream[1]!.url.searchParams.get('bounded')).toBeNull();
      await geocode('Avila', { params: { bounded: '1' } });
      expect(upstream[2]!.url.searchParams.get('bounded')).toBeNull();
      expect(upstream[2]!.url.searchParams.get('viewbox')).toBeNull();
    });

    it('no scope sends no countrycodes / viewbox / bounded', async () => {
      await geocode('Kyoto');
      for (const k of ['countrycodes', 'viewbox', 'bounded']) expect(upstream[0]!.url.searchParams.has(k)).toBe(false);
    });

    it('the scope is part of the cache key: scoped, unscoped and differently scoped searches do not share answers', async () => {
      await geocode('Retiro');
      await geocode('Retiro', { params: { countrycodes: 'es' } });
      await geocode('Retiro', { params: { countrycodes: 'ES' } }); // same scope, cached
      await geocode('Retiro', { params: { countrycodes: 'pt' } });
      await geocode('Retiro', { params: { countrycodes: 'es', viewbox: '-4,40,-3,41' } });
      await geocode('Retiro', { params: { countrycodes: 'es', viewbox: '-4,40,-3,41', bounded: '1' } });
      expect(upstream).toHaveLength(5);
    });

    it.each([
      ['a name', { countrycodes: 'Spain' }],
      ['three letters', { countrycodes: 'esp' }],
      ['a digit', { countrycodes: 'e1' }],
      ['an empty member', { countrycodes: 'es,,pt' }],
      ['31 codes', { countrycodes: Array.from({ length: 31 }, (_, i) => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))).join(',') }],
      ['an injection', { countrycodes: 'es&format=xml' }],
    ])('countrycodes %s → 400 invalid_countrycodes and no upstream call', async (_l, params) => {
      const r = await geocode('Retiro', { params });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_countrycodes');
      expect(upstream).toHaveLength(0);
    });

    it.each([
      ['three numbers', '1,2,3'],
      ['five numbers', '1,2,3,4,5'],
      ['words', 'a,b,c,d'],
      ['out of range longitude', '-181,0,10,10'],
      ['out of range latitude', '0,-91,10,10'],
      ['west of east inverted (antimeridian box)', '170,10,-170,20'],
      ['south above north', '0,20,10,10'],
      ['exponent notation', '1e1,0,20,10'],
      ['NaN', 'NaN,0,1,1'],
    ])('viewbox %s → 400 invalid_viewbox and no upstream call', async (_l, viewbox) => {
      const r = await geocode('Retiro', { params: { viewbox, bounded: '1' } });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_viewbox');
      expect(upstream).toHaveLength(0);
    });
  });

  it('NOMINATIM_USER_AGENT names the deployment in the User-Agent; an unsafe value falls back to the default', async () => {
    await geocode('Osaka', { env: env({ NOMINATIM_USER_AGENT: 'TravelMap-selfhost/1.0' }) });
    expect(upstream.at(-1)!.headers.get('User-Agent')).toBe('TravelMap-selfhost/1.0 (+owner@example.org)');
    for (const bad of ['evil\r\nX-Injected: 1', 'a (b)', 'x'.repeat(101), ' ']) {
      expect(userAgent('owner@example.org', bad)).toBe(userAgent('owner@example.org'));
    }
    expect(userAgent('owner@example.org')).toBe('TPlan/1.0 (+owner@example.org)');
  });

  it('caches normalised queries: case/whitespace/NFKC variants hit the upstream once', async () => {
    for (const q of ['Kyoto Station', '  kyoto   station ', 'KYOTO STATION', 'Ｋｙｏｔｏ Station']) {
      expect((await geocode(q)).status).toBe(200);
    }
    expect(upstream).toHaveLength(1);
  });

  it('process-wide 1 request/second to the upstream, even for concurrent distinct queries', async () => {
    const results = await Promise.all(['a1', 'b2', 'c3', 'd4'].map((q) => geocode(`place ${q}`)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(upstream).toHaveLength(4);
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3000);
  });

  it('a backlog beyond 5 s answers 429 geocoder_busy instead of queueing forever', async () => {
    // Deterministic: the injected clock never moves and every wait is parked until we
    // release it, so nothing depends on elapsed time or on how fast the six requests
    // get through auth under suite load. The seventh is sent only after the six hold
    // their slots (slot 0 goes straight upstream, slots 1-5 = 1..5 s wait), so it
    // must be the one that sees a 6 s backlog.
    const parked: Array<{ ms: number; release: () => void }> = [];
    __resetGeocoderForTests({
      now: () => now,
      sleep: (ms) => new Promise<void>((release) => parked.push({ ms, release })),
    });
    const pending = Array.from({ length: 6 }, (_, i) => geocode(`busy ${i}`));
    await vi.waitFor(() => {
      expect(parked).toHaveLength(5);
      expect(upstream).toHaveLength(1);
    });
    expect(parked.map((p) => p.ms)).toEqual([1000, 2000, 3000, 4000, 5000]);

    const seventh = await geocode('busy 7');
    expect(seventh.status).toBe(429);
    expect(seventh.body.error).toBe('geocoder_busy');
    expect(seventh.headers.get('Retry-After')).toBe('5');
    expect(upstream).toHaveLength(1); // the refused request never reached Nominatim

    // The queued six were not dropped: once their waits end they are served.
    parked.forEach((p) => p.release());
    expect((await Promise.all(pending)).map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(upstream).toHaveLength(6);
  });

  it.each([
    ['missing', null],
    ['empty', ''],
    ['one char', 'a'],
    ['too long', 'x'.repeat(201)],
    ['control char', 'Kyoto\u0000'],
    ['newline', 'Kyoto\r\nX-Injected: 1'],
  ])('%s query → 400 and no upstream call', async (_l, q) => {
    const r = await geocode(q);
    expect(r.status).toBe(400);
    expect(upstream).toHaveLength(0);
  });

  it('parameter smuggling stays inside q', async () => {
    await geocode('Kyoto&format=xml&limit=1000&email=x');
    const u = upstream[0]!.url;
    expect(u.searchParams.getAll('format')).toEqual(['jsonv2']);
    expect(u.searchParams.getAll('limit')).toEqual(['5']);
    expect(u.searchParams.get('q')).toBe('Kyoto&format=xml&limit=1000&email=x');
  });

  it('hostile Accept-Language falls back to the default', async () => {
    await geocode('Osaka', { headers: { 'Accept-Language': 'en\r\nX: y' } }).catch(() => undefined);
    await geocode('Nara', { headers: { 'Accept-Language': 'x'.repeat(500) } });
    expect(upstream.at(-1)!.headers.get('Accept-Language')).toBe('es,en');
    await geocode('Kobe', { headers: { 'Accept-Language': 'ja-JP, en;q=0.5' } });
    expect(upstream.at(-1)!.headers.get('Accept-Language')).toBe('ja-JP, en;q=0.5');
  });

  it.each([
    ['500', () => new Response('oops', { status: 500 })],
    ['not JSON', () => new Response('<html>', { status: 200 })],
    ['not an array', () => new Response('{"a":1}', { status: 200 })],
    ['huge body', () => new Response(`[${'{"lat":"1","lon":"1","display_name":"x"},'.repeat(10_000)}{}]`, { status: 200 })],
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
  ])('upstream %s → 502 geocoder_unavailable, not cached', async (_l, make) => {
    reply = make as () => Response;
    const failed = await geocode('Hakone');
    expect(failed.status).toBe(502);
    // UX-01: our envelope with a machine-readable code, so the browser can tell "Nominatim failed" from "the app is down".
    expect(failed.body).toMatchObject({ success: false, error: 'geocoder_unavailable', code: 'upstream_unavailable' });
    reply = () => new Response(JSON.stringify(OK_BODY), { status: 200 });
    expect((await geocode('Hakone')).status).toBe(200);
    expect(upstream).toHaveLength(2);
  });

  it('production without NOMINATIM_CONTACT, or with an http upstream → 503, nothing sent', async () => {
    expect((await geocode('Kyoto', { env: env({ NOMINATIM_CONTACT: '' }) })).status).toBe(503);
    expect((await geocode('Kyoto', { env: env({ NOMINATIM_URL: 'http://geo.internal/search' }) })).status).toBe(503);
    expect(upstream).toHaveLength(0);
  });

  it('a self-hosted https Nominatim can be configured', async () => {
    const r = await geocode('Kyoto', { env: env({ NOMINATIM_URL: 'https://geo.internal/search' }) });
    expect(r.status).toBe(200);
    expect(upstream[0]!.url.origin).toBe('https://geo.internal');
  });

  it('per-user rate limit (limits enabled)', async () => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    const statuses: number[] = [];
    for (let i = 0; i < POLICIES.geocodePerUser.limit + 3; i++) statuses.push((await geocode(`town ${i}`)).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(POLICIES.geocodePerUser.limit);
    expect(statuses.slice(-3)).toEqual([429, 429, 429]);
  });
});

describe('GET /api/geocode/reverse (MAP-CANVAS: "add here" on the editor map)', () => {
  const REVERSE_BODY = { name: 'Yasaka Shrine', display_name: 'Yasaka Shrine, Gion, Higashiyama Ward, Kyoto, Japan', lat: '35.0037', lon: '135.7785', osm_id: 9, address: { secret: 1 } };
  async function reverse(params: Record<string, string> | null, opts: { token?: string | null; env?: Env; headers?: Record<string, string> } = {}) {
    const qs = new URLSearchParams(params ?? {});
    const url = qs.size ? `/api/geocode/reverse?${qs.toString()}` : '/api/geocode/reverse';
    const headers: Record<string, string> = { ...opts.headers };
    const t = opts.token === undefined ? token : opts.token;
    if (t) headers['Authorization'] = `Bearer ${t}`;
    const res = await app.request(url, { headers }, opts.env ?? env());
    return { status: res.status, body: (await res.json()) as Record<string, any>, headers: res.headers };
  }
  beforeEach(() => {
    reply = () => new Response(JSON.stringify(REVERSE_BODY), { headers: { 'Content-Type': 'application/json' } });
  });

  it('requires a valid access token; no upstream call without one', async () => {
    expect((await reverse({ lat: '35.0037', lon: '135.7785' }, { token: null })).status).toBe(401);
    expect(upstream).toHaveLength(0);
  });

  it('asks Nominatim reverse with the identifying User-Agent and answers only name and display_name', async () => {
    const r = await reverse({ lat: '35.00371234', lon: '135.77851234' });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ name: 'Yasaka Shrine', display_name: 'Yasaka Shrine, Gion, Higashiyama Ward, Kyoto, Japan' });
    expect(upstream).toHaveLength(1);
    const { url, headers } = upstream[0]!;
    expect(url.pathname).toBe('/reverse');
    expect(headers.get('User-Agent')).toBe(userAgent('owner@example.org'));
    expect(headers.get('Authorization')).toBeNull();
    // Rounded to 4 decimals before it leaves: the upstream never sees more precision than a name needs.
    expect(url.searchParams.get('lat')).toBe('35.0037');
    expect(url.searchParams.get('lon')).toBe('135.7785');
    expect(url.searchParams.get('format')).toBe('jsonv2');
    expect(url.searchParams.get('zoom')).toBe('18');
  });

  it('caches by the rounded point: two presses a few metres apart cost one upstream call', async () => {
    expect((await reverse({ lat: '35.00371', lon: '135.77851' })).status).toBe(200);
    expect((await reverse({ lat: '35.00369', lon: '135.77849' })).status).toBe(200);
    expect(upstream).toHaveLength(1);
  });

  it('shares the process-wide 1 request/second gate with the search', async () => {
    await Promise.all([reverse({ lat: '35.1', lon: '135.1' }), geocode('Kyoto'), reverse({ lat: '35.2', lon: '135.2' })]);
    expect(upstream).toHaveLength(3);
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(2000);
  });

  it('a point with no address answers data null (cached); a missing name falls back to the first part of the label', async () => {
    reply = () => new Response(JSON.stringify({ error: 'Unable to geocode' }), { status: 200 });
    const sea = await reverse({ lat: '30', lon: '140' });
    expect(sea.status).toBe(200);
    expect(sea.body.data).toBeNull();
    await reverse({ lat: '30', lon: '140' });
    expect(upstream).toHaveLength(1);
    reply = () => new Response(JSON.stringify({ name: '', display_name: '12, Shijo Street, Kyoto' }), { status: 200 });
    expect((await reverse({ lat: '35.0', lon: '135.0' })).body.data).toEqual({ name: '12', display_name: '12, Shijo Street, Kyoto' });
  });

  it.each([
    ['missing', null],
    ['missing lon', { lat: '35' }],
    ['latitude out of range', { lat: '91', lon: '0' }],
    ['longitude out of range', { lat: '0', lon: '181' }],
    ['exponent', { lat: '3e1', lon: '0' }],
    ['words', { lat: 'north', lon: '0' }],
    ['an injection', { lat: '35&format=xml', lon: '0' }],
  ])('%s → 400 invalid_coordinates and no upstream call', async (_l, params) => {
    const r = await reverse(params as Record<string, string> | null);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_coordinates');
    expect(upstream).toHaveLength(0);
  });

  it('upstream failure → 502 upstream_unavailable, not cached', async () => {
    reply = () => new Response('oops', { status: 500 });
    const failed = await reverse({ lat: '35.5', lon: '135.5' });
    expect(failed.status).toBe(502);
    expect(failed.body).toMatchObject({ success: false, code: 'upstream_unavailable' });
    reply = () => new Response(JSON.stringify(REVERSE_BODY), { status: 200 });
    expect((await reverse({ lat: '35.5', lon: '135.5' })).status).toBe(200);
    expect(upstream).toHaveLength(2);
  });

  it('a self-hosted Nominatim: the reverse endpoint is the sibling of the configured search', async () => {
    await reverse({ lat: '35.1', lon: '135.1' }, { env: env({ NOMINATIM_URL: 'https://geo.internal/nominatim/search' }) });
    expect(upstream[0]!.url.href.startsWith('https://geo.internal/nominatim/reverse?')).toBe(true);
    expect((await reverse({ lat: '35.1', lon: '135.1' }, { env: env({ NOMINATIM_CONTACT: '' }) })).status).toBe(503);
  });

  it('counts against the same per-user limit as the search (limits enabled)', async () => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    const statuses: number[] = [];
    for (let i = 0; i < POLICIES.geocodePerUser.limit + 2; i++) {
      statuses.push(i % 2 === 0 ? (await reverse({ lat: `35.${i + 10}`, lon: '135.1' })).status : (await geocode(`town ${i}`)).status);
    }
    // The search answers 502 here (the fake upstream sends a reverse body): what counts is that both share one bucket.
    expect(statuses.filter((s) => s !== 429)).toHaveLength(POLICIES.geocodePerUser.limit);
    expect(statuses.slice(-2)).toEqual([429, 429]);
  });
});
