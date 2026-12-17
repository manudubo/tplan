import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { feedSource, initWidgets, itemsFromApi } from '@/modules/widgets';
import { setLocale } from '@/i18n';

// P-03: with a backend, the demo city pages' News and Events cards read our own GET /api/public/city-feed (no account,
// fixed demo cities) instead of the public CORS proxies (corsproxy.io answers localhost only; allorigins.win is a free
// relay with no guarantee), so production no longer depends on either.

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  await vi.dynamicImportSettled();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const weather = (): Response => new Response(JSON.stringify({
  current: { temperature_2m: 12, weather_code: 1 },
  daily: { time: ['a', 'b', 'c', 'd', 'e'], weather_code: [1, 1, 1, 1, 1], temperature_2m_max: [1, 1, 1, 1, 1], temperature_2m_min: [0, 0, 0, 0, 0] },
}), { status: 200 });

const feed = (titles: string[]): Response => new Response(JSON.stringify({
  success: true,
  data: { kind: 'news', items: titles.map((title, i) => ({ title, url: `https://n.example/${i}`, source: 'Example Times', publishedAt: '2026-12-16T10:00:00.000Z' })) },
}), { status: 200, headers: { 'Content-Type': 'application/json' } });

function mount(key = 'kyoto'): void {
  document.body.innerHTML = '<div class="page-card"></div>';
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
    observe(): void { this.cb([{ isIntersecting: true }]); }
    disconnect(): void { /* noop */ }
  });
  initWidgets(key);
}

const content = (kind: 'news' | 'events'): HTMLElement => document.querySelector<HTMLElement>(`#widget-${kind} .widget-content`)!;

describe('feedSource', () => {
  it('a backend (absolute or same-origin) means the API; no backend means the proxies', () => {
    expect(feedSource('/api')).toBe('api');
    expect(feedSource('https://box.example/api')).toBe('api');
    expect(feedSource(undefined)).toBe('proxy');
    expect(feedSource('  ')).toBe('proxy');
  });
});

describe('itemsFromApi', () => {
  it('maps the backend items and drops what is not an item; a payload without items is a failure', () => {
    expect(itemsFromApi({ data: { items: [{ title: 'A', url: 'https://a.example/', source: 'S', publishedAt: null }, { url: 'https://b' }, null, 'x'] } }))
      .toEqual([{ title: 'A', link: 'https://a.example/', source: 'S', pubDate: '' }]);
    expect(() => itemsFromApi({ data: {} })).toThrow();
    expect(() => itemsFromApi(null)).toThrow();
  });
});

describe('news and events with a backend', () => {
  let calls: string[];
  beforeEach(() => {
    localStorage.clear();
    calls = [];
    vi.stubEnv('VITE_API_URL', '/api');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.innerHTML = '';
    setLocale('en');
  });

  it('asks /api/public/city-feed with the page key and the app language, never a proxy', async () => {
    setLocale('es');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url);
      return url.includes('open-meteo') ? weather() : feed(['Kyoto lights', 'Gion festival']);
    }));
    mount('kyoto');
    await flush();
    const feedCalls = calls.filter((u) => !u.includes('open-meteo'));
    expect(feedCalls).toHaveLength(2);
    for (const u of feedCalls) {
      const url = new URL(u);
      expect(url.origin).toBe(window.location.origin);
      expect(url.pathname).toBe('/api/public/city-feed');
      expect(url.searchParams.get('city')).toBe('kyoto');
      expect(url.searchParams.get('lang')).toBe('es');
    }
    expect(feedCalls.map((u) => new URL(u).searchParams.get('kind')).sort()).toEqual(['events', 'news']);
    expect(calls.some((u) => /allorigins|corsproxy/.test(u))).toBe(false);
    expect(content('news').querySelectorAll('li')).toHaveLength(2);
    expect(content('news').querySelector('.widget-link-title')!.textContent).toBe('Kyoto lights');
  });

  it('a 502 from the backend is "unavailable right now" with Try again, and no proxy is tried', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url);
      return url.includes('open-meteo') ? weather() : new Response('{}', { status: 502 });
    }));
    mount('osaka');
    await flush();
    const box = content('news');
    expect(box.querySelector('.failure-title')!.textContent).toBe('News unavailable right now.');
    expect(box.querySelector('.failure-body')).toBeNull();
    expect(box.querySelector('#widget-news-retry')).not.toBeNull();
    expect(calls.some((u) => /allorigins|corsproxy/.test(u))).toBe(false);
  });
});
