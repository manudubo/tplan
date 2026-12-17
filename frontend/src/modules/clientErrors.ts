/**
 * Browser error reporter (CLIENTERR-01): sends uncaught errors (`window.onerror`) and unhandled promise
 * rejections to POST /api/client-errors so the owner can see a broken page without asking anyone to open the
 * console.
 *
 * What it sends: the kind, a short message, a truncated stack and the page PATH. Nothing else: no query string
 * or hash (they can hold an OIDC code or a share slug), no cookie, no token, no user agent, no user id. The
 * request is made with `credentials: 'omit'` and no Authorization header, so even a bug cannot attach them,
 * and the backend scrubs and clips the text again (it never trusts this file).
 *
 * Good citizen rules (each pinned by tests/client-errors.test.ts):
 *  - at most MAX_PER_PAGE_LOAD reports per page load, and the same error is sent once;
 *  - never while the browser says it is offline;
 *  - off for visitors who opt out: Do Not Track, Global Privacy Control, or
 *    `localStorage['travelmap.errorReports'] = 'off'` (a one-line opt-out for anyone, no UI needed);
 *  - off in development and in builds with no backend (VITE_API_URL unset: the demo-only build);
 *  - the reporter's own failures are swallowed and never reported (no loops), and it never throws.
 * The service worker does not touch this request (it only handles GET) and the CSP already allows the API
 * origin in connect-src.
 */
import { resolveConfigUrl } from '@/config/configUrl';

export const MAX_PER_PAGE_LOAD = 5;
export const MAX_MESSAGE = 300;
export const MAX_STACK = 2000;
export const OPT_OUT_KEY = 'travelmap.errorReports';

export type ErrorKind = 'error' | 'unhandledrejection';

export interface ErrorReport {
  kind: ErrorKind;
  message: string;
  stack?: string;
  path: string;
}

/** `https://box.ts.net/api/client-errors`, or null when this build has no backend to report to. */
export function reportingEndpoint(raw: unknown, dev = false): string | null {
  if (dev || typeof raw !== 'string' || raw.trim() === '') return null;
  return `${resolveConfigUrl(raw).replace(/\/+$/, '')}/client-errors`;
}

/** DNT, GPC or the explicit local switch. Storage may throw (private mode): then only DNT/GPC count. */
export function isOptedOut(win: Pick<Window, 'navigator' | 'localStorage'>): boolean {
  const nav = win.navigator as Navigator & { globalPrivacyControl?: boolean; msDoNotTrack?: string };
  if (nav.doNotTrack === '1' || nav.msDoNotTrack === '1' || nav.globalPrivacyControl === true) return true;
  try {
    return win.localStorage.getItem(OPT_OUT_KEY) === 'off';
  } catch {
    return false;
  }
}

/** Cuts `?query` and `#fragment` from URLs inside text, keeping the `:line:col` of a stack frame. */
export function stripUrlTails(text: string): string {
  return text.replace(/[?#][^\s)'"]*?((?::\d+){0,2})(?=[\s)'"]|$)/g, '$1');
}

function clip(text: string, max: number): string {
  return stripUrlTails(text.slice(0, max * 3)).slice(0, max);
}

/** Page path only: never the search or the hash. */
export function pagePath(loc: Pick<Location, 'pathname'>): string {
  return loc.pathname.startsWith('/') ? loc.pathname.slice(0, 200) : '/';
}

/** Two reports are "the same error" when kind, message and the first stack frame match. */
export function signatureOf(report: Pick<ErrorReport, 'kind' | 'message' | 'stack'>): string {
  const firstFrame = report.stack?.split('\n').find((l) => /^\s*at\s/.test(l) || l.includes('@')) ?? '';
  return `${report.kind}|${report.message}|${firstFrame.trim()}`;
}

export interface ReporterDeps {
  endpoint: string | null;
  online: () => boolean;
  optedOut: () => boolean;
  path: () => string;
  send: (endpoint: string, body: string) => void;
  max?: number;
}

/** The decision logic, free of `window`: returns true when a report was handed to `send`. */
export function createReporter(deps: ReporterDeps) {
  const seen = new Set<string>();
  const max = deps.max ?? MAX_PER_PAGE_LOAD;
  let sent = 0;
  let busy = false;

  return {
    report(kind: ErrorKind, rawMessage: string, rawStack?: string): boolean {
      if (busy) return false; // an error raised while reporting is not reported
      busy = true;
      try {
        if (!deps.endpoint || sent >= max) return false;
        if (!deps.online() || deps.optedOut()) return false;
        const message = clip(rawMessage || 'unknown error', MAX_MESSAGE);
        const stack = rawStack ? clip(rawStack, MAX_STACK) : undefined;
        const report: ErrorReport = { kind, message, path: deps.path(), ...(stack ? { stack } : {}) };
        const sig = signatureOf(report);
        if (seen.has(sig)) return false;
        seen.add(sig);
        sent++;
        deps.send(deps.endpoint, JSON.stringify(report));
        return true;
      } catch {
        return false;
      } finally {
        busy = false;
      }
    },
  };
}

/** fetch with no credentials, no referrer, no cache; every failure swallowed. */
export function sendReport(endpoint: string, body: string, doFetch: typeof fetch = fetch): void {
  try {
    void doFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      mode: 'cors',
    }).catch(() => {});
  } catch {
    // Never throw from an error handler.
  }
}

/** Known noise: expected API failures already handled elsewhere, and opaque cross-origin script errors. */
function isIgnorable(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null) return false;
  return (reason as { name?: unknown }).name === 'ApiError';
}

/** Browser wording of a dynamic `import()` that could not fetch its chunk (Chromium, Firefox, WebKit). */
const DYNAMIC_IMPORT_FAILURE =
  /importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module/i;

/**
 * A dynamic import cut off because the user is leaving the page: WebKit (and sometimes Chromium) aborts the
 * in-flight chunk request on navigation and rejects the import. That is not a bug anyone can act on. Only
 * while the page is unloading or hidden: a failed chunk load on a page that stays alive is a real fault
 * (stale deploy, offline) and is still reported.
 */
export function isNavigationAbortedImport(reason: unknown, leaving: boolean): boolean {
  if (!leaving || !(reason instanceof Error)) return false;
  return DYNAMIC_IMPORT_FAILURE.test(reason.message);
}

/** How long a failed chunk import waits before it is reported, so a navigation that caused it can end the page first. */
const IMPORT_FAILURE_GRACE_MS = 1000;

let installed = false;

/**
 * Install the two listeners once per page load. Safe to call from every entry point (a second call is a no-op).
 * Returns a function that removes them again (tests; production never uninstalls).
 */
export function installClientErrorReporter(win: Window = window): () => void {
  if (installed) return () => {};
  installed = true;
  // Field Web Vitals (docs/practices/web-vitals-budgets.md): only in a build with VITE_WEB_VITALS_BEACON, as a lazy chunk, so a
  // build without the flag carries none of it (vite.config.ts defines the unset switch as undefined and the branch folds away).
  const beacon = import.meta.env.VITE_WEB_VITALS_BEACON as string | undefined;
  if (beacon && beacon !== 'false') void import('@/modules/webVitalsBeacon').then((m) => m.installWebVitalsBeacon(beacon, win)).catch(() => {});

  const reporter = createReporter({
    endpoint: reportingEndpoint(import.meta.env.VITE_API_URL, import.meta.env.DEV),
    online: () => win.navigator.onLine !== false,
    optedOut: () => isOptedOut(win),
    path: () => pagePath(win.location),
    send: (endpoint, body) => sendReport(endpoint, body),
  });

  const onError = (event: ErrorEvent): void => {
    // "Script error." is what a cross-origin script (an extension, a CDN) becomes: nothing to act on.
    // A ResizeObserver that changed layout it also watches: the browser says so once, nothing is broken and there is no stack.
    if (/^ResizeObserver loop (completed with undelivered notifications|limit exceeded)/.test(event.message)) return;
    if (event.message === 'Script error.' || (event.filename && !event.filename.startsWith(win.location.origin))) return;
    const err: unknown = event.error;
    reporter.report('error', event.message || (err instanceof Error ? err.message : ''), err instanceof Error ? err.stack : undefined);
  };

  // `pagehide` fires on every unload (also bfcache); `pageshow` clears it if the page is restored.
  let unloading = false;
  const onPageHide = (): void => {
    unloading = true;
  };
  const onPageShow = (): void => {
    unloading = false;
  };
  const leaving = (): boolean => unloading || win.document.visibilityState === 'hidden';

  const onRejection = (event: PromiseRejectionEvent): void => {
    const reason: unknown = event.reason;
    if (isIgnorable(reason) || isNavigationAbortedImport(reason, leaving())) return;
    // WebKit rejects the import BEFORE it fires `pagehide` or hides the page, so `leaving()` is still false here. Give the
    // unload a moment: a page that is going away never runs this timer (nothing is reported), one that stays reports.
    if (reason instanceof Error && DYNAMIC_IMPORT_FAILURE.test(reason.message)) {
      win.setTimeout(() => {
        if (!leaving()) reporter.report('unhandledrejection', reason.message, reason.stack);
      }, IMPORT_FAILURE_GRACE_MS);
      return;
    }
    if (reason instanceof Error) reporter.report('unhandledrejection', reason.message, reason.stack);
    else if (typeof reason === 'string') reporter.report('unhandledrejection', reason);
    else reporter.report('unhandledrejection', 'non-error rejection');
  };

  win.addEventListener('error', onError);
  win.addEventListener('unhandledrejection', onRejection);
  win.addEventListener('pagehide', onPageHide);
  win.addEventListener('pageshow', onPageShow);
  return () => {
    win.removeEventListener('pagehide', onPageHide);
    win.removeEventListener('pageshow', onPageShow);
    win.removeEventListener('error', onError);
    win.removeEventListener('unhandledrejection', onRejection);
    installed = false;
  };
}

/** Test hook: allow installClientErrorReporter to run again. Never called by production code. */
export function __resetClientErrorReporterForTests(): void {
  installed = false;
}
