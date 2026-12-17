// Field Web Vitals beacon (docs/practices/web-vitals-budgets.md, "Baliza de Web Vitals de campo"): off unless the build sets
// VITE_WEB_VITALS_BEACON, sampled, the page kind instead of the address, the closed body the backend accepts, the Core Web
// Vitals definitions, sent once when the page is hidden, and the build wiring (lazy chunk, deploy switches).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_RATE, NAV_TYPES, OPT_OUT_KEY, PAGE_KINDS, __resetWebVitalsBeaconForTests, beaconEndpoint, buildPayload, createCollector,
  installWebVitalsBeacon, navTypeOf, pageKindOf, sampleRateOf, shouldSample,
} from '@/modules/webVitalsBeacon';
import { OPTIONAL_ENV } from '../build/optionalEnv';

const ROOT = resolve(__dirname, '../..');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');

describe('the switch and the sample', () => {
  it('is off unless the flag says yes (10 %) or gives a share between 0 and 1', () => {
    for (const off of [undefined, '', 'false', 'off', 'no', '0', '0.0', '2', '-0.5', 'abc', '1e3', '50%']) expect(sampleRateOf(off), String(off)).toBe(0);
    for (const yes of ['true', ' TRUE ', '1', 'on', 'yes']) expect(sampleRateOf(yes), yes).toBe(DEFAULT_RATE);
    expect(DEFAULT_RATE).toBe(0.1);
    expect(sampleRateOf('0.25')).toBe(0.25);
    expect(sampleRateOf('.5')).toBe(0.5);
    expect(sampleRateOf('1.0')).toBe(1);
  });

  it('samples only with a backend, a rate and no opt-out, and then by the dice', () => {
    const base = { rate: 0.1, random: () => 0.05, endpoint: 'https://x/api/web-vitals', optedOut: () => false };
    expect(shouldSample(base)).toBe(true);
    expect(shouldSample({ ...base, random: () => 0.1 })).toBe(false);
    expect(shouldSample({ ...base, endpoint: null })).toBe(false);
    expect(shouldSample({ ...base, rate: 0 })).toBe(false);
    expect(shouldSample({ ...base, optedOut: () => true })).toBe(false);
  });

  it('posts next to the error reports, never in development or without a backend', () => {
    expect(beaconEndpoint('https://box.ts.net/api', false)).toBe('https://box.ts.net/api/web-vitals');
    expect(beaconEndpoint('https://box.ts.net/api', true)).toBeNull();
    expect(beaconEndpoint('', false)).toBeNull();
  });
});

describe('what identifies the page: its kind, never its address', () => {
  it.each([
    ['/', 'landing'], ['/tplan/', 'landing'], ['/tplan/index.html', 'landing'], ['/dashboard.html', 'dashboard'],
    ['/tplan/trip.html', 'trip'], ['/trip-edit.html', 'trip-edit'], ['/profile.html', 'profile'], ['/tplan/kyoto.html', 'city'],
    ['/tokyo2.html', 'city'], ['/recover.html', 'account'], ['/privacy.html', 'account'], ['/s/abcdef', 'other'], ['/dev/styleguide.html', 'other'],
  ])('%s is %s', (path, kind) => expect(pageKindOf(path)).toBe(kind));

  it('navigation types map to the closed list', () => {
    expect(navTypeOf('back_forward')).toBe('back-forward');
    expect(navTypeOf('navigate')).toBe('navigate');
    expect(navTypeOf('reload')).toBe('reload');
    expect(navTypeOf('prerender')).toBe('prerender');
    expect(navTypeOf(undefined)).toBe('other');
  });

  it('the closed lists are the backend ones (backend/src/routes/web-vitals.ts)', () => {
    const src = read('backend/src/routes/web-vitals.ts');
    const list = (name: string) => JSON.parse(src.match(new RegExp(`${name} = (\\[[^\\]]*\\])`))![1]!.replace(/'/g, '"')) as string[];
    expect([...PAGE_KINDS]).toEqual(list('WEB_VITALS_PAGES'));
    expect([...NAV_TYPES]).toEqual(list('WEB_VITALS_NAV'));
  });
});

describe('the collector follows the Core Web Vitals definitions', () => {
  it('LCP is the last candidate before the first input', () => {
    const c = createCollector();
    c.lcp(800);
    c.lcp(1900);
    c.input();
    c.lcp(4000);
    expect(c.snapshot(true).lcp).toBe(1900);
  });

  it('CLS is the largest session window and ignores shifts right after input', () => {
    const c = createCollector();
    c.shift(100, 0.05, false);
    c.shift(300, 0.05, false);
    c.shift(2000, 0.08, false);
    c.shift(2100, 0.5, true);
    expect(c.snapshot(true).cls).toBeCloseTo(0.1, 6);
    expect(createCollector().snapshot(true).cls).toBe(0); // the engine reports shifts and there were none
    expect(createCollector().snapshot(false).cls).toBeNull(); // the engine does not report shifts
  });

  it('INP is the longest interaction, null without one', () => {
    const c = createCollector();
    expect(c.snapshot(true).inp).toBeNull();
    c.interaction(3, 40);
    c.interaction(3, 120);
    c.interaction(4, 88);
    c.interaction(0, 900); // not an interaction
    expect(c.snapshot(true).inp).toBe(120);
  });
});

describe('the body', () => {
  const full = { lcp: 2140.4, cls: 0.04231, inp: 96, fcp: 900.2, ttfb: 120 };

  it('holds the page kind, the navigation type and the rounded numbers, nothing else', () => {
    expect(JSON.parse(buildPayload(full, 'trip', 'navigate')!)).toEqual({ page: 'trip', nav: 'navigate', lcp: 2140, fcp: 900, ttfb: 120, inp: 96, cls: 0.0423 });
  });

  it('leaves out what was not measured or is out of range, and sends nothing when nothing is left', () => {
    expect(JSON.parse(buildPayload({ ...full, lcp: null, inp: 90000, cls: Number.NaN }, 'city', 'reload')!)).toEqual({ page: 'city', nav: 'reload', fcp: 900, ttfb: 120 });
    expect(buildPayload({ lcp: null, cls: null, inp: null, fcp: null, ttfb: null }, 'landing', 'navigate')).toBeNull();
  });
});

describe('installWebVitalsBeacon', () => {
  type Cb = (list: { getEntries: () => PerformanceEntry[] }) => void;
  let observers: Array<{ type: string; cb: Cb }>;
  let docListeners: Record<string, () => void>;
  let winListeners: Record<string, () => void>;
  let visibility: 'visible' | 'hidden';
  let store: Record<string, string>;
  const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));

  function fakeWindow(pathname = '/tplan/trip.html'): Window {
    class PO {
      static supportedEntryTypes = ['largest-contentful-paint', 'paint', 'layout-shift', 'event', 'navigation'];
      constructor(private cb: Cb) {}
      observe(o: { type: string }): void { observers.push({ type: o.type, cb: this.cb }); }
    }
    return {
      PerformanceObserver: PO,
      performance: { getEntriesByType: () => [{ responseStart: 150, type: 'navigate' }] },
      location: { pathname, search: '?tripId=11', hash: '#city/3' },
      navigator: { doNotTrack: null },
      localStorage: { getItem: (k: string) => store[k] ?? null },
      document: { get visibilityState() { return visibility; }, addEventListener: (t: string, f: () => void) => { docListeners[t] = f; } },
      addEventListener: (t: string, f: () => void) => { winListeners[t] = f; },
    } as unknown as Window;
  }
  const emit = (type: string, entry: Record<string, unknown>) => {
    for (const o of observers.filter((x) => x.type === type)) o.cb({ getEntries: () => [entry as unknown as PerformanceEntry] });
  };

  beforeEach(() => {
    observers = [];
    docListeners = {};
    winListeners = {};
    visibility = 'visible';
    store = {};
    fetchSpy.mockClear();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_API_URL', 'https://box.ts.net/api');
    __resetWebVitalsBeaconForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('a sampled load sends one closed body when the page is hidden, without the address, cookies or a referrer', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.01);
    const win = fakeWindow();
    expect(installWebVitalsBeacon('true', win)).toBe(true);
    emit('paint', { name: 'first-contentful-paint', startTime: 700 });
    emit('largest-contentful-paint', { startTime: 1800 });
    emit('layout-shift', { startTime: 900, value: 0.02, hadRecentInput: false });
    emit('event', { interactionId: 5, duration: 72 });
    expect(fetchSpy).not.toHaveBeenCalled();
    visibility = 'hidden';
    docListeners['visibilitychange']!();
    winListeners['pagehide']!(); // the second signal does not send twice
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://box.ts.net/api/web-vitals');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true });
    expect(JSON.parse(init.body as string)).toEqual({ page: 'trip', nav: 'navigate', lcp: 1800, fcp: 700, ttfb: 150, inp: 72, cls: 0.02 });
    expect(String(init.body)).not.toMatch(/tripId|city\/3|trip\.html/);
  });

  it('outside the sample, opted out or without a backend, nothing is observed or sent', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(installWebVitalsBeacon('true', fakeWindow())).toBe(false);

    __resetWebVitalsBeaconForTests();
    vi.spyOn(Math, 'random').mockReturnValue(0.01);
    store[OPT_OUT_KEY] = 'off';
    expect(installWebVitalsBeacon('true', fakeWindow())).toBe(false);

    __resetWebVitalsBeaconForTests();
    store = { 'travelmap.errorReports': 'off' };
    expect(installWebVitalsBeacon('true', fakeWindow())).toBe(false);

    __resetWebVitalsBeaconForTests();
    store = {};
    vi.stubEnv('DEV', true);
    expect(installWebVitalsBeacon('true', fakeWindow())).toBe(false);

    __resetWebVitalsBeaconForTests();
    vi.stubEnv('DEV', false);
    expect(installWebVitalsBeacon('false', fakeWindow())).toBe(false);
    expect(observers).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('the build wiring', () => {
  it('is a declared optional switch, loaded lazily by the error reporter and only when the build sets it', () => {
    expect(OPTIONAL_ENV).toContain('VITE_WEB_VITALS_BEACON');
    const src = read('frontend/src/modules/clientErrors.ts');
    expect(src).toMatch(/if \(beacon && beacon !== 'false'\) void import\('@\/modules\/webVitalsBeacon'\)/);
    // No static import anywhere: a build without the flag carries none of the beacon.
    const statics = execSync(`grep -rlE "^import .*webVitalsBeacon" ${resolve(ROOT, 'frontend/src')} || true`, { encoding: 'utf8' }).trim();
    expect(statics).toBe('');
  });

  it('the self-hosted deploy passes both switches, off by default', () => {
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_WEB_VITALS_BEACON=/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_WEB_VITALS_BEACON=${VITE_WEB_VITALS_BEACON}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_WEB_VITALS_BEACON: ${WEB_VITALS_BEACON:-false}');
    expect(read('deploy/selfhost/docker-compose.prod.yml')).toContain('WEB_VITALS_BEACON_ENABLED: ${WEB_VITALS_BEACON_ENABLED:-false}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^WEB_VITALS_BEACON=false$/m);
    expect(read('deploy/selfhost/.env.example')).toMatch(/^# WEB_VITALS_BEACON_ENABLED=false$/m);
  });
});
