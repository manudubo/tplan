/**
 * Adversarial: GET /api/suggestions (Wikidata) through the
 * real app and real JWT verification; only the network edges are faked. It proxies a third
 * party for any account, so it must answer to the same gates as the Nominatim proxy.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import { __resetSuggestionsForTests } from '../../src/routes/suggestions';
import { POLICIES, __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../../src/middleware/rate-limit';
import { createSigner, createTestDatabase, installFakeNetwork, makeEnv, makeUser, type Signer } from './harness';
import type { Env } from '../../src/types';

let signer: Signer;
let token: string;
let upstream: { url: URL; headers: Headers }[];
let reply: (u: URL) => Response;

// SV-06: the route provisions the user (token epoch, deletion state), so it needs a real database.
let dbUrl = '';
const env = (): Env => makeEnv(dbUrl, { ENVIRONMENT: 'production' });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const SPARQL = {
  results: {
    bindings: [
      { placeLabel: { value: 'Kinkaku-ji' }, description: { value: 'Zen temple' }, lat: { value: '35.0394' }, lng: { value: '135.7292' }, image: { value: 'http://commons.wikimedia.org/wiki/Special:FilePath/Kinkaku.jpg' }, article: { value: 'https://en.wikipedia.org/wiki/Kinkaku-ji' } },
      { placeLabel: { value: 'Kinkaku-ji' }, lat: { value: '35.0' }, lng: { value: '135.0' } },
      { placeLabel: { value: 'Tracker' }, lat: { value: '35.1' }, lng: { value: '135.1' }, image: { value: 'https://evil.example/pixel.gif' } },
      { placeLabel: { value: 'No coordinates' }, lat: { value: 'x' }, lng: { value: '1' } },
    ],
  },
};

async function call(path: string, t: string | null = token) {
  const headers: Record<string, string> = {};
  if (t) headers['Authorization'] = `Bearer ${t}`;
  const res = await app.request(path, { headers }, env());
  return { status: res.status, body: (await res.json()) as any, headers: res.headers };
}

beforeAll(async () => {
  dbUrl = await createTestDatabase('place_lookups');
  signer = await createSigner();
});

beforeEach(async () => {
  installFakeNetwork([signer]);
  const harnessFetch = globalThis.fetch;
  upstream = [];
  reply = (u) => (u.hostname === 'query.wikidata.org' ? json(SPARQL) : json({ title: 'Kyoto', extract: 'City in Japan. More text.', thumbnail: { source: 'https://upload.wikimedia.org/k.jpg' }, content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Kyoto' } } }));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (u.hostname === 'query.wikidata.org' || u.hostname.endsWith('wikipedia.org')) {
      upstream.push({ url: u, headers: new Headers(init?.headers) });
      return reply(u);
    }
    return harnessFetch(input, init);
  });
  __resetSuggestionsForTests();
  token = (await makeUser(signer)).token;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __setRateLimitingEnabledForTests(false);
});

describe('GET /api/suggestions', () => {
  // The verified-e-mail gate needs the users table: email-verification.test.ts walks every
  // authenticated route (these two included) against a real database.
  it('needs a token; no upstream call without one', async () => {
    expect((await call('/api/suggestions?lat=35&lng=135', null)).status).toBe(401);
    expect(upstream).toHaveLength(0);
  });

  it.each(['', '?lat=35', '?lat=x&lng=1', '?lat=91&lng=0', '?lat=0&lng=181', '?lat=Infinity&lng=0', '?lat=1e999&lng=0'])('rejects coordinates %s', async (q) => {
    expect((await call(`/api/suggestions${q}`)).status).toBe(400);
    expect(upstream).toHaveLength(0);
  });

  it('dedupes by name, drops rows without coordinates, and only passes https Wikimedia images through', async () => {
    const r = await call('/api/suggestions?lat=35.01&lng=135.76');
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      { name: 'Kinkaku-ji', description: 'Zen temple', lat: 35.0394, lng: 135.7292, imageUrl: 'https://commons.wikimedia.org/wiki/Special:FilePath/Kinkaku.jpg?width=320', wikiUrl: 'https://en.wikipedia.org/wiki/Kinkaku-ji' },
      { name: 'Tracker', description: '', lat: 35.1, lng: 135.1, imageUrl: null, wikiUrl: null },
    ]);
    expect(upstream[0]!.headers.get('User-Agent')).toContain('tplan');
    expect(upstream[0]!.headers.get('Authorization')).toBeNull();
  });

  it('answers repeats from the cache, whatever free text the client sends as `city`', async () => {
    for (let i = 0; i < 20; i++) expect((await call(`/api/suggestions?lat=35.01&lng=135.76&city=${'x'.repeat(i + 1)}`)).status).toBe(200);
    expect(upstream).toHaveLength(1);
  });

  it('does not remember a failed upstream: the next request asks again', async () => {
    reply = () => new Response('down', { status: 503 });
    const failed = await call('/api/suggestions?lat=36&lng=136');
    expect(failed.status).toBe(200);
    expect(failed.body).toEqual([]);
    expect(failed.headers.get('Cache-Control')).toBe('no-store');
    reply = () => json(SPARQL);
    expect((await call('/api/suggestions?lat=36&lng=136')).body).toHaveLength(2);
    expect(upstream).toHaveLength(2);
  });

  it('is rate limited per account', async () => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    let last = 200;
    for (let i = 0; i <= POLICIES.placeLookupPerUser.limit; i++) last = (await call(`/api/suggestions?lat=${i % 80}&lng=0`)).status;
    expect(last).toBe(429);
  });
});
