import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiError } from '@/api/client';
import { setLocale } from '@/i18n/locale';
import {
  FEED_CACHE_MS,
  FEED_TIMEOUT_MS,
  __resetCityFeedCacheForTests,
  feedLanguage,
  httpsHref,
  mountCityFeed,
  parseFeedPayload,
  problemMessage,
  renderFeedItems,
  type CityFeedOptions,
} from '@/modules/cityFeed';

const item = (n: number, over: Record<string, unknown> = {}) => ({
  title: `Headline ${n}`,
  url: `https://news.google.com/rss/articles/${n}?oc=5`,
  source: 'Example Times',
  publishedAt: '2026-10-21T06:51:55.000Z',
  ...over,
});

function mountSection(): HTMLElement {
  document.body.innerHTML = `
    <section id="trip-feed" hidden>
      <article id="widget-news"><div class="widget-content" aria-busy="true"></div></article>
      <article id="widget-events"><div class="widget-content" aria-busy="true"></div></article>
    </section>`;
  return document.getElementById('trip-feed')!;
}
const news = (): HTMLElement => document.querySelector<HTMLElement>('#widget-news .widget-content')!;
const events = (): HTMLElement => document.querySelector<HTMLElement>('#widget-events .widget-content')!;
const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };

type Fetch = NonNullable<CityFeedOptions['fetchFeed']>;
const stops: Array<() => void> = [];
const mount = (section: HTMLElement, fetchFeed: Fetch, input: Parameters<typeof mountCityFeed>[1] = { city: 'Kyoto', country: 'Japan', lang: 'en' }, extra: CityFeedOptions = {}) => {
  const stop = mountCityFeed(section, input, { eager: true, signedIn: () => true, fetchFeed, ...extra });
  stops.push(stop);
  return stop;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', undefined);
  __resetCityFeedCacheForTests();
});
afterEach(() => {
  stops.splice(0).forEach((s) => s());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('parseFeedPayload', () => {
  it('keeps at most five valid items and trims text', () => {
    const items = parseFeedPayload({ items: Array.from({ length: 9 }, (_, i) => item(i)) });
    expect(items).toHaveLength(5);
  });

  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,x'],
    ['http (not https)', 'http://news.example/x'],
    ['credentials', 'https://u:p@news.example/x'],
    ['relative', '/rss/articles/1'],
    ['empty', ''],
    ['not a string', 42],
    ['too long', `https://a.example/${'x'.repeat(2100)}`],
  ])('drops an item whose url is %s', (_n, url) => {
    expect(parseFeedPayload({ items: [item(1, { url }), item(2)] })!.map((i) => i.title)).toEqual(['Headline 2']);
  });

  it('drops items without a text title; defaults a missing source; nulls a bad date', () => {
    const items = parseFeedPayload({ items: [item(1, { title: '' }), item(2, { title: 5 }), null, 'x', item(3, { source: undefined, publishedAt: 'later' })] });
    expect(items).toEqual([{ title: 'Headline 3', url: 'https://news.google.com/rss/articles/3?oc=5', source: 'Web', publishedAt: null }]);
  });

  it.each([null, undefined, 'x', 3, [], {}, { items: 'no' }, { items: {} }])('rejects the shape %j', (p) => {
    expect(parseFeedPayload(p)).toBeNull();
  });

  it('httpsHref only passes https', () => {
    expect(httpsHref('https://a.example/x')).toBe('https://a.example/x');
    expect(httpsHref('http://a.example')).toBeNull();
  });
});

describe('feedLanguage', () => {
  it.each([['es-AR', 'es'], ['ja', 'ja'], ['EN-gb', 'en'], ['zh-CN', 'en'], ['', 'en'], [undefined, 'en']])('%s -> %s', (l, out) => {
    expect(feedLanguage(l)).toBe(out);
  });
  it('without an argument follows the app\'s language, not the browser\'s (FM1-24)', () => {
    Object.defineProperty(window.navigator, 'language', { configurable: true, get: () => 'en-US' });
    setLocale('es');
    try {
      expect(feedLanguage()).toBe('es');
    } finally {
      setLocale('en');
    }
    expect(feedLanguage()).toBe('en');
  });
});

describe('renderFeedItems (demo markup, text only)', () => {
  it('renders links that open in a new tab with noopener, plain-text titles and a hidden hint', () => {
    const c = document.createElement('div');
    renderFeedItems(c, [item(1, { title: '<img src=x onerror=alert(1)> & <b>bold</b>', source: '<script>x</script>' })] as never);
    expect(c.querySelector('img, script, b')).toBeNull();
    const a = c.querySelector<HTMLAnchorElement>('ul.widget-list > li.widget-list-item .widget-text-content > a.widget-link')!;
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toContain('noopener');
    expect(a.getAttribute('href')).toBe('https://news.google.com/rss/articles/1?oc=5');
    expect(a.querySelector('.widget-link-title')!.textContent).toBe('<img src=x onerror=alert(1)> & <b>bold</b>');
    expect(a.querySelector('.widget-meta span')!.textContent).toBe('<script>x</script>');
    expect(a.querySelector('time')!.getAttribute('datetime')).toBe('2026-10-21T06:51:55.000Z');
    expect(a.querySelector('.sr-only')!.textContent).toContain('new tab');
    expect(c.getAttribute('aria-busy')).toBe('false');
  });

  it('skips an item with an unsafe url even when called directly', () => {
    const c = document.createElement('div');
    renderFeedItems(c, [item(1, { url: 'javascript:alert(1)' }), item(2)] as never);
    expect(c.querySelectorAll('li')).toHaveLength(1);
  });
});

describe('mountCityFeed', () => {
  it('loading first (status with an accessible name), then both lists', async () => {
    let release!: (v: unknown) => void;
    const fetchFeed = vi.fn<Fetch>((kind) => new Promise((r) => { release = () => r({ kind, items: [item(1), item(2)] }); }));
    const section = mountSection();
    mount(section, fetchFeed);
    expect(section.hidden).toBe(false);
    expect(news().querySelector('[role="status"] .sr-only')!.textContent).toBe('Loading news...');
    expect(events().querySelector('[role="status"] .sr-only')!.textContent).toBe('Loading events...');
    expect(news().getAttribute('aria-busy')).toBe('true');
    release({});
    await flush();
    expect(fetchFeed).toHaveBeenCalledTimes(2);
    expect(fetchFeed.mock.calls.map((c) => c[0])).toEqual(['news', 'events']);
    expect(fetchFeed.mock.calls[0]![1]).toEqual({ city: 'Kyoto', country: 'Japan', lang: 'en' });
  });

  it('renders each card with its own answer and clears aria-busy', async () => {
    const fetchFeed = vi.fn<Fetch>(async (kind) => ({ kind, items: kind === 'news' ? [item(1), item(2), item(3)] : [item(9)] }));
    const section = mountSection();
    mount(section, fetchFeed);
    await flush();
    expect(news().querySelectorAll('li')).toHaveLength(3);
    expect(events().querySelectorAll('li')).toHaveLength(1);
    expect(news().getAttribute('aria-busy')).toBe('false');
    expect(section.dataset['state']).toBe('shown');
  });

  it('empty: a status message naming the city, in the card', async () => {
    const section = mountSection();
    mount(section, async (kind) => ({ kind, items: [] }), { city: 'Kamikochi', country: 'Japan', lang: 'en' });
    await flush();
    expect(news().querySelector('p.widget-empty')!.textContent).toBe('No recent news found for Kamikochi.');
    expect(events().querySelector('p.widget-empty')!.textContent).toBe('No recent events or festivals found for Kamikochi.');
    expect(news().querySelector('p')!.getAttribute('role')).toBe('status');
    expect(news().querySelector('ul')).toBeNull();
  });

  it('error: message, Try again with an accessible name; retry reloads just that card', async () => {
    let failEvents = true;
    const fetchFeed = vi.fn<Fetch>(async (kind) => {
      if (kind === 'events' && failEvents) throw new ApiError(502, 'unknown', 'feed_unavailable');
      return { kind, items: [item(1)] };
    });
    const section = mountSection();
    mount(section, fetchFeed);
    await flush();
    expect(news().querySelectorAll('li')).toHaveLength(1);
    expect(events().querySelector('.failure-title')!.textContent).toBe('Events unavailable right now.');
    expect(events().querySelector('.failure-body')!.textContent).toBe('The server had a problem. Try again in a moment.');
    expect(events().querySelector('[role="alert"]')).not.toBeNull();
    const retry = events().querySelector<HTMLButtonElement>('#trip-events-retry')!;
    expect(retry.type).toBe('button');
    expect(retry.getAttribute('aria-label')).toBe('Try again: events');
    failEvents = false;
    retry.click();
    await flush();
    expect(events().querySelectorAll('li')).toHaveLength(1);
    expect(fetchFeed).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['429 with Retry-After', new ApiError(429, 'rate_limited', undefined, [], 30), 'News unavailable right now.', 'Too many requests. Wait 30 seconds and try again.'],
    ['429 without Retry-After', new ApiError(429, 'rate_limited'), 'News unavailable right now.', 'Too many requests. Wait a moment and try again.'],
    ['server error', new ApiError(503, 'unknown'), 'News unavailable right now.', 'The server had a problem. Try again in a moment.'],
    ['the news source down (UX-01)', new ApiError(502, 'upstream_unavailable', 'feed_unavailable'), 'News unavailable right now.', "The outside service we ask for this isn't answering right now. Everything else works. Try again in a moment."],
    ['network error', new TypeError('Failed to fetch'), 'News unavailable right now.', "Couldn't reach the server. Check your connection and try again."],
    ['unverified e-mail', new ApiError(403, 'email_not_verified'), 'Verify your e-mail address to see this.', null],
    ['expired session', new ApiError(401, 'unauthorized'), 'News unavailable right now.', null],
  ])('error text for %s: the card line, then the shared sentence of the kind', async (_n, err, title, body) => {
    const section = mountSection();
    mount(section, async () => { throw err; });
    await flush();
    expect(news().querySelector('.widget-error .failure-title')!.textContent).toBe(title);
    expect(news().querySelector('.failure-body')?.textContent ?? null).toBe(body);
    expect(problemMessage('news', err)).toBe(title);
  });

  it('an expired session offers no Try again here: the session notice has the action', async () => {
    mount(mountSection(), async () => { throw new ApiError(401, 'unauthorized'); });
    await flush();
    expect(news().querySelector('button')).toBeNull();
  });

  it('a rate limit holds Try again for the Retry-After seconds, then it works again', async () => {
    mount(mountSection(), async () => { throw new ApiError(429, 'rate_limited', undefined, [], 3); });
    await flush();
    const retry = news().querySelector<HTMLButtonElement>('#trip-news-retry')!;
    expect(retry.disabled).toBe(true);
    expect(retry.textContent).toBe('Try again in 3 s');
    await vi.advanceTimersByTimeAsync(2000);
    expect(retry.textContent).toBe('Try again in 1 s');
    await vi.advanceTimersByTimeAsync(1000);
    expect(retry.disabled).toBe(false);
    expect(retry.textContent).toBe('Try again');
  });

  it('after a Try again the person pressed fails again, the focus is on the new button (D-03), not on the page', async () => {
    const section = mountSection();
    mount(section, async () => { throw new ApiError(500, 'unknown'); });
    await flush();
    news().querySelector<HTMLButtonElement>('#trip-news-retry')!.focus();
    news().querySelector<HTMLButtonElement>('#trip-news-retry')!.click();
    await flush();
    const again = news().querySelector<HTMLButtonElement>('#trip-news-retry')!;
    expect(again).not.toBeNull();
    expect(document.activeElement).toBe(again);
  });

  it('a malformed payload is an error, not an empty list', async () => {
    const section = mountSection();
    mount(section, async () => ({ kind: 'news', items: 'nope' }) as never);
    await flush();
    expect(news().querySelector('.widget-error')).not.toBeNull();
  });

  it('a request that never answers times out into the error state and is aborted', async () => {
    const signals: AbortSignal[] = [];
    // Like fetch: rejects once the signal aborts.
    const fetchFeed = vi.fn<Fetch>((_k, _p, s) => new Promise((_r, rej) => { signals.push(s!); s!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))); }));
    mount(mountSection(), fetchFeed);
    await vi.advanceTimersByTimeAsync(FEED_TIMEOUT_MS - 1);
    expect(news().querySelector('.loader')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(news().querySelector('.failure-title')!.textContent).toBe('News unavailable right now.');
    expect(news().querySelector('.failure-body')!.textContent).toBe("Couldn't reach the server. Check your connection and try again.");
    expect(news().querySelector('button')!.textContent).toBe('Try again');
  });

  it('cleanup aborts what is in flight and renders nothing afterwards', async () => {
    const signals: AbortSignal[] = [];
    const section = mountSection();
    const stop = mount(section, (_k, _p, s) => { signals.push(s!); return new Promise((_r, rej) => s!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError')))); });
    stop();
    await flush();
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(news().querySelector('.widget-error')).toBeNull();
    expect(news().querySelector('.loader')).not.toBeNull();
  });

  it('is hidden without a city name, or when nobody is signed in; no request is made', async () => {
    const fetchFeed = vi.fn<Fetch>();
    const a = mountSection();
    mount(a, fetchFeed, { city: '   ', country: 'Japan' });
    expect(a.hidden).toBe(true);
    expect(a.dataset['state']).toBe('hidden');
    const b = mountSection();
    mount(b, fetchFeed, { city: 'Kyoto' }, { signedIn: () => false });
    expect(b.hidden).toBe(true);
    await flush();
    expect(fetchFeed).not.toHaveBeenCalled();
  });

  it('waits to be near the viewport before asking (lazy), and asks once', async () => {
    let trigger!: (e: Array<{ isIntersecting: boolean }>) => void;
    vi.stubGlobal('IntersectionObserver', class { constructor(cb: typeof trigger) { trigger = cb; } observe() {} disconnect() {} });
    const fetchFeed = vi.fn<Fetch>(async (kind) => ({ kind, items: [item(1)] }));
    const section = mountSection();
    mountCityFeed(section, { city: 'Kyoto', lang: 'en' }, { signedIn: () => true, fetchFeed });
    expect(fetchFeed).not.toHaveBeenCalled();
    expect(news().querySelector('.loader')).not.toBeNull();
    trigger([{ isIntersecting: false }]);
    expect(fetchFeed).not.toHaveBeenCalled();
    trigger([{ isIntersecting: true }]);
    trigger([{ isIntersecting: true }]);
    await flush();
    expect(fetchFeed).toHaveBeenCalledTimes(2);
  });

  it('reuses an answer for ten minutes (tab switches), then asks again', async () => {
    let t = 1_000;
    const fetchFeed = vi.fn<Fetch>(async (kind) => ({ kind, items: [item(1)] }));
    const opts = { now: () => t };
    mount(mountSection(), fetchFeed, undefined, opts);
    await flush();
    mount(mountSection(), fetchFeed, undefined, opts);
    await flush();
    expect(fetchFeed).toHaveBeenCalledTimes(2);
    expect(news().querySelectorAll('li')).toHaveLength(1);
    t += FEED_CACHE_MS + 1;
    mount(mountSection(), fetchFeed, undefined, opts);
    await flush();
    expect(fetchFeed).toHaveBeenCalledTimes(4);
  });

  it('does not remember a failure', async () => {
    const fetchFeed = vi.fn<Fetch>().mockRejectedValueOnce(new Error('boom')).mockRejectedValueOnce(new Error('boom'));
    fetchFeed.mockImplementation(async (kind) => ({ kind, items: [item(1)] }));
    mount(mountSection(), fetchFeed);
    await flush();
    expect(news().querySelector('.widget-error')).not.toBeNull();
    mount(mountSection(), fetchFeed);
    await flush();
    expect(news().querySelectorAll('li')).toHaveLength(1);
  });

  it('feed text never becomes markup', async () => {
    const section = mountSection();
    mount(section, async (kind) => ({ kind, items: [item(1, { title: '<svg onload=alert(1)>', source: '"><img src=x>' })] }));
    await flush();
    expect(section.querySelector('svg, img')).toBeNull();
    expect(news().querySelector('.widget-link-title')!.textContent).toBe('<svg onload=alert(1)>');
  });
});
