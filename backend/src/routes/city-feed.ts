import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth';
import { dbMiddleware } from '../middleware/db';
import { ensureUserProvisioned } from '../middleware/user';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { requireVerifiedEmail } from '../middleware/verified-email';
import { isDevelopment } from '../config/environment';
import { log } from '../observability/logger';
import type { ContextVariables, Env } from '../types';
import { UPSTREAM_UNAVAILABLE, userAgent } from './geocode';
import { problem } from '../http/problem';

/**
 * GET /api/city-feed?kind=news|events&city=…&country=…&lang=…
 *
 * News and "upcoming events" for a trip city, from Google News RSS search feeds.
 *
 * Why a proxy: a browser cannot read news.google.com cross-origin (no CORS headers), which is why
 * the demo pages go through third-party CORS proxies (widgets.ts). Those proxies are not under
 * our control (corsproxy.io's free tier refuses non-localhost origins) and a per-user trip must
 * not depend on them. Server-side there is no CORS, and the request carries no user data beyond
 * the city name the user typed.
 *
 * Safety:
 *  - same gates as /api/geocode: per-IP limit, token, verified e-mail, per-user limit;
 *  - the upstream host is a constant (news.google.com) and the URL is built with URL/searchParams
 *    from validated parts only; redirects are an error (Google redirects non-canonical locales,
 *    so the canonical hl/gl/ceid triple per language is sent);
 *  - the answer is read with a byte cap and a timeout; it is never parsed as XML by a library:
 *    a DOCTYPE/ENTITY declaration is refused outright (no entity expansion, no external
 *    resources) and the few fields we need are cut out of <item> blocks by plain string scanning;
 *  - every text field is entity-decoded once, stripped of markup and control characters and
 *    truncated; links must be http(s) without credentials. Google's own redirect links are kept
 *    as they are: resolving them needs a second request per item and an undocumented token
 *    format, which is not worth the fragility.
 *
 * Quality: Google News search for a small town can be noisy or empty, and "events" are news items
 * matching events/festival/concert, not a calendar.
 */

export type FeedKind = 'news' | 'events';

export interface FeedItem {
  title: string;
  url: string;
  source: string;
  /** ISO 8601, or null when the feed gave no usable date. */
  publishedAt: string | null;
}

const UPSTREAM_HOST = 'news.google.com';
const UPSTREAM_PATH = '/rss/search';
const UPSTREAM_TIMEOUT_MS = 6000;
const MAX_UPSTREAM_BYTES = 512 * 1024;
const MAX_SCANNED_ITEMS = 100;
const MAX_ITEMS = 5;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX = 300;

/** Canonical Google News edition per accepted language (any other hl/gl/ceid combination is redirected). */
const EDITIONS = {
  en: { hl: 'en-US', gl: 'US', ceid: 'US:en' },
  es: { hl: 'es-419', gl: 'US', ceid: 'US:es-419' },
  fr: { hl: 'fr', gl: 'FR', ceid: 'FR:fr' },
  de: { hl: 'de', gl: 'DE', ceid: 'DE:de' },
  it: { hl: 'it', gl: 'IT', ceid: 'IT:it' },
  pt: { hl: 'pt-BR', gl: 'BR', ceid: 'BR:pt-419' },
  ja: { hl: 'ja', gl: 'JP', ceid: 'JP:ja' },
} as const;
export type FeedLang = keyof typeof EDITIONS;

const cache = new Map<string, { at: number; items: FeedItem[] }>();
let clock: () => number = () => Date.now();

/** Test hook. */
export function __resetCityFeedForTests(opts: { now?: () => number } = {}): void {
  cache.clear();
  clock = opts.now ?? (() => Date.now());
}
export function __cityFeedCacheSizeForTests(): number {
  return cache.size;
}

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

// Letters, marks, digits, space and a few name punctuation marks. No quotes, colons, slashes,
// parentheses, angle brackets, control characters: nothing that is search syntax or markup.
const PLACE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,'’-]*$/u;

function place(raw: string | undefined, min: number, max: number): string | null {
  if (typeof raw !== 'string' || raw.length > 500) return null;
  const v = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  return v.length >= min && v.length <= max && PLACE.test(v) ? v : null;
}

export interface FeedParams {
  kind: FeedKind;
  city: string;
  country: string;
  lang: FeedLang;
}

/** Validated parameters, or the name of the first one that is not acceptable. */
export function parseParams(q: { kind?: string; city?: string; country?: string; lang?: string }): FeedParams | { error: string } {
  if (q.kind !== 'news' && q.kind !== 'events') return { error: 'invalid_kind' };
  const city = place(q.city, 1, 80);
  if (!city) return { error: 'invalid_city' };
  const country = q.country === undefined || q.country.trim() === '' ? '' : place(q.country, 2, 60);
  if (country === null) return { error: 'invalid_country' };
  const lang = q.lang === undefined || q.lang === '' ? 'en' : q.lang;
  if (!Object.prototype.hasOwnProperty.call(EDITIONS, lang)) return { error: 'invalid_lang' };
  return { kind: q.kind, city, country, lang: lang as FeedLang };
}

/** The search text: news `<city> <country>`, events `<city> events OR festival OR concert`. */
export function searchText(p: FeedParams): string {
  return p.kind === 'news' ? `${p.city} ${p.country}`.trim() : `${p.city} events OR festival OR concert`;
}

export function upstreamUrl(p: FeedParams): URL {
  const e = EDITIONS[p.lang];
  const url = new URL(`https://${UPSTREAM_HOST}${UPSTREAM_PATH}`);
  url.searchParams.set('q', searchText(p));
  url.searchParams.set('hl', e.hl);
  url.searchParams.set('gl', e.gl);
  url.searchParams.set('ceid', e.ceid);
  return url;
}

// ---------------------------------------------------------------------------
// RSS (plain string scanning; no XML library, no entity expansion)
// ---------------------------------------------------------------------------

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,5});/g, (m, body: string) => {
    if (body.startsWith('#')) {
      const cp = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
    }
    return NAMED[body] ?? m;
  });
}

/** Element text: CDATA taken literally, the rest entity-decoded once. */
function elementText(raw: string): string {
  const parts: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const open = raw.indexOf('<![CDATA[', i);
    if (open === -1) {
      parts.push(decodeEntities(raw.slice(i)));
      break;
    }
    parts.push(decodeEntities(raw.slice(i, open)));
    const close = raw.indexOf(']]>', open + 9);
    if (close === -1) {
      parts.push(raw.slice(open + 9));
      break;
    }
    parts.push(raw.slice(open + 9, close));
    i = close + 3;
  }
  return parts.join('');
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

/** Plain text: markup removed, controls removed, whitespace collapsed, truncated. */
export function plainText(s: string, max: number): string {
  let t = s.replace(/<[^>]*>?/g, ' ').replace(CONTROL_CHARS, ' ');
  t = t.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** Content and attributes of the first `<tag …>…</tag>` in `block`, or null. */
function firstElement(block: string, tag: string): { attrs: string; body: string } | null {
  let from = 0;
  for (;;) {
    const open = block.indexOf(`<${tag}`, from);
    if (open === -1) return null;
    const next = block[open + tag.length + 1];
    if (next !== '>' && next !== ' ' && next !== '/' && next !== '\n' && next !== '\t' && next !== '\r') {
      from = open + 1;
      continue;
    }
    const end = block.indexOf('>', open);
    if (end === -1) return null;
    if (block[end - 1] === '/') return { attrs: block.slice(open + tag.length + 1, end - 1), body: '' };
    const close = block.indexOf(`</${tag}>`, end);
    if (close === -1) return null;
    return { attrs: block.slice(open + tag.length + 1, end), body: block.slice(end + 1, close) };
  }
}

function attribute(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  const v = m?.[1] ?? m?.[2];
  return v === undefined ? null : decodeEntities(v);
}

/** An http(s) URL without credentials, as its normalised string; null for anything else. */
export function safeLink(raw: string): string | null {
  const t = raw.trim();
  if (t.length === 0 || t.length > 2000) return null;
  try {
    const u = new URL(t);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

function isoDate(raw: string): string | null {
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : null;
}

/** Items of a Google News RSS document; null when it is not an RSS document we accept. */
export function parseFeed(xml: string): FeedItem[] | null {
  if (!xml.includes('<rss')) return null;
  // A DOCTYPE is where entity declarations (XXE, billion laughs) live. Google's feed has none.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return null;

  const items: FeedItem[] = [];
  const seen = new Set<string>();
  let from = 0;
  for (let scanned = 0; scanned < MAX_SCANNED_ITEMS && items.length < MAX_ITEMS; scanned++) {
    const open = xml.indexOf('<item>', from);
    if (open === -1) break;
    const close = xml.indexOf('</item>', open);
    if (close === -1) break;
    const block = xml.slice(open + 6, close);
    from = close + 7;

    const url = safeLink(plainText(elementText(firstElement(block, 'link')?.body ?? ''), 2000));
    const srcEl = firstElement(block, 'source');
    const sourceName = plainText(elementText(srcEl?.body ?? ''), 80);
    let title = plainText(elementText(firstElement(block, 'title')?.body ?? ''), 300);
    // Google appends " - Publisher" to the headline; the publisher is shown separately.
    if (sourceName && title.endsWith(` - ${sourceName}`)) title = title.slice(0, -(sourceName.length + 3)).trimEnd();
    if (!url || !title) continue;

    const key = title.toLowerCase();
    if (seen.has(url) || seen.has(key)) continue;
    seen.add(url);
    seen.add(key);

    let source = sourceName;
    if (!source) {
      const host = safeLink(srcEl ? (attribute(srcEl.attrs, 'url') ?? '') : '');
      source = host ? new URL(host).hostname.replace(/^www\./, '') : 'Google News';
    }
    items.push({ title, url, source, publishedAt: isoDate(elementText(firstElement(block, 'pubDate')?.body ?? '')) });
  }
  return items;
}

/** The body as text, or null once it exceeds `max` bytes (reading stops there). */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!res.body) {
    const t = await res.text();
    return new TextEncoder().encode(t).length > max ? null : t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder('utf-8').decode(all);
}

async function fetchItems(p: FeedParams, env: Env): Promise<FeedItem[] | null> {
  const contact = env.NOMINATIM_CONTACT?.trim() || (isDevelopment(env) ? 'development@localhost' : '');
  const headers: Record<string, string> = {
    Accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8',
    'User-Agent': contact ? userAgent(contact, env.NOMINATIM_USER_AGENT) : 'TPlan/1.0',
  };
  try {
    const res = await fetch(upstreamUrl(p).href, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) {
      log.warn('city-feed.upstream_status', { status: res.status });
      return null;
    }
    const text = await readCapped(res, MAX_UPSTREAM_BYTES);
    if (text === null) {
      log.warn('city-feed.upstream_too_large');
      return null;
    }
    const items = parseFeed(text);
    if (items === null) log.warn('city-feed.upstream_unusable');
    return items;
  } catch (err) {
    log.warn('city-feed.upstream_error', { error: err });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

/** The cached answer, or one fresh from upstream (null when the upstream failed; failures are not cached). */
async function feedFor(params: FeedParams, env: Env): Promise<FeedItem[] | null> {
  const key = [params.city, params.country, params.kind, params.lang].map((s) => s.toLowerCase()).join('|');
  const hit = cache.get(key);
  if (hit && clock() - hit.at < CACHE_TTL_MS) {
    cache.delete(key); // refresh LRU position
    cache.set(key, hit);
    return hit.items;
  }
  const items = await fetchItems(params, env);
  if (!items) return null;
  cache.set(key, { at: clock(), items });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return items;
}

const cityFeed = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

cityFeed.use('*', rateLimit(POLICIES.cityFeedPerIp), authMiddleware, dbMiddleware, ensureUserProvisioned, requireVerifiedEmail, rateLimit(POLICIES.cityFeedPerUser));

cityFeed.get('/', async (c) => {
  const params = parseParams({ kind: c.req.query('kind'), city: c.req.query('city'), country: c.req.query('country'), lang: c.req.query('lang') });
  if ('error' in params) return problem(c, 400, params.error);

  const items = await feedFor(params, c.env);
  if (!items) {
    c.header('Cache-Control', 'no-store');
    return problem(c, 502, UPSTREAM_UNAVAILABLE, { error: 'feed_unavailable' });
  }
  c.header('Cache-Control', 'private, max-age=900');
  return c.json({ success: true, data: { kind: params.kind, items } });
});

export default cityFeed;

// ---------------------------------------------------------------------------
// Demo city pages (anonymous): GET /api/public/city-feed?kind=news|events&city=<page key>&lang=…
// ---------------------------------------------------------------------------

/**
 * P-03 (2026-12-17): the demo city pages (kyoto.html and the rest) are read without an account, so they could not use
 * the route above and read Google News through two public CORS proxies from the browser. corsproxy.io refuses
 * non-localhost origins on its free tier, so in production only api.allorigins.win was left, a free relay with no
 * guarantee: the News and Events cards failed whenever it did. This route serves those pages from our own origin.
 *
 * It is not an open search proxy: `city` is one of the demo pages' keys (frontend/src/data/itinerary.ts) and the
 * server maps it to the search text, so an anonymous caller cannot choose what is searched. The whole upstream load is
 * bounded by the cache: at most (cities x kinds x languages) searches per 30 minutes, whatever the traffic.
 */
export const DEMO_FEED_CITIES: Readonly<Record<string, string>> = {
  tokyo: 'Tokyo',
  tokyo2: 'Tokyo',
  kyoto: 'Kyoto',
  osaka: 'Osaka',
  nagoya: 'Nagoya',
  takayama: 'Takayama',
  naoshima: 'Naoshima',
  hakone: 'Hakone',
};
const DEMO_COUNTRY = 'Japan';

/** Validated demo parameters, or the name of the first one that is not acceptable. */
export function parseDemoParams(q: { kind?: string; city?: string; lang?: string }): FeedParams | { error: string } {
  if (q.kind !== 'news' && q.kind !== 'events') return { error: 'invalid_kind' };
  const city = typeof q.city === 'string' && Object.prototype.hasOwnProperty.call(DEMO_FEED_CITIES, q.city) ? DEMO_FEED_CITIES[q.city] : undefined;
  if (!city) return { error: 'invalid_city' };
  const lang = q.lang === undefined || q.lang === '' ? 'en' : q.lang;
  if (!Object.prototype.hasOwnProperty.call(EDITIONS, lang)) return { error: 'invalid_lang' };
  return { kind: q.kind, city, country: DEMO_COUNTRY, lang: lang as FeedLang };
}

export const demoCityFeed = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Per IP only: no account, no database. Mounted before /public (routes/index.ts), whose middleware would add a database
// connection this route does not need.
demoCityFeed.use('*', rateLimit(POLICIES.demoCityFeedPerIp));

demoCityFeed.get('/', async (c) => {
  const params = parseDemoParams({ kind: c.req.query('kind'), city: c.req.query('city'), lang: c.req.query('lang') });
  if ('error' in params) return problem(c, 400, params.error);

  const items = await feedFor(params, c.env);
  if (!items) {
    c.header('Cache-Control', 'no-store');
    return problem(c, 502, UPSTREAM_UNAVAILABLE, { error: 'feed_unavailable' });
  }
  // The same answer for everyone who opens the page: the browser may keep it for the cache's lifetime.
  c.header('Cache-Control', 'public, max-age=900');
  return c.json({ success: true, data: { kind: params.kind, items } });
});
