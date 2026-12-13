/**
 * News and events on the saved-trip city view: the demo's News and Events cards (same markup and
 * classes, see widgets.ts), fed by GET /api/city-feed (Google News RSS, fetched by the backend).
 *
 * The demo reads the feed from the browser through public CORS proxies; a trip page cannot rely
 * on them, so this goes through our own authenticated endpoint (backend/src/routes/city-feed.ts).
 *
 * Data quality is what Google News search gives: a small town can return noise or nothing, and
 * "events" are news items about events, festivals and concerts, not a calendar. The card says so.
 *
 * The cards must never get in the way of the itinerary, so:
 *  - they load lazily (near the viewport), with a short timeout, and every failure is contained;
 *  - a signed-out viewer (shared link) sees no cards: the endpoint needs an account;
 *  - the answer is untrusted: only https links with a text title become items (at most five), and
 *    everything is rendered with textContent / setAttribute, never innerHTML;
 *  - leaving the city (cleanup) aborts whatever is in flight.
 */

import { ApiError, getCityFeed } from '@/api/client';
import { isAuthenticated } from '@/auth/keycloak';
import { formatDate } from './utils';
import { locale as appLocale, t } from '@/i18n';
import { classifyFailure, focusFailure, renderFailure } from './failure';

export type FeedKind = 'news' | 'events';

export interface FeedItem {
  title: string;
  url: string;
  source: string;
  publishedAt: string | null;
}

export const FEED_TIMEOUT_MS = 8000;
export const MAX_FEED_ITEMS = 5;
/** In-memory answers are reused this long (tab switches and back) before asking again. */
export const FEED_CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 40;
/** Languages the endpoint accepts; anything else asks for English. */
const LANGS = ['en', 'es', 'fr', 'de', 'it', 'pt', 'ja'];

const KINDS: Record<FeedKind, { heading: () => string; loading: () => string; empty: (city: string) => string; unavailable: () => string }> = {
  news: {
    heading: () => t('tripPage.news'),
    loading: () => t('feed.news.loading'),
    empty: (city) => t('feed.news.empty', { city }),
    unavailable: () => t('feed.news.unavailable'),
  },
  events: {
    heading: () => t('tripPage.events'),
    loading: () => t('feed.events.loading'),
    empty: (city) => t('feed.events.empty', { city }),
    unavailable: () => t('feed.events.unavailable'),
  },
};

// ---------------------------------------------------------------------------
// What a response means
// ---------------------------------------------------------------------------

/** https URL string, or null (blocks javascript:, data:, http:, credentials). */
export function httpsHref(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

/** Validate the payload (untrusted) into at most five items; null when it is not the expected shape. */
export function parseFeedPayload(payload: unknown): FeedItem[] | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const items = (payload as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;
  const out: FeedItem[] = [];
  for (const raw of items.slice(0, 50)) {
    if (out.length >= MAX_FEED_ITEMS) break;
    if (typeof raw !== 'object' || raw === null) continue;
    const { title, url, source, publishedAt } = raw as Record<string, unknown>;
    const href = httpsHref(url);
    if (typeof title !== 'string' || title.trim() === '' || href === null) continue;
    const when = typeof publishedAt === 'string' && !Number.isNaN(Date.parse(publishedAt)) ? publishedAt : null;
    out.push({
      title: title.trim().slice(0, 300),
      url: href,
      source: typeof source === 'string' && source.trim() ? source.trim().slice(0, 80) : 'Web',
      publishedAt: when,
    });
  }
  return out;
}

/**
 * Language to ask the endpoint for: the app's (FM1-24), never the browser's, so a Spanish page with an English browser
 * gets Spanish news, like the rest of the page. Unsupported tags fall back to English.
 */
export function feedLanguage(preferred: string | undefined = appLocale()): string {
  const base = (preferred ?? '').toLowerCase().split('-')[0] ?? '';
  return LANGS.includes(base) ? base : 'en';
}

// ---------------------------------------------------------------------------
// Rendering (DOM APIs only; the SVG-free card reuses the demo's classes)
// ---------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderFeedItems(container: HTMLElement, items: FeedItem[]): void {
  const list = el('ul', 'widget-list');
  list.setAttribute('role', 'list');
  for (const item of items) {
    const href = httpsHref(item.url);
    if (href === null) continue;
    const link = el('a', 'widget-link');
    link.setAttribute('href', href);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');

    const meta = el('span', 'widget-meta');
    meta.appendChild(el('span', '', item.source));
    if (item.publishedAt) {
      const time = el('time', '', formatDate(item.publishedAt));
      time.setAttribute('datetime', item.publishedAt);
      meta.appendChild(time);
    }
    link.append(el('span', 'widget-link-title', item.title), meta, el('span', 'sr-only', t('feed.newTab')));

    const text = el('div', 'widget-text-content');
    text.appendChild(link);
    const li = el('li', 'widget-list-item');
    li.appendChild(text);
    list.appendChild(li);
  }
  container.replaceChildren(list);
  container.setAttribute('aria-busy', 'false');
}

function renderLoading(container: HTMLElement, kind: FeedKind): void {
  const loader = el('div', 'loader');
  loader.setAttribute('role', 'status');
  loader.appendChild(el('span', 'sr-only', KINDS[kind].loading()));
  container.replaceChildren(loader);
  container.setAttribute('aria-busy', 'true');
}

function renderEmpty(container: HTMLElement, kind: FeedKind, city: string): void {
  const message = el('p', 'widget-empty', KINDS[kind].empty(city));
  message.setAttribute('role', 'status');
  container.replaceChildren(message);
  container.setAttribute('aria-busy', 'false');
}

/** The card's own line for a failure: what could not load (or the one reason that is not about the connection). */
export function problemMessage(kind: FeedKind, err: unknown): string {
  if (err instanceof ApiError && err.code === 'email_not_verified') return t('feed.notVerified');
  return KINDS[kind].unavailable();
}

/**
 * The failure piece of a card (modules/failure.ts): the card's line, then the shared sentence for the kind (no
 * connection, server problem, rate limit with its wait) and Try again. An expired session or an unverified e-mail is
 * said once, by the notice or by the card's own line, so the piece shows only that line.
 */
function renderProblem(container: HTMLElement, kind: FeedKind, err: unknown, onRetry: () => void, userRetry: boolean): void {
  const failure = classifyFailure(err);
  const verify = err instanceof ApiError && err.code === 'email_not_verified';
  const piece = renderFailure({
    failure,
    heading: problemMessage(kind, err),
    headingTag: 'p',
    headingOnly: verify || failure.kind === 'session',
    onRetry,
    retryId: `trip-${kind}-retry`,
    retryLabel: t('feed.retryLabel', { kind: KINDS[kind].heading().toLowerCase() }),
    className: 'widget-empty widget-error',
  });
  container.replaceChildren(piece);
  container.setAttribute('aria-busy', 'false');
  // "Try again" was pressed and its button went with the loader: the focus returns to the new one (D-03).
  if (userRetry) focusFailure(piece);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export type FeedState = 'shown' | 'hidden';

const memory = new Map<string, { at: number; items: FeedItem[] }>();

/** Test hook. */
export function __resetCityFeedCacheForTests(): void {
  memory.clear();
}

export interface CityFeedInput {
  city: string | null | undefined;
  country?: string | null;
  lang?: string;
}

export interface CityFeedOptions {
  timeoutMs?: number;
  /** Start loading immediately instead of when the section scrolls near the viewport. */
  eager?: boolean;
  /** Overridable for tests. */
  fetchFeed?: typeof getCityFeed;
  signedIn?: () => boolean;
  now?: () => number;
}

/**
 * Fill the (static) News and Events cards of trip.html for one destination and return a cleanup
 * that cancels everything in flight. The section stays hidden without a city name or when nobody
 * is signed in. Nothing here throws.
 */
export function mountCityFeed(section: HTMLElement, input: CityFeedInput, options: CityFeedOptions = {}): () => void {
  const city = (input.city ?? '').trim();
  const country = (input.country ?? '').trim();
  const signedIn = options.signedIn ?? isAuthenticated;
  const fetchFeed = options.fetchFeed ?? getCityFeed;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? FEED_TIMEOUT_MS;
  const lang = input.lang ?? feedLanguage();

  const cards = (['news', 'events'] as const).map((kind) => ({
    kind,
    container: section.querySelector<HTMLElement>(`#widget-${kind} .widget-content`),
  }));
  const setState = (state: FeedState): void => {
    section.dataset['state'] = state;
    section.hidden = state === 'hidden';
  };
  if (!city || cards.some((c) => !c.container) || !signedIn()) {
    setState('hidden');
    return () => {};
  }

  let cancelled = false;
  let observer: IntersectionObserver | null = null;
  let started = false;
  const inFlight = new Set<AbortController>();
  const retryOnline = new Set<FeedKind>();

  const onOnline = (): void => {
    for (const kind of [...retryOnline]) {
      retryOnline.delete(kind);
      void load(kind);
    }
  };
  globalThis.addEventListener?.('online', onOnline);

  async function load(kind: FeedKind, userRetry = false): Promise<void> {
    const container = cards.find((c) => c.kind === kind)?.container;
    if (cancelled || !container) return;

    const key = [kind, lang, country.toLowerCase(), city.toLowerCase()].join('|');
    const hit = memory.get(key);
    if (hit && now() - hit.at < FEED_CACHE_MS) {
      if (hit.items.length === 0) renderEmpty(container, kind, city);
      else renderFeedItems(container, hit.items);
      return;
    }

    renderLoading(container, kind);
    const controller = new AbortController();
    inFlight.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
      const payload = await fetchFeed(kind, { city, country, lang }, controller.signal);
      if (cancelled) return;
      const items = parseFeedPayload(payload);
      if (items === null) throw new Error('Unexpected feed payload');
      memory.set(key, { at: now(), items });
      while (memory.size > CACHE_MAX) memory.delete(memory.keys().next().value as string);
      if (items.length === 0) renderEmpty(container, kind, city);
      else renderFeedItems(container, items);
    } catch (err) {
      if (cancelled) return; // navigated away: nothing to show
      if (typeof navigator !== 'undefined' && navigator.onLine === false && !timedOut) retryOnline.add(kind);
      renderProblem(container, kind, err, () => { void load(kind, true); }, userRetry);
    } finally {
      clearTimeout(timer);
      inFlight.delete(controller);
    }
  }

  const start = (): void => {
    for (const { kind } of cards) void load(kind);
  };

  setState('shown');
  if (options.eager || typeof IntersectionObserver === 'undefined') {
    start();
  } else {
    // A section outside the viewport shows its loaders and waits to be near it.
    for (const { kind, container } of cards) if (container) renderLoading(container, kind);
    observer = new IntersectionObserver(
      (entries) => {
        if (started || !entries.some((e) => e.isIntersecting)) return;
        started = true;
        observer?.disconnect();
        observer = null;
        start();
      },
      { rootMargin: '100px' },
    );
    observer.observe(section);
  }

  return () => {
    cancelled = true;
    observer?.disconnect();
    observer = null;
    for (const c of inFlight) c.abort();
    inFlight.clear();
    globalThis.removeEventListener?.('online', onOnline);
  };
}
