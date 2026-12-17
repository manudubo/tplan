import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initWidgets } from '@/modules/widgets';

// WP-03 / D-09: the public city pages' news and events cards tell "could not look" from "nothing found", in the
// shared words, with Try again on that card only and the focus back on it.

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  await vi.dynamicImportSettled();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function mountAndLoad(): void {
  document.body.innerHTML = '<div class="page-card"></div>';
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
    observe(): void { this.cb([{ isIntersecting: true }]); }
    disconnect(): void { /* noop */ }
  });
  initWidgets('osaka');
}

const content = (kind: 'news' | 'events'): HTMLElement => document.querySelector<HTMLElement>(`#widget-${kind} .widget-content`)!;
const rss = (n: number): string => JSON.stringify({
  contents: `<rss><channel>${Array.from({ length: n }, (_, i) => `<item><title>Headline ${i}</title><link>https://n.example/${i}</link><pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate><source>S</source></item>`).join('')}</channel></rss>`,
});
const weather = (): Response => new Response(JSON.stringify({
  current: { temperature_2m: 12, weather_code: 1 },
  daily: { time: ['a', 'b', 'c', 'd', 'e'], weather_code: [1, 1, 1, 1, 1], temperature_2m_max: [1, 1, 1, 1, 1], temperature_2m_min: [0, 0, 0, 0, 0] },
}), { status: 200 });

const isProxy = (url: string): boolean => url.includes('allorigins') || url.includes('corsproxy');

describe('news and events cards: failure versus empty (D-09)', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); document.body.innerHTML = ''; });

  // P-03: the cards used to say "Couldn't reach the server. Check your connection" for a third-party feed that failed
  // while the rest of the page loaded. A reason is shown only when the person can act on it (a rate limit's wait);
  // being offline is said once, by the page's offline banner.
  it('both proxies down (network): heading and Try again only, no "check your connection", not "No recent news"', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (isProxy(url)) throw new TypeError('Failed to fetch');
      return weather();
    }));
    mountAndLoad();
    await flush();
    for (const kind of ['news', 'events'] as const) {
      const box = content(kind);
      expect(box.getAttribute('aria-busy')).toBe('false');
      expect(box.querySelector('[role="alert"].failure')).not.toBeNull();
      expect(box.querySelector('.failure-title')!.textContent).toBe(kind === 'news' ? 'News unavailable right now.' : 'Events unavailable right now.');
      expect(box.querySelector('.failure-body')).toBeNull();
      expect(box.textContent).not.toMatch(/connection|server/i);
      expect(box.querySelector(`#widget-${kind}-retry`)).not.toBeNull();
      expect(box.querySelector('.widget-empty[role="status"]')).toBeNull();
      expect(box.textContent).not.toMatch(/No recent/);
    }
  });

  it('both proxies answering 500: the same heading and Try again, no blame on a server', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => isProxy(url) ? new Response('', { status: 500 }) : weather()));
    mountAndLoad();
    await flush();
    expect(content('news').querySelector('.failure-body')).toBeNull();
    expect(content('news').querySelector('#widget-news-retry')).not.toBeNull();
  });

  it('a 429 with Retry-After: the rate sentence with the seconds, and Try again held until then', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => isProxy(url) ? new Response('', { status: 429, headers: { 'Retry-After': '20' } }) : weather()));
    mountAndLoad();
    await flush();
    const box = content('events');
    expect(box.querySelector('.failure--rate .failure-body')!.textContent).toBe('Too many requests. Wait 20 seconds and try again.');
    const retry = box.querySelector<HTMLButtonElement>('#widget-events-retry')!;
    expect(retry.disabled).toBe(true);
    expect(retry.textContent).toBe('Try again in 20 s');
  });

  it('a proxy that answered with nothing is "nothing found" even when the other one failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('allorigins')) throw new TypeError('Failed to fetch');
      if (url.includes('corsproxy')) return new Response('<rss><channel></channel></rss>', { status: 200 });
      return weather();
    }));
    mountAndLoad();
    await flush();
    expect(content('news').querySelector('.widget-empty[role="status"]')!.textContent).toBe('No recent news found.');
    expect(content('news').querySelector('.failure')).toBeNull();
  });

  it('Try again reloads that card only and, if it fails again, the focus is on the new button', async () => {
    let newsCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!isProxy(url)) return weather();
      newsCalls += 1;
      throw new TypeError('Failed to fetch');
    }));
    mountAndLoad();
    await flush();
    const before = newsCalls;
    const events = content('events');
    const retry = events.querySelector<HTMLButtonElement>('#widget-events-retry')!;
    retry.focus();
    retry.click();
    expect(events.querySelector('.loader')).not.toBeNull(); // this card shows its loader again
    expect(content('news').querySelector('.loader')).toBeNull(); // the other card was left alone
    await flush();
    expect(newsCalls).toBe(before + 2); // the two proxies, for events only
    const again = events.querySelector<HTMLButtonElement>('#widget-events-retry')!;
    expect(again).not.toBeNull();
    expect(document.activeElement).toBe(again);
  });

  it('Try again that works shows the items', async () => {
    let fail = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!isProxy(url)) return weather();
      if (fail) throw new TypeError('Failed to fetch');
      return new Response(rss(2), { status: 200 });
    }));
    mountAndLoad();
    await flush();
    fail = false;
    content('news').querySelector<HTMLButtonElement>('#widget-news-retry')!.click();
    await flush();
    expect(content('news').querySelectorAll('li')).toHaveLength(2);
    expect(content('news').querySelector('.failure')).toBeNull();
  });
});
