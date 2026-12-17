import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initWidgets, WIDGET_TIMEOUT_MS } from '@/modules/widgets';
import { searchNominatim, GEOCODER_TIMEOUT_MS } from '@/modules/geocoder';
import { fetchBounded } from '@/modules/boundedFetch';

// IR-05: every widget / geocoder request has one time budget (headers + body) and the
// second news proxy is tried when the first hangs, stalls or returns a truncated body.

/** A request that never answers; rejects only when its AbortSignal fires, like a real fetch. */
const hang = (init?: RequestInit): Promise<Response> =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });

const rss = (title: string): string =>
  `<rss><channel><item><title>${title}</title><link>https://n.example/a</link><pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate><source>S</source></item></channel></rss>`;

const okWeather = (): Response => new Response(JSON.stringify({
  current: { temperature_2m: 12, weather_code: 1 },
  daily: { time: ['a', 'b', 'c', 'd', 'e'], weather_code: [1, 1, 1, 1, 1], temperature_2m_max: [1, 1, 1, 1, 1], temperature_2m_min: [0, 0, 0, 0, 0] },
}), { status: 200 });

function mountAndLoad(): void {
  document.body.innerHTML = '<div class="page-card"></div>';
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
    observe(): void { this.cb([{ isIntersecting: true }]); }
    disconnect(): void { /* noop */ }
  });
  initWidgets('osaka');
}
const text = (sel: string): string => document.querySelector(sel)?.textContent ?? '';
const loaderGone = (sel: string): boolean => document.querySelector(`${sel} .loader`) === null;

describe('widgets time budget (IR-05)', () => {
  beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

  it('a weather API that never answers ends in "Weather unavailable" after the budget', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) =>
      url.includes('open-meteo') ? hang(init) : Promise.resolve(new Response('', { status: 500 }))));
    mountAndLoad();
    await vi.advanceTimersByTimeAsync(WIDGET_TIMEOUT_MS - 100);
    expect(loaderGone('#widget-weather')).toBe(false); // still waiting inside the budget
    await vi.advanceTimersByTimeAsync(200);
    expect(text('#widget-weather .widget-content')).toContain('Weather unavailable');
    expect(loaderGone('#widget-weather')).toBe(true);
  });

  it('weather still renders when the API answers in time', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('open-meteo') ? okWeather() : new Response('', { status: 500 })));
    mountAndLoad();
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector('#widget-weather .weather-temp')?.textContent).toBe('12°');
  });

  it('a hanging first proxy fails over to the second after the budget', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('allorigins')) return hang(init);
      if (url.includes('corsproxy')) return Promise.resolve(new Response(rss('Fallback headline'), { status: 200 }));
      return Promise.resolve(new Response('', { status: 500 }));
    }));
    mountAndLoad();
    await vi.advanceTimersByTimeAsync(WIDGET_TIMEOUT_MS - 100);
    expect(text('#widget-news .widget-content')).not.toContain('Fallback headline');
    await vi.advanceTimersByTimeAsync(300);
    expect(text('#widget-news .widget-content')).toContain('Fallback headline');
  });

  it('a truncated JSON envelope from the first proxy fails over immediately', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('allorigins')) return new Response('{"contents":"<rss><chan', { status: 200 });
      if (url.includes('corsproxy')) return new Response(rss('Second proxy headline'), { status: 200 });
      return new Response('', { status: 500 });
    }));
    mountAndLoad();
    await vi.advanceTimersByTimeAsync(50);
    expect(text('#widget-news .widget-content')).toContain('Second proxy headline');
  });

  it('a truncated RSS body from the first proxy fails over', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('allorigins')) return new Response(JSON.stringify({ contents: '<rss><channel><item><title>cut' }), { status: 200 });
      if (url.includes('corsproxy')) return new Response(rss('Complete headline'), { status: 200 });
      return new Response('', { status: 500 });
    }));
    mountAndLoad();
    await vi.advanceTimersByTimeAsync(50);
    expect(text('#widget-news .widget-content')).toContain('Complete headline');
  });

  it('both proxies hanging end in the error/empty state within two budgets, never an endless loader', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) =>
      url.includes('allorigins') || url.includes('corsproxy') ? hang(init) : Promise.resolve(new Response('', { status: 500 }))));
    mountAndLoad();
    await vi.advanceTimersByTimeAsync(2 * WIDGET_TIMEOUT_MS + 500);
    expect(loaderGone('#widget-news')).toBe(true);
    // D-09: two proxies that did not answer is a failure the card says so, not "no recent news".
    await vi.dynamicImportSettled();
    expect(text('#widget-news .widget-content')).toContain('News unavailable right now.');
    // P-03: no "check your connection" for a third party that did not answer; Try again stays.
    expect(text('#widget-news .widget-content')).not.toContain('connection');
    expect(document.querySelector('#widget-news-retry')).not.toBeNull();
    expect(text('#widget-news .widget-content')).not.toContain('No recent news');
    expect(document.querySelector('#widget-news .widget-content')?.getAttribute('aria-busy')).toBe('false');
  });

  it('a body that stalls after the headers is cut by the same budget', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('allorigins')) {
        const stalled = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
          },
        });
        return new Response(stalled, { status: 200 });
      }
      if (url.includes('corsproxy')) return new Response(rss('After stall'), { status: 200 });
      return new Response('', { status: 500 });
    }));
    mountAndLoad();
    await vi.advanceTimersByTimeAsync(WIDGET_TIMEOUT_MS + 300);
    expect(text('#widget-news .widget-content')).toContain('After stall');
  });
});

describe('geocoder time budget (IR-05)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('rejects with a TimeoutError when the geocoder never answers', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => hang(init)));
    const result = searchNominatim('Kyoto').then(() => 'resolved', (e: Error) => e.name);
    await vi.advanceTimersByTimeAsync(GEOCODER_TIMEOUT_MS + 100);
    expect(await result).toBe('TimeoutError');
  });

  it('keeps the HTTP status message and still returns normal results', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    await expect(searchNominatim('Kyoto')).rejects.toThrow('Nominatim error 503');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[{"lat":"1","lon":"2","display_name":"x"}]', { status: 200 })));
    await expect(searchNominatim('Kyoto')).resolves.toHaveLength(1);
  });
});

describe('fetchBounded', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('clears its timer after a normal answer (no stray abort later)', async () => {
    vi.useFakeTimers();
    const abort = vi.spyOn(AbortController.prototype, 'abort');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('"ok"', { status: 200 })));
    await expect(fetchBounded('https://a.example/x', r => r.json(), 1000)).resolves.toBe('ok');
    await vi.advanceTimersByTimeAsync(5000);
    expect(abort).not.toHaveBeenCalled();
    vi.useRealTimers();
    abort.mockRestore();
  });
});
