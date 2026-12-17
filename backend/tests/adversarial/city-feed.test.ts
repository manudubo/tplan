/**
 * Adversarial: GET /api/city-feed (Google News RSS, server-side) through the real app and real
 * JWT verification; only the network edges are faked. The route fetches a third party for any
 * account, so it answers to the same gates as the Nominatim proxy, validates every parameter,
 * only ever talks to news.google.com and treats the feed as hostile.
 *
 * The verified-e-mail gate needs the users table: email-verification.test.ts walks every
 * authenticated route (this one included) against a real database.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import { DEMO_FEED_CITIES, __cityFeedCacheSizeForTests, __resetCityFeedForTests, parseFeed, plainText, safeLink } from '../../src/routes/city-feed';
import { POLICIES, __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../../src/middleware/rate-limit';
import { createSigner, createTestDatabase, installFakeNetwork, makeEnv, makeUser, type Signer } from './harness';
import type { Env } from '../../src/types';

let signer: Signer;
let token: string;
let upstream: { url: URL; headers: Headers; init?: RequestInit }[];
let reply: (u: URL) => Response | Promise<Response>;
let now = 1_000_000;

// SV-06: the route provisions the user (token epoch, deletion state), so it needs a real database.
let dbUrl = '';
const env = (extra: Record<string, string> = {}): Env => makeEnv(dbUrl, { ENVIRONMENT: 'production', ...extra });
const rss = (items: string, head = '') =>
  `<?xml version="1.0" encoding="UTF-8"?>${head}<rss version="2.0"><channel><title>x</title>${items}</channel></rss>`;
const item = (o: { title?: string; link?: string; date?: string; source?: string; srcUrl?: string } = {}) =>
  `<item><title>${o.title ?? 'Headline'}</title><link>${o.link ?? 'https://news.google.com/rss/articles/AAA?oc=5'}</link>` +
  `<pubDate>${o.date ?? 'Wed, 21 Oct 2026 06:51:55 GMT'}</pubDate>` +
  `<description>&lt;a href="x"&gt;ignored&lt;/a&gt;</description>` +
  `<source url="${o.srcUrl ?? 'https://www.example.com'}">${o.source ?? 'Example Times'}</source></item>`;
const xmlResponse = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'application/rss+xml' } });

async function call(path: string, t: string | null = token, e: Env = env()) {
  const headers: Record<string, string> = {};
  if (t) headers['Authorization'] = `Bearer ${t}`;
  const res = await app.request(path, { headers }, e);
  return { status: res.status, body: (await res.json()) as any, headers: res.headers };
}
const feed = (q: string) => call(`/api/city-feed?${q}`);

beforeAll(async () => {
  dbUrl = await createTestDatabase('city_feed');
  signer = await createSigner();
});

beforeEach(async () => {
  installFakeNetwork([signer]);
  const harnessFetch = globalThis.fetch;
  upstream = [];
  now = 1_000_000;
  reply = () => xmlResponse(rss(item({ title: 'Kyoto turns on the lights - Example Times' })));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (!u.hostname.endsWith('.test') && u.hostname !== '127.0.0.1') {
      upstream.push({ url: u, headers: new Headers(init?.headers), init });
      return reply(u);
    }
    return harnessFetch(input, init);
  });
  __resetCityFeedForTests({ now: () => now });
  token = (await makeUser(signer)).token;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __setRateLimitingEnabledForTests(false);
});

describe('gates', () => {
  it('needs a token; no upstream call without one', async () => {
    expect((await call('/api/city-feed?kind=news&city=Kyoto', null)).status).toBe(401);
    expect((await call('/api/city-feed?kind=news&city=Kyoto', 'not-a-jwt')).status).toBe(401);
    expect(upstream).toHaveLength(0);
  });

  it('is rate limited per account (429, then no more upstream calls)', async () => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    let last = 200;
    for (let i = 0; i <= POLICIES.cityFeedPerUser.limit; i++) last = (await feed(`kind=news&city=Town${'x'.repeat(i + 1)}`)).status;
    expect(last).toBe(429);
    expect(upstream).toHaveLength(POLICIES.cityFeedPerUser.limit);
  });

  it('is rate limited per IP before the token is even checked', async () => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    let last = 0;
    for (let i = 0; i <= POLICIES.cityFeedPerIp.limit; i++) last = (await call('/api/city-feed?kind=news&city=Kyoto', null)).status;
    expect(last).toBe(429);
    expect(upstream).toHaveLength(0);
  });
});

describe('parameter validation (nothing reaches the upstream)', () => {
  it.each([
    ['', 'invalid_kind'],
    ['city=Kyoto', 'invalid_kind'],
    ['kind=weather&city=Kyoto', 'invalid_kind'],
    ['kind=NEWS&city=Kyoto', 'invalid_kind'],
  ])('kind: %s', async (q, error) => {
    const r = await feed(q);
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ success: false, error });
    expect(upstream).toHaveLength(0);
  });

  it.each([
    ['missing', ''],
    ['blank', '%20%20'],
    ['too long', 'a'.repeat(81)],
    ['huge', 'a'.repeat(5000)],
    ['angle brackets', '<script>alert(1)</script>'],
    ['double quote (search phrase syntax)', 'Kyoto" OR "x'],
    ['colon (search operators)', 'site:evil.example'],
    ['slash', 'Kyoto/../x'],
    ['query smuggling', 'Kyoto&q=other'],
    ['hash', 'Kyoto#frag'],
    ['parentheses', '(Kyoto)'],
    ['control character', 'Kyo\u0001to'],
    ['newline', 'Kyoto\nHost: evil'],
    ['null byte', 'Kyoto%00'],
    ['bidi override', 'Kyoto‮abc'],
    ['leading punctuation', '-Kyoto'],
  ])('city: %s', async (_name, city) => {
    const raw = _name === 'null byte' ? city : encodeURIComponent(city);
    const r = await feed(`kind=news&city=${raw}`);
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ success: false, error: 'invalid_city' });
    expect(upstream).toHaveLength(0);
  });

  it.each(['A', 'x'.repeat(61), '<b>', 'Japan:evil', 'Jap"an'])('country: %s', async (country) => {
    const r = await feed(`kind=news&city=Kyoto&country=${encodeURIComponent(country)}`);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_country');
    expect(upstream).toHaveLength(0);
  });

  it.each(['xx', 'EN', 'en-US', 'zh', '../etc', 'es,en', '__proto__', 'constructor', 'toString'])('lang: %s', async (lang) => {
    const r = await feed(`kind=news&city=Kyoto&lang=${encodeURIComponent(lang)}`);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_lang');
    expect(upstream).toHaveLength(0);
  });

  it('accepts names with accents, apostrophes, hyphens, dots and CJK', async () => {
    for (const city of ['Ciudad Autónoma de Buenos Aires', "L'Aquila", 'Aix-en-Provence', 'St. Gallen', '京都市', 'São Paulo']) {
      expect((await feed(`kind=news&city=${encodeURIComponent(city)}&country=${encodeURIComponent('Argentina')}`)).status, city).toBe(200);
    }
  });
});

describe('the upstream request', () => {
  it('goes to news.google.com only, built with searchParams, with a User-Agent and no redirects', async () => {
    const r = await feed(`kind=news&city=${encodeURIComponent('Zürich')}&country=Switzerland&lang=de`);
    expect(r.status).toBe(200);
    expect(upstream).toHaveLength(1);
    const u = upstream[0]!.url;
    expect(u.origin).toBe('https://news.google.com');
    expect(u.pathname).toBe('/rss/search');
    expect(u.searchParams.get('q')).toBe('Zürich Switzerland');
    expect([...u.searchParams.keys()].sort()).toEqual(['ceid', 'gl', 'hl', 'q']);
    expect(u.searchParams.get('hl')).toBe('de');
    expect(u.searchParams.get('gl')).toBe('DE');
    expect(u.searchParams.get('ceid')).toBe('DE:de');
    expect(upstream[0]!.headers.get('User-Agent')).toContain('TPlan');
    expect(upstream[0]!.headers.get('Authorization')).toBeNull();
    expect(upstream[0]!.headers.get('Cookie')).toBeNull();
    expect(upstream[0]!.init?.redirect).toBe('error');
    expect(upstream[0]!.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('news searches "<city> <country>"; events search "<city> events OR festival OR concert"', async () => {
    await feed('kind=news&city=Kyoto&country=Japan');
    await feed('kind=events&city=Kyoto&country=Japan');
    await feed('kind=news&city=Osaka');
    expect(upstream.map((x) => x.url.searchParams.get('q'))).toEqual(['Kyoto Japan', 'Kyoto events OR festival OR concert', 'Osaka']);
  });

  it('a city that looks like a host or a path stays inside the q parameter', async () => {
    expect((await feed(`kind=news&city=${encodeURIComponent('evil.example')}&country=${encodeURIComponent('Co. Ltd')}`)).status).toBe(200);
    expect((await feed(`kind=news&city=${encodeURIComponent('evil.example@x')}`)).status).toBe(400);
    expect(upstream).toHaveLength(1);
    expect(upstream[0]!.url.host).toBe('news.google.com');
    expect(upstream[0]!.url.pathname).toBe('/rss/search');
    expect(upstream[0]!.url.searchParams.get('q')).toBe('evil.example Co. Ltd');
  });

  it('every accepted language uses the canonical edition (Google redirects any other triple)', async () => {
    for (const lang of ['en', 'es', 'fr', 'de', 'it', 'pt', 'ja']) await feed(`kind=news&city=Kyoto&lang=${lang}`);
    expect(upstream.map((x) => `${x.url.searchParams.get('hl')}|${x.url.searchParams.get('gl')}|${x.url.searchParams.get('ceid')}`)).toEqual([
      'en-US|US|US:en', 'es-419|US|US:es-419', 'fr|FR|FR:fr', 'de|DE|DE:de', 'it|IT|IT:it', 'pt-BR|BR|BR:pt-419', 'ja|JP|JP:ja',
    ]);
  });

  it('sends the operator contact in the User-Agent when one is configured', async () => {
    await call('/api/city-feed?kind=news&city=Kyoto', token, env({ NOMINATIM_CONTACT: 'ops@example.com' }));
    expect(upstream[0]!.headers.get('User-Agent')).toContain('(+ops@example.com)');
  });
});

describe('the answer', () => {
  it('returns {title, url, source, publishedAt}, strips the " - Publisher" suffix, at most 5 items', async () => {
    reply = () =>
      xmlResponse(rss(Array.from({ length: 12 }, (_, i) => item({ title: `Story ${i} - Example Times`, link: `https://news.google.com/rss/articles/${i}?oc=5` })).join('')));
    const r = await feed('kind=news&city=Kyoto&country=Japan');
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.data.kind).toBe('news');
    expect(r.body.data.items).toHaveLength(5);
    expect(r.body.data.items[0]).toEqual({ title: 'Story 0', url: 'https://news.google.com/rss/articles/0?oc=5', source: 'Example Times', publishedAt: '2026-10-21T06:51:55.000Z' });
    expect(r.headers.get('Cache-Control')).toBe('private, max-age=900');
  });

  it('de-duplicates by link and by headline (case-insensitive)', async () => {
    reply = () =>
      xmlResponse(
        rss(
          item({ title: 'Same story', link: 'https://news.google.com/rss/articles/1' }) +
            item({ title: 'Same story', link: 'https://news.google.com/rss/articles/2' }) +
            item({ title: 'SAME STORY', link: 'https://news.google.com/rss/articles/3' }) +
            item({ title: 'Other', link: 'https://news.google.com/rss/articles/1' }) +
            item({ title: 'Third', link: 'https://news.google.com/rss/articles/4' }),
        ),
      );
    const r = await feed('kind=news&city=Kyoto');
    expect(r.body.data.items.map((i: any) => i.title)).toEqual(['Same story', 'Third']);
  });

  it('answers an empty list (success) when the search finds nothing, and remembers it', async () => {
    reply = () => xmlResponse(rss(''));
    const r = await feed('kind=events&city=Nowhereville');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, data: { kind: 'events', items: [] } });
    await feed('kind=events&city=Nowhereville');
    expect(upstream).toHaveLength(1);
  });

  it('falls back to the publisher host, then to "Google News", when <source> has no name', async () => {
    reply = () =>
      xmlResponse(
        rss(
          `<item><title>A</title><link>https://news.google.com/rss/articles/a</link><source url="https://www.pub.example/x"></source></item>` +
            `<item><title>B</title><link>https://news.google.com/rss/articles/b</link></item>` +
            `<item><title>C</title><link>https://news.google.com/rss/articles/c</link><source url="javascript:alert(1)"></source></item>`,
        ),
      );
    const r = await feed('kind=news&city=Kyoto');
    expect(r.body.data.items.map((i: any) => i.source)).toEqual(['pub.example', 'Google News', 'Google News']);
    expect(r.body.data.items.map((i: any) => i.publishedAt)).toEqual([null, null, null]);
  });

  it('keeps Google redirect links as they are (never follows them: one upstream request per answer)', async () => {
    const r = await feed('kind=news&city=Kyoto');
    expect(r.body.data.items[0].url).toMatch(/^https:\/\/news\.google\.com\/rss\/articles\//);
    expect(upstream).toHaveLength(1);
  });
});

describe('hostile feeds', () => {
  const only = async (xml: string, q = 'kind=news&city=Kyoto') => {
    reply = () => xmlResponse(xml);
    return feed(q);
  };

  it('markup in titles and sources becomes plain text; escaped markup too; CDATA is literal', async () => {
    const r = await only(
      rss(
        item({ title: '<b>Bold</b> &lt;img src=x onerror=alert(1)&gt; story', source: '&lt;script&gt;x&lt;/script&gt;Pub' }) +
          item({ title: '<![CDATA[<a href="javascript:alert(1)">CData</a> headline]]>', link: 'https://news.google.com/rss/articles/2' }),
      ),
    );
    expect(r.body.data.items.map((i: any) => i.title)).toEqual(['Bold story', 'CData headline']);
    expect(r.body.data.items[0].source).toBe('x Pub');
    for (const i of r.body.data.items) expect(JSON.stringify(i)).not.toMatch(/[<>]/);
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:x',
    'file:///etc/passwd',
    'ftp://example.com/x',
    '//evil.example/x',
    'https://user:pass@evil.example/x',
    'not a url',
    '',
    ' javascript:alert(1)',
    'java\nscript:alert(1)',
  ])('drops an item whose link is %j', async (link) => {
    const r = await only(rss(item({ link }) + item({ title: 'Good', link: 'https://news.google.com/rss/articles/ok' })));
    expect(r.body.data.items.map((i: any) => i.title)).toEqual(['Good']);
  });

  it('keeps plain http links (the browser filters to https)', async () => {
    const r = await only(rss(item({ link: 'http://news.example/x' })));
    expect(r.body.data.items[0].url).toBe('http://news.example/x');
  });

  it('refuses a DOCTYPE/ENTITY document outright (XXE, billion laughs): 502, nothing expanded, nothing cached', async () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]>` + rss(item({ title: '&x;' }));
    const laughs = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]>` + rss(item({ title: '&lol2;' }));
    const lower = rss(item(), '<!doctype x [<!entity y "z">]>');
    for (const doc of [xxe, laughs, lower]) {
      const r = await only(doc);
      expect(r.status).toBe(502);
      expect(r.body).toMatchObject({ success: false, error: 'feed_unavailable', code: 'upstream_unavailable' });
      expect(JSON.stringify(r.body)).not.toContain('root:');
    }
    expect(__cityFeedCacheSizeForTests()).toBe(0);
  });

  it('does not expand unknown or numeric-overflow entities', async () => {
    const r = await only(rss(item({ title: 'A &xxe; B &#0; C &#x110000; D &#xD800; E &amp;amp; F' })));
    expect(r.body.data.items[0].title).toBe('A &xxe; B C D E &amp; F');
  });

  it('refuses an oversized body (declared or streamed) with 502 and does not cache it', async () => {
    const big = rss(item() + '<!--' + 'x'.repeat(600 * 1024) + '-->');
    reply = () => new Response(big, { status: 200, headers: { 'content-length': String(big.length) } });
    expect((await feed('kind=news&city=Kyoto')).status).toBe(502);
    // No content-length: the reader stops at the cap.
    reply = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } }), { status: 200 });
    expect((await feed('kind=news&city=Kyoto')).status).toBe(502);
    expect(__cityFeedCacheSizeForTests()).toBe(0);
  });

  it('survives a pathological document in bounded time (10 000 unclosed items, deep nesting, long entities)', async () => {
    const started = Date.now();
    const docs = [
      rss('<item><title>x'.repeat(10_000)),
      rss('<item>'.repeat(20_000) + '</item>'.repeat(20_000)),
      rss(item({ title: '&' + 'a'.repeat(100_000) + ';' })),
      rss(item({ title: '<'.repeat(100_000) })),
      rss(item({ title: '<![CDATA[' + 'x'.repeat(200_000) })),
      rss('<item><link>' + 'h'.repeat(300_000) + '</link></item>'),
    ];
    for (const d of docs) {
      const r = await only(d);
      expect([200, 502]).toContain(r.status);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('a very long title is truncated', async () => {
    const r = await only(rss(item({ title: 'w'.repeat(5000) })));
    expect(r.body.data.items[0].title.length).toBeLessThanOrEqual(300);
  });

  it('control characters and bidi overrides are removed from text', async () => {
    const r = await only(rss(item({ title: 'Ki\u0000yo\u0007to ‮reversed‬  spaced\t\tout', source: 'Pu​b‮' })));
    expect(r.body.data.items[0].title).toBe('Ki yo to reversed spaced out');
    expect(r.body.data.items[0].source).toBe('Pu b');
    expect(r.body.data.items[0].title).not.toMatch(/[\u0000-\u001f‪-‮]/);
  });

  it('a bad pubDate becomes null, an impossible one too', async () => {
    const r = await only(rss(item({ date: 'last tuesday' }) + item({ title: 'Two', link: 'https://news.google.com/rss/articles/2', date: '99999999999999-01-01' })));
    expect(r.body.data.items.map((i: any) => i.publishedAt)).toEqual([null, null]);
  });

  it('answers 502 for a body that is not an RSS document (HTML, JSON, empty)', async () => {
    for (const body of ['<html><body>Sorry, you are blocked</body></html>', '{"error":1}', '']) {
      const r = await only(body);
      expect(r.status).toBe(502);
    }
  });
});

describe('upstream failures', () => {
  it.each([429, 500, 503, 404, 403])('upstream %s: 502 feed_unavailable, no-store, not cached, the next request asks again', async (status) => {
    reply = () => new Response('nope', { status });
    const failed = await feed('kind=news&city=Kyoto');
    expect(failed.status).toBe(502);
    // UX-01: the machine-readable code says the news source failed, not this server (the browser keeps its banner away).
    expect(failed.body).toMatchObject({ success: false, error: 'feed_unavailable', code: 'upstream_unavailable' });
    expect(failed.headers.get('Cache-Control')).toBe('no-store');
    reply = () => xmlResponse(rss(item()));
    expect((await feed('kind=news&city=Kyoto')).body.data.items).toHaveLength(1);
    expect(upstream).toHaveLength(2);
  });

  it('a network error and a redirect (fetch rejects with redirect: error) are 502 too, and never leak the cause', async () => {
    reply = () => {
      throw new TypeError('fetch failed: connect ECONNREFUSED 10.0.0.5:443');
    };
    const r = await feed('kind=news&city=Kyoto');
    expect(r.status).toBe(502);
    expect(JSON.stringify(r.body)).not.toContain('10.0.0.5');
  });

  it('a timeout is a 502 (the request carries an abort signal)', async () => {
    reply = () => {
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      throw e;
    };
    expect((await feed('kind=news&city=Kyoto')).status).toBe(502);
  });

  it('a body that stalls mid-stream and errors is a 502', async () => {
    reply = () =>
      new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('<rss>')); c.error(new Error('reset')); } }), { status: 200 });
    expect((await feed('kind=news&city=Kyoto')).status).toBe(502);
  });
});

describe('cache', () => {
  it('serves repeats from memory, whatever the case, spacing or accents encoding of the key', async () => {
    await feed('kind=news&city=Kyoto&country=Japan');
    await feed('kind=news&city=kyoto&country=JAPAN');
    await feed(`kind=news&city=${encodeURIComponent('  Kyoto  ')}&country=Japan`);
    expect(upstream).toHaveLength(1);
  });

  it('keys by kind, language, city and country', async () => {
    await feed('kind=news&city=Kyoto&country=Japan');
    await feed('kind=events&city=Kyoto&country=Japan');
    await feed('kind=news&city=Kyoto&country=Japan&lang=es');
    await feed('kind=news&city=Kyoto&country=Peru');
    await feed('kind=news&city=Lima&country=Japan');
    expect(upstream).toHaveLength(5);
  });

  it('expires after about 30 minutes', async () => {
    await feed('kind=news&city=Kyoto');
    now += 29 * 60 * 1000;
    await feed('kind=news&city=Kyoto');
    expect(upstream).toHaveLength(1);
    now += 2 * 60 * 1000;
    await feed('kind=news&city=Kyoto');
    expect(upstream).toHaveLength(2);
  });

  it('is bounded: a flood of distinct cities cannot grow it past its cap', async () => {
    for (let i = 0; i < 330; i++) await feed(`kind=news&city=${encodeURIComponent(`Town ${'a'.repeat(i % 7)}${i}`)}`);
    expect(__cityFeedCacheSizeForTests()).toBeLessThanOrEqual(300);
  });
});

describe('helpers', () => {
  it('plainText removes tags, controls and collapses whitespace', () => {
    expect(plainText('  <p>a</p>\n\n<br/>b <i  ', 50)).toBe('a b');
    expect(plainText('x'.repeat(10), 5)).toBe('xxxx…');
  });
  it('safeLink only accepts http(s) without credentials', () => {
    expect(safeLink('https://a.example/x?y=1')).toBe('https://a.example/x?y=1');
    expect(safeLink('javascript:1')).toBeNull();
    expect(safeLink('https://u@a.example')).toBeNull();
  });
  it('parseFeed rejects non-RSS and DOCTYPE documents', () => {
    expect(parseFeed('hello')).toBeNull();
    expect(parseFeed('<!DOCTYPE x><rss></rss>')).toBeNull();
    expect(parseFeed('<rss></rss>')).toEqual([]);
  });
});

// P-03: the demo city pages are read without an account. They used to read Google News through public CORS proxies
// from the browser (corsproxy.io refuses non-localhost origins, allorigins.win has no guarantee), so their News and
// Events cards failed in production whenever the one live proxy did.
describe('GET /api/public/city-feed (demo city pages, anonymous)', () => {
  const demo = (q: string) => call(`/api/public/city-feed?${q}`, null);

  it('answers without a token, from the same parser and cache as the trip route', async () => {
    const r = await demo('kind=news&city=kyoto');
    expect(r.status).toBe(200);
    expect(r.body.data.kind).toBe('news');
    expect(r.body.data.items[0]).toMatchObject({ title: 'Kyoto turns on the lights', source: 'Example Times' });
    expect(r.headers.get('cache-control')).toBe('public, max-age=900');
    expect(upstream).toHaveLength(1);
    expect(upstream[0]!.url.host).toBe('news.google.com');
    expect(upstream[0]!.url.searchParams.get('q')).toBe('Kyoto Japan');
    await demo('kind=news&city=kyoto');
    expect(upstream).toHaveLength(1);
  });

  it('the caller picks a demo page, never the search text: any other city is a 400 with no upstream call', async () => {
    for (const city of ['Kyoto', 'paris', 'kyoto Japan', 'news.google.com', '__proto__', 'constructor', '']) {
      const r = await demo(`kind=news&city=${encodeURIComponent(city)}`);
      expect(r.status, city).toBe(400);
      expect(r.body.code).toBe('invalid_city');
    }
    expect((await demo('kind=weather&city=kyoto')).body.code).toBe('invalid_kind');
    expect((await demo('kind=news&city=kyoto&lang=xx')).body.code).toBe('invalid_lang');
    expect(upstream).toHaveLength(0);
  });

  it('events search the city name; the language picks the canonical edition', async () => {
    await demo('kind=events&city=tokyo2&lang=es');
    expect(upstream[0]!.url.searchParams.get('q')).toBe('Tokyo events OR festival OR concert');
    expect(upstream[0]!.url.searchParams.get('hl')).toBe('es-419');
  });

  it('a failing upstream is a 502 problem that is not cached', async () => {
    reply = () => xmlResponse('nope', 503);
    const r = await demo('kind=news&city=osaka');
    expect(r.status).toBe(502);
    expect(r.body.code).toBe('upstream_unavailable');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(__cityFeedCacheSizeForTests()).toBe(0);
  });

  it('is rate limited per IP', async () => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    let last = 0;
    for (let i = 0; i <= POLICIES.demoCityFeedPerIp.limit; i++) last = (await demo('kind=news&city=kyoto')).status;
    expect(last).toBe(429);
  });

  it('the authenticated trip route still needs a token', async () => {
    expect((await call('/api/city-feed?kind=news&city=Kyoto', null)).status).toBe(401);
  });

  it('knows every demo page key and nothing else', () => {
    expect(Object.keys(DEMO_FEED_CITIES).sort()).toEqual(['hakone', 'kyoto', 'nagoya', 'naoshima', 'osaka', 'takayama', 'tokyo', 'tokyo2']);
  });
});
