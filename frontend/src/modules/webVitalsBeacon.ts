/**
 * Field Web Vitals beacon (docs/practices/web-vitals-budgets.md, "Baliza de Web Vitals de campo"): a sample of real page
 * loads reports LCP, CLS, INP, FCP and TTFB to POST /api/web-vitals, so the owner learns how fast the pages are on the
 * phones people use, next to the lab budgets that CI measures on an emulated one.
 *
 * Off by default, twice: this module is loaded only when the build sets VITE_WEB_VITALS_BEACON (clientErrors.ts imports it
 * lazily, so a build without the flag carries none of it), and the backend answers 404 unless WEB_VITALS_BEACON_ENABLED.
 *
 * What it sends, once per sampled page load, when the page is hidden: the page KIND from a fixed list (never the path, the
 * query or the hash), the navigation type and five rounded numbers. No cookie, no token, no user agent, no screen size, no
 * connection type, no id. Same good-citizen rules as the error reporter: not in development or in a build with no backend,
 * not for visitors who opt out (Do Not Track, Global Privacy Control, the error reports switch or
 * `localStorage['travelmap.webVitals'] = 'off'`), never throws and never retries.
 *
 * The observers are written here (PerformanceObserver), because the web-vitals package is not in any lockfile. The
 * definitions follow Core Web Vitals: LCP is the last candidate before the first input, CLS the largest session window
 * (gaps under 1 s, at most 5 s), INP the longest interaction (exact for fewer than 50 interactions, which is almost
 * every page load here).
 */
import { isOptedOut, reportingEndpoint, sendReport } from '@/modules/clientErrors';

export const OPT_OUT_KEY = 'travelmap.webVitals';
/** "true" (and the other yes words) samples this share of page loads. */
export const DEFAULT_RATE = 0.1;

/** Kept equal to WEB_VITALS_PAGES in backend/src/routes/web-vitals.ts (a test compares them). */
export const PAGE_KINDS = ['landing', 'dashboard', 'trip', 'trip-edit', 'profile', 'city', 'account', 'other'] as const;
export type PageKind = (typeof PAGE_KINDS)[number];
export const NAV_TYPES = ['navigate', 'reload', 'back-forward', 'prerender', 'other'] as const;
export type NavType = (typeof NAV_TYPES)[number];

const CITY_PAGES = new Set(['tokyo', 'tokyo2', 'kyoto', 'osaka', 'hakone', 'nagoya', 'naoshima', 'takayama']);
const ACCOUNT_PAGES = new Set(['recover', 'privacy', 'account-deleted']);

/**
 * The share of page loads to sample: 0 (off) unless the flag says yes (true, 1, on, yes: 10 %) or gives a share with a
 * decimal point between 0 and 1 (0.25 is a quarter, 1.0 is every page load).
 */
export function sampleRateOf(flag: string | undefined): number {
  const f = (flag ?? '').trim().toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(f)) return DEFAULT_RATE;
  if (/^(0\.\d+|1\.0+|\.\d+)$/.test(f)) return Math.min(1, Number(f));
  return 0;
}

/** The kind of page, from the file name only; anything unknown is "other". */
export function pageKindOf(pathname: string): PageKind {
  const last = (pathname.split('/').pop() ?? '').replace(/\.html$/, '');
  if (last === '' || last === 'index') return 'landing';
  if (last === 'dashboard' || last === 'trip' || last === 'trip-edit' || last === 'profile') return last;
  if (CITY_PAGES.has(last)) return 'city';
  if (ACCOUNT_PAGES.has(last)) return 'account';
  return 'other';
}

export function navTypeOf(type: string | undefined): NavType {
  if (type === 'back_forward') return 'back-forward';
  return type === 'navigate' || type === 'reload' || type === 'prerender' ? type : 'other';
}

export interface Snapshot { lcp: number | null; cls: number | null; inp: number | null; fcp: number | null; ttfb: number | null }

/** The entry handlers and the running values, free of `window` (tests feed it entries). */
export function createCollector() {
  let lcp: number | null = null;
  let lcpFrozen = false;
  let fcp: number | null = null;
  let ttfb: number | null = null;
  let clsMax = 0;
  let clsSeen = false;
  let cur = 0;
  let first = 0;
  let last = 0;
  const interactions = new Map<number, number>();
  return {
    /** The first input ends LCP: later candidates are not the load's largest paint. */
    input(): void { lcpFrozen = true; },
    lcp(startTime: number): void { if (!lcpFrozen) lcp = startTime; },
    fcp(startTime: number): void { fcp = startTime; },
    ttfb(responseStart: number): void { if (responseStart > 0) ttfb = responseStart; },
    shift(startTime: number, value: number, hadRecentInput: boolean): void {
      clsSeen = true;
      if (hadRecentInput) return;
      if (cur > 0 && (startTime - last >= 1000 || startTime - first >= 5000)) cur = 0;
      if (cur === 0) first = startTime;
      cur += value;
      last = startTime;
      clsMax = Math.max(clsMax, cur);
    },
    interaction(id: number, duration: number): void {
      if (id > 0) interactions.set(id, Math.max(interactions.get(id) ?? 0, duration));
    },
    /** `clsSupported`: the engine reports layout shifts, so no shift at all is a real 0, not a missing value. */
    snapshot(clsSupported = clsSeen): Snapshot {
      return {
        lcp,
        cls: clsSupported || clsSeen ? clsMax : null,
        inp: interactions.size ? Math.max(...interactions.values()) : null,
        fcp,
        ttfb,
      };
    },
  };
}

const MAX_MS = 60_000;
const msOrNull = (v: number | null): number | null => (v === null || !Number.isFinite(v) || v < 0 || v > MAX_MS ? null : Math.round(v));

/** The body the backend's closed schema accepts, or null when nothing was measured (then nothing is sent). */
export function buildPayload(s: Snapshot, page: PageKind, nav: NavType): string | null {
  const body: Record<string, string | number> = { page, nav };
  for (const k of ['lcp', 'fcp', 'ttfb', 'inp'] as const) {
    const v = msOrNull(s[k]);
    if (v !== null) body[k] = v;
  }
  if (s.cls !== null && Number.isFinite(s.cls) && s.cls >= 0 && s.cls <= 10) body['cls'] = Math.round(s.cls * 10000) / 10000;
  return Object.keys(body).length > 2 ? JSON.stringify(body) : null;
}

export interface BeaconDeps {
  rate: number;
  random: () => number;
  endpoint: string | null;
  optedOut: () => boolean;
}

/** Whether this page load reports at all: a backend, not opted out, and inside the sample. */
export function shouldSample(d: BeaconDeps): boolean {
  if (!d.endpoint || d.rate <= 0 || d.optedOut()) return false;
  return d.random() < d.rate;
}

/** `reportingEndpoint` gives .../client-errors; the beacon posts next to it. */
export function beaconEndpoint(apiUrl: unknown, dev: boolean): string | null {
  const e = reportingEndpoint(apiUrl, dev);
  return e ? e.replace(/\/client-errors$/, '/web-vitals') : null;
}

let installed = false;

/** Install the observers once per page load (a second call is a no-op). Returns true when this load is sampled. */
export function installWebVitalsBeacon(flag: string | undefined, win: Window = window): boolean {
  if (installed) return false;
  installed = true;
  try {
    const own = (): boolean => {
      try {
        return win.localStorage.getItem(OPT_OUT_KEY) === 'off';
      } catch {
        return false;
      }
    };
    const endpoint = beaconEndpoint(import.meta.env.VITE_API_URL, import.meta.env.DEV);
    if (!shouldSample({ rate: sampleRateOf(flag), random: Math.random, endpoint, optedOut: () => isOptedOut(win) || own() })) return false;
    const PO = (win as Window & { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver;
    if (typeof PO === 'undefined') return false;

    const c = createCollector();
    const supported = PO.supportedEntryTypes ?? [];
    const observe = (type: string, cb: (e: PerformanceEntry) => void, extra: Record<string, unknown> = {}): void => {
      if (!supported.includes(type)) return;
      try {
        new PO((list) => list.getEntries().forEach(cb)).observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
      } catch {
        // An engine that lists the type but refuses the options: that metric stays out.
      }
    };
    observe('largest-contentful-paint', (e) => c.lcp(e.startTime));
    observe('paint', (e) => { if (e.name === 'first-contentful-paint') c.fcp(e.startTime); });
    observe('layout-shift', (e) => {
      const s = e as PerformanceEntry & { value: number; hadRecentInput: boolean };
      c.shift(s.startTime, s.value, s.hadRecentInput);
    });
    observe('event', (e) => {
      const ev = e as PerformanceEntry & { interactionId?: number };
      if (ev.interactionId) c.interaction(ev.interactionId, ev.duration);
    }, { durationThreshold: 16 });
    const navEntry = win.performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (navEntry) c.ttfb(navEntry.responseStart);
    for (const type of ['keydown', 'pointerdown']) win.addEventListener(type, () => c.input(), { once: true, capture: true, passive: true });

    let sent = false;
    const flush = (): void => {
      if (sent) return;
      sent = true;
      const body = buildPayload(c.snapshot(supported.includes('layout-shift')), pageKindOf(win.location.pathname), navTypeOf(navEntry?.type));
      if (body && endpoint) sendReport(endpoint, body);
    };
    win.document.addEventListener('visibilitychange', () => { if (win.document.visibilityState === 'hidden') flush(); });
    win.addEventListener('pagehide', flush);
    return true;
  } catch {
    return false;
  }
}

/** Tests only: allow a second install in the same module instance. */
export function __resetWebVitalsBeaconForTests(): void {
  installed = false;
}
