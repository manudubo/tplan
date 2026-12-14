import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAILURE_THRESHOLD,
  OFFLINE_BANNER_ID,
  describeOffline,
  initOfflineBanner,
  isGatewayFailure,
  isNetworkFailure,
  reportApiFailure,
  reportApiStatus,
} from '@/modules/offlineBanner';

describe('describeOffline (words and reason)', () => {
  it('says nothing while everything works', () => {
    expect(describeOffline(true, 0)).toBeNull();
    expect(describeOffline(true, FAILURE_THRESHOLD - 1)).toBeNull();
  });
  it('offline: a title and a reason in words', () => {
    const v = describeOffline(false, 0)!;
    expect(v.reason).toBe('offline');
    expect(v.title).toBe('You are offline');
    expect(v.detail).toMatch(/no internet connection/);
  });
  it('online but the server fails twice in a row: unreachable, a different reason', () => {
    const v = describeOffline(true, FAILURE_THRESHOLD)!;
    expect(v.reason).toBe('unreachable');
    expect(v.title).toBe('Cannot reach the server');
  });
  it('online, and our own server answered twice that it could not do the work: a third reason, its own words (UX-01)', () => {
    const v = describeOffline(true, FAILURE_THRESHOLD, 'server')!;
    expect(v.reason).toBe('server');
    expect(v.title).toBe('The server is having trouble');
    expect(v.detail).toMatch(/connection works/);
  });
  it('offline wins over failures', () => {
    expect(describeOffline(false, 5)!.reason).toBe('offline');
  });
});

describe('failure classification', () => {
  it('a network error counts, an abort does not', () => {
    expect(isNetworkFailure(new TypeError('Failed to fetch'))).toBe(true);
    expect(isNetworkFailure(new DOMException('x', 'AbortError'))).toBe(false);
    expect(isNetworkFailure(new Error('other'))).toBe(false);
  });
  it('only gateway answers count as the server being away', () => {
    expect([502, 503, 504].every(isGatewayFailure)).toBe(true);
    expect([200, 401, 404, 429, 500].some(isGatewayFailure)).toBe(false);
  });
});

describe('initOfflineBanner (DOM)', () => {
  let online = true;
  let stop: (() => void) | null = null;
  const realFetch = window.fetch;
  const host = () => document.getElementById(OFFLINE_BANNER_ID)!;

  beforeEach(() => {
    document.body.innerHTML = '<main id="m"></main>';
    online = true;
  });
  afterEach(() => {
    stop?.();
    stop = null;
    window.fetch = realFetch;
  });

  it('is a role=status region from the start, empty (so not shown) while online', () => {
    stop = initOfflineBanner({ isOnline: () => online });
    expect(host().getAttribute('role')).toBe('status');
    expect(host().childElementCount).toBe(0);
    expect(document.body.firstElementChild).toBe(host());
  });

  it('shows text, an icon and the reason when the browser goes offline, and clears when it is back', () => {
    stop = initOfflineBanner({ isOnline: () => online });
    online = false;
    window.dispatchEvent(new Event('offline'));
    expect(host().textContent).toContain('You are offline');
    expect(host().textContent).toContain('no internet connection');
    expect(host().querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    online = true;
    window.dispatchEvent(new Event('online'));
    expect(host().childElementCount).toBe(0);
  });

  it('starts visible when the page loads offline', () => {
    online = false;
    stop = initOfflineBanner({ isOnline: () => online });
    expect(host().textContent).toContain('You are offline');
  });

  it('two failed API requests while online show "Cannot reach the server"; one answer clears it', () => {
    stop = initOfflineBanner({ isOnline: () => online });
    reportApiFailure(new TypeError('Failed to fetch'));
    expect(host().childElementCount).toBe(0); // one failure is not enough
    reportApiFailure(new TypeError('Failed to fetch'));
    expect(host().textContent).toContain('Cannot reach the server');
    expect(host().querySelector('button')?.textContent).toBe('Check again');
    reportApiStatus(200);
    expect(host().childElementCount).toBe(0);
  });

  it('a 503 counts as the server being away, a 404 or 401 means it answered', () => {
    stop = initOfflineBanner({ isOnline: () => online });
    reportApiStatus(503);
    reportApiStatus(503);
    expect(host().textContent).toContain('Cannot reach the server');
    reportApiStatus(404);
    expect(host().childElementCount).toBe(0);
    reportApiStatus(502);
    reportApiStatus(401);
    reportApiStatus(504);
    expect(host().childElementCount).toBe(0); // not in a row
  });

  it('UX-01: a third-party failure (our envelope, upstream_unavailable) is an answer, never the banner', () => {
    stop = initOfflineBanner({ isOnline: () => online });
    const upstream = { success: false, error: 'feed_unavailable', code: 'upstream_unavailable' };
    for (let i = 0; i < 4; i++) reportApiStatus(502, upstream);
    expect(host().childElementCount).toBe(0);
    // ...and it even clears an earlier failure: the server answered.
    reportApiStatus(503);
    reportApiStatus(502, upstream);
    reportApiStatus(503);
    expect(host().childElementCount).toBe(0);
  });

  it('UX-01: our own envelope on a 503 says the server is having trouble; a proxy page says it cannot be reached', () => {
    stop = initOfflineBanner({ isOnline: () => online });
    const ours = { success: false, error: 'try_again_later', code: 'service_unavailable' };
    reportApiStatus(503, ours);
    reportApiStatus(503, ours);
    expect(host().textContent).toContain('The server is having trouble');
    expect(host().querySelector('button')?.textContent).toBe('Check again');
    reportApiStatus(502, null);
    expect(host().textContent).toContain('Cannot reach the server');
  });

  it('aborts and non-network errors never count', () => {
    stop = initOfflineBanner({ isOnline: () => online });
    for (let i = 0; i < 4; i++) reportApiFailure(new DOMException('x', 'AbortError'));
    for (let i = 0; i < 4; i++) reportApiFailure(new Error('parse'));
    expect(host().childElementCount).toBe(0);
  });

  it('"Check again" probes the page and clears the banner when it answers', async () => {
    const fake = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    window.fetch = fake as unknown as typeof window.fetch;
    stop = initOfflineBanner({ isOnline: () => online });
    reportApiStatus(503);
    reportApiStatus(503);
    host().querySelector('button')!.click();
    await vi.waitFor(() => expect(host().childElementCount).toBe(0));
    expect(fake).toHaveBeenCalledWith(window.location.href, { method: 'HEAD', cache: 'no-store' });
  });

  it('reports before init or after stop do nothing and never throw', () => {
    expect(() => reportApiFailure(new TypeError('x'))).not.toThrow();
    expect(() => reportApiStatus(503)).not.toThrow();
  });

  it('does not touch fetch, is idempotent and removes its DOM when stopped', () => {
    const before = window.fetch;
    stop = initOfflineBanner({ isOnline: () => online });
    expect(initOfflineBanner()).toBe(stop);
    expect(document.querySelectorAll(`#${OFFLINE_BANNER_ID}`)).toHaveLength(1);
    stop();
    stop = null;
    expect(document.getElementById(OFFLINE_BANNER_ID)).toBeNull();
    expect(window.fetch).toBe(before);
  });
});

describe('every page entry that boots the theme also boots the banner', () => {
  const src = resolve(__dirname, '../src');
  const entries = [join(src, 'main.ts'), ...readdirSync(join(src, 'pages')).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => join(src, 'pages', f))];
  // The editor says it in its own, more specific banner ("your changes are kept on this page").
  const OWN_BANNER = new Set(['trip-edit.ts']);

  it('finds the entries that call initTheme()', () => {
    const themed = entries.filter((f) => /\binitTheme\(\)/.test(readFileSync(f, 'utf8')));
    expect(themed.map((f) => f.split('/').pop()).sort()).toEqual(['accountDeleted.ts', 'dashboard.ts', 'main.ts', 'privacy.ts', 'profile.ts', 'recover.ts', 'trip-edit.ts', 'tripDetail.ts']);
  });

  it.each(entries.map((f) => [f.split('/').pop()!, f]))('%s', (name, file) => {
    const text = readFileSync(file, 'utf8');
    if (!/\binitTheme\(\)/.test(text)) return;
    if (OWN_BANNER.has(name)) {
      expect(text).not.toContain('initOfflineBanner');
      return;
    }
    expect(text).toMatch(/initOfflineBanner\(\);/);
  });

  it('every HTML page loads main.ts or one of those entries', () => {
    const html = readdirSync(resolve(__dirname, '..')).filter((f) => f.endsWith('.html'));
    for (const f of html) {
      const text = readFileSync(resolve(__dirname, '..', f), 'utf8');
      expect(text, f).toMatch(/src="\/src\/(main|pages\/(accountDeleted|dashboard|privacy|profile|recover|trip-edit|tripDetail))\.ts"/);
    }
  });
});
