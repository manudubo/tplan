/**
 * OFFLINE-01: a small banner that says, in words and with the reason, when the page cannot reach the network.
 * Every page entry that runs `initTheme()` also runs `initOfflineBanner()` (pinned by tests/offline-banner.test.ts);
 * the trip editor has its own, more specific offline banner and does not use this one.
 *
 * Two inputs:
 *  - `navigator.onLine` and the `online` / `offline` events: the device has no connection ("offline");
 *  - failed requests of the app's API client (api/client.ts reports every outcome through `reportApiStatus` /
 *    `reportApiFailure`) while the browser says it is online, twice in a row. Two causes, two sentences (UX-01):
 *    a network error or a 502/503/504 without our JSON envelope (a proxy page: the app is not there) is
 *    "unreachable"; a 502/503/504 that our server wrote itself is "server" (it answered, but could not do the work).
 *    A failure the server blames on a third-party service (`code: upstream_unavailable`: Nominatim, Google News) is
 *    not the app failing: it counts as an answer, and the screen that asked says which service did not answer.
 *    Third-party widgets (weather, news, tiles) never report: an ad blocker or a slow feed must not read as
 *    "you are offline". One answer from the API, or the `online` event, clears it. Nothing patches `fetch`.
 *
 * One message per cause (UX-14): a page that shows its own, fuller offline state (the auth-gated pages: "You're
 * offline" with the trips saved on this device) calls `setPageShowsOffline(true)`, and the banner then stays empty
 * for the "offline" reason; it still speaks for the other reasons, which the page's state does not cover.
 *
 * Accessible: one `role="status"` region that exists from the start and is only filled or emptied (a region whose own
 * `hidden` flips is announced unreliably); state is carried by an icon, a title and a sentence, never by colour.
 * Square corners and tokens come from main.css (`.offline-banner`).
 */

import { locale, t } from '@/i18n';
import { scheduleServiceWorker } from '@/modules/swRegister';
import { initStoragePersist } from '@/modules/storagePersist';
import { isInAppBrowser } from '@/modules/inAppBrowser';

export const OFFLINE_BANNER_ID = 'offline-banner';
/** Failed own-server requests in a row before "unreachable" is shown. */
export const FAILURE_THRESHOLD = 2;
/** `code` of an error envelope that blames a third-party service, not this app (backend/src/routes/geocode.ts). */
export const UPSTREAM_UNAVAILABLE = 'upstream_unavailable';

export type OfflineReason = 'offline' | 'unreachable' | 'server';
/** Why the last own-server request failed: no answer from the app, or an answer that says it could not do the work. */
export type FailureCause = 'unreachable' | 'server';

export interface OfflineView {
  reason: OfflineReason;
  title: string;
  detail: string;
}

/** The words for the current state, or null when everything is fine. Pure. */
export function describeOffline(online: boolean, failures: number, cause: FailureCause = 'unreachable'): OfflineView | null {
  if (!online) {
    return {
      reason: 'offline',
      title: t('offline.offline.title'),
      detail: t('offline.offline.detail'),
    };
  }
  if (failures >= FAILURE_THRESHOLD && cause === 'server') {
    return {
      reason: 'server',
      title: t('offline.server.title'),
      detail: t('offline.server.detail'),
    };
  }
  if (failures >= FAILURE_THRESHOLD) {
    return {
      reason: 'unreachable',
      title: t('offline.unreachable.title'),
      detail: t('offline.unreachable.detail'),
    };
  }
  return null;
}

/** Network failure of fetch() (a TypeError), not an abort. */
export function isNetworkFailure(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return false;
  return err instanceof TypeError;
}

/** A gateway answer that means "the server behind is not there". */
export function isGatewayFailure(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function icon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  // A cloud with a slash through it.
  for (const d of ['M17.5 19a4.5 4.5 0 100-9h-1.3A6 6 0 004.5 12.5', 'M3 3l18 18']) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

export interface OfflineBannerOptions {
  /** Injectable for tests. */
  isOnline?: () => boolean;
}

let active: (() => void) | null = null;
/** True while the page shows its own offline state (see setPageShowsOffline). */
let pageShowsOffline = false;
/** Re-render of the running banner, for a change that is not an event it listens to. */
let rerender: (() => void) | null = null;

/**
 * The page shows (true) or stopped showing (false) its own offline state, which says "You're offline" and lists what
 * works: the banner leaves the "offline" reason to it, so the same cause is said once on the screen (UX-14).
 */
export function setPageShowsOffline(shown: boolean): void {
  if (pageShowsOffline === shown) return;
  pageShowsOffline = shown;
  rerender?.();
}
/** Set by initOfflineBanner while it runs; the API client reports through the two functions below. */
let sink: { ok: () => void; failed: (cause: FailureCause) => void } | null = null;

/** The error body our backend writes (`{ success: false, error, code? }`); null for a proxy page or an empty body. */
export interface ApiErrorEnvelope {
  success?: unknown;
  code?: unknown;
}

/**
 * The API answered with `status`. Any answer counts as "reachable" unless it is a gateway failure (502/503/504).
 * `envelope` is the parsed error body: with our envelope the server itself answered (cause `server`), and with
 * `code: upstream_unavailable` it only says a third-party service failed, which is not this app being down.
 */
export function reportApiStatus(status: number, envelope: ApiErrorEnvelope | null = null): void {
  if (!sink) return;
  if (!isGatewayFailure(status) || envelope?.code === UPSTREAM_UNAVAILABLE) { sink.ok(); return; }
  sink.failed(envelope?.success === false ? 'server' : 'unreachable');
}

/** A request of the API client threw: only a network failure (not an abort) counts. */
export function reportApiFailure(err: unknown): void {
  if (sink && isNetworkFailure(err)) sink.failed('unreachable');
}

/**
 * Mount the banner host and start listening. Idempotent: a second call returns the same stop function. Returns a
 * function that removes the listeners and the host (tests).
 */
export function initOfflineBanner(opts: OfflineBannerOptions = {}): () => void {
  if (active) return active;
  const isOnline = opts.isOnline ?? (() => navigator.onLine !== false);

  // Every page runs this, so it is the one place that guarantees the offline worker and storage persistence
  // (both deferred, both silent on failure) without touching each page entry.
  scheduleServiceWorker();
  initStoragePersist();
  // Inside another app's browser (Instagram, Facebook...): an informative, dismissible notice. Loaded only there.
  if (isInAppBrowser()) void import('@/modules/inAppBanner').then((m) => { m.initInAppBanner(); }).catch(() => undefined);

  let failures = 0;
  let cause: FailureCause = 'unreachable';
  const host = document.createElement('div');
  host.id = OFFLINE_BANNER_ID;
  host.className = 'offline-banner';
  host.setAttribute('role', 'status');
  host.lang = locale(); // pages not yet translated keep lang="en" on <html>; the banner speaks its own language
  document.body.prepend(host);

  let shown: OfflineReason | null = null;
  function render(): void {
    const described = describeOffline(isOnline(), failures, cause);
    const view = described?.reason === 'offline' && pageShowsOffline ? null : described;
    const reason = view?.reason ?? null;
    if (reason === shown) return;
    shown = reason;
    host.replaceChildren();
    if (!view) return;
    const text = document.createElement('p');
    text.className = 'offline-banner-text';
    const strong = document.createElement('strong');
    strong.textContent = view.title;
    const detail = document.createElement('span');
    detail.textContent = ` ${view.detail}`;
    text.append(strong, detail);
    host.append(icon(), text);
    if (view.reason !== 'offline') {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-secondary btn-small offline-banner-retry';
      retry.textContent = t('offline.checkAgain');
      retry.addEventListener('click', () => { void probe(); });
      host.append(retry);
    }
  }

  function succeeded(): void {
    if (failures === 0) return;
    failures = 0;
    render();
  }
  function failed(why: FailureCause): void {
    failures += 1;
    cause = why;
    render();
  }

  async function probe(): Promise<void> {
    try {
      const res = await window.fetch(window.location.href, { method: 'HEAD', cache: 'no-store' });
      if (isGatewayFailure(res.status)) failed('unreachable'); else succeeded();
    } catch (err) {
      if (isNetworkFailure(err)) failed('unreachable');
    }
  }
  sink = { ok: succeeded, failed };
  rerender = render;

  const onOnline = (): void => { failures = 0; render(); };
  const onOffline = (): void => render();
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  render();

  active = () => {
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    host.remove();
    sink = null;
    rerender = null;
    pageShowsOffline = false;
    active = null;
  };
  return active;
}
