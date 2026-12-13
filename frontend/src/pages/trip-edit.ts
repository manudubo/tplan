import '@/modules/formNormalizationInit';
import { plural, t } from '@/i18n';
import '@/i18n/areas/trips';
import '@/i18n/areas/mapText';
import '@/i18n/areas/editor';
import { initI18n } from '@/i18n';
import '@/styles/core.css';
import '@/styles/landing.css';
import '@/styles/auth-ui.css';
import '@/styles/trip-edit.css';
import '@/styles/trip-edit-activity.css';
import '@/styles/trip-edit-transit.css';
import '@/styles/print-doc.css';
import '@/components/Navbar';

import { initTheme } from '@/modules/theme';
import { mountCommandPalette } from '@/modules/commandPalette/launcher';
import { initViewportKeyboard } from '@/modules/viewportKeyboard';
import { isInAppBrowser } from '@/modules/inAppBrowser';
import { showToast, installGlobalErrorHandler } from '@/modules/toast';
import {
  watchAuth,
  showAuthUnavailableState,
  clearAuthUnavailableState,
  setSessionNoticeHost,
} from '@/auth/authStatusUI';
import { getTrip, createTrip, createDestination } from '@/api/client';
import { newIdempotencyKey } from '@/api/idempotencyKey';
import { login } from '@/auth/keycloak';
import { mountEditor } from './trip-edit/app';
import { readPendingTrip, firstStopBody, stopErrorOf, takeFailedFirstStop, type FailedFirstStop } from '@/modules/pendingTrip';
import { firstStopNotice } from '@/modules/firstStopNotice';
import { runPendingCreate } from './trip-edit/pendingCreate';
import { paintEditorShell, removeEditorShell, hideEditorShell } from './trip-edit/shell';
import { getUserInfo } from '@/auth/keycloak';
import { tripCache } from '@/modules/tripCache';
import { registerView, isEntryStartDeferred } from '@/modules/appViews';
import { isInDocHandoffEnabled } from '@/modules/handoffFlag';
import { isNetworkFailure } from '@/modules/offlineBanner';
import { keptChangeCount } from './trip-edit/outbox';

/** Back to My trips after a load failure: long enough to read the short toast. */
export const LOAD_FAILED_BACK_MS = 1500;
/** The same, when the toast also says that changes stay on this device: a longer sentence to read (FP-01). */
export const LOAD_FAILED_KEPT_BACK_MS = 6000;

/**
 * Trip editor bootstrap.
 *
 * Auth goes through the shared watchAuth handling (review S1), like dashboard,
 * trip and profile: initKeycloak() gives up after AUTH_INIT_TIMEOUT_MS, and
 * that must not read as "signed out". So:
 * - authenticated -> open the editor (once, also when the answer arrives late):
 *                    `?tripId=N` loads that trip, `?new=1` starts a new one
 * - anonymous     -> sign in, then back to this editor (trip-edit.html?tripId=N;
 *                    login() sends Keycloak a registered redirect URI and
 *                    restores the query after the callback); without a
 *                    tripId (or ?new=1), or if the redirect cannot start, the
 *                    dashboard
 * - unavailable   -> "can't reach sign-in" state with Retry; no redirect
 */
export function initTripEdit(
  navigate: (url: string) => void = (url) => window.location.replace(url),
): void {
  initI18n();
  initTheme();
  mountCommandPalette();
  if (isInDocHandoffEnabled()) {
    // Coming back to the trip page swaps it in this document (modules/appRouter.ts); one router per document.
    void import('@/modules/handoffInstall').then((m) => { m.installHandoff(); });
  }
  // Publishes --jp-kb (on-screen keyboard height): the snackbar and the end of the page lift above it.
  initViewportKeyboard();
  installGlobalErrorHandler();

  // The expired-session notice lives in the editor's banner area, where it also says the latest changes are not saved
  // (pages/trip-edit/app.ts): one notice, never a banner and a notice (WP-03, D-06).
  setSessionNoticeHost(document.getElementById('te-banners'));

  const dashboardUrl = new URL('dashboard.html', window.location.href).href;

  // Read the query when the auth answer arrives, not at init: a login callback lands on this
  // registered page WITHOUT its query and auth restores it in place (history.replaceState, no
  // reload) before answering 'authenticated'.
  const target = () => {
    const params = new URLSearchParams(window.location.search);
    const tripId = params.get('tripId');
    // `?pending=1`: the dashboard handed over a trip to create (optimistic create, trip-edit/pendingCreate.ts).
    return { tripId, isNew: !tripId && params.get('new') === '1', pending: !tripId && params.get('pending') === '1' };
  };

  // First paint, before the sign-in check answers: what the person just typed (pending create), or the last copy of the
  // trip kept on this device (tripCache, one owner only). Nothing here asks the server.
  {
    const first = target();
    if (first.pending) {
      const stash = readPendingTrip();
      if (stash) { paintEditorShell(stash); document.body.classList.add('ready'); }
    } else if (first.tripId) {
      paintEditorShell(null);
      document.body.classList.add('ready');
    }
  }

  let handled = false;
  watchAuth({
    authenticated: () => {
      clearAuthUnavailableState();
      if (handled) return;
      handled = true;
      const { tripId, isNew, pending } = target();
      if (tripId) {
        void loadEditor(tripId, () => navigate(dashboardUrl), navigate);
      } else if (pending) {
        const stash = readPendingTrip();
        if (stash) startPendingCreate(stash, () => navigate(dashboardUrl), navigate);
        else navigate(dashboardUrl);
      } else if (isNew) {
        openEditor(null);
      } else {
        navigate(dashboardUrl);
      }
    },
    anonymous: () => {
      clearAuthUnavailableState();
      if (handled) return;
      handled = true;
      const { tripId, isNew, pending } = target();
      if (!tripId && !isNew && !pending) {
        navigate(dashboardUrl);
        return;
      }
      // Guard: at most one automatic login per tab session to prevent redirect loops
      // when the callback navigates back to a new document that loses the in-memory token.
      const EDITOR_LOGIN_ATTEMPT_KEY = 'travelmap.auth.editorLoginAttempt';
      let alreadyAttempted = false;
      try {
        alreadyAttempted = window.sessionStorage.getItem(EDITOR_LOGIN_ATTEMPT_KEY) !== null;
        if (!alreadyAttempted) window.sessionStorage.setItem(EDITOR_LOGIN_ATTEMPT_KEY, '1');
      } catch { /* storage blocked */ }
      if (alreadyAttempted) {
        navigate(dashboardUrl);
        return;
      }
      login().catch(() => navigate(dashboardUrl));
    },
    unavailable: () => {
      if (handled) return;
      showAuthUnavailableState();
      // The page fades in on body.ready (FOUC guard); the error must be visible.
      document.body.classList.add('ready');
    },
  });
}

function openEditor(trip: Parameters<typeof mountEditor>[0]['trip']): ReturnType<typeof mountEditor> {
  removeEditorShell();
  document.getElementById('te-workspace')?.removeAttribute('hidden');
  const app = mountEditor({ trip });
  registerView({ name: 'editor', teardown: () => { app.dispose(); }, settle: () => app.settleForLeave() });
  document.body.classList.add('ready');
  return app;
}

const tripUrl = (id: string | number): string => `trip-edit.html?tripId=${encodeURIComponent(String(id))}`;

/**
 * UX-03: the trip exists but its first stop was not saved. Say so above the editor's banners, why, and offer to add it again
 * with the same request (same Idempotency-Key). When it works, the editor takes the server's copy and opens on the new city;
 * with work of its own still unsaved it does not swap the trip under it, it loads the city's address (and the unsaved-changes
 * question protects that work).
 */
function showFailedFirstStop(app: ReturnType<typeof mountEditor>, failed: FailedFirstStop, navigate: (url: string) => void): void {
  const tripId = failed.tripId;
  const notice = firstStopNotice({
    city: failed.body.city_name,
    error: failed.error,
    add: () => createDestination(tripId, failed.body, { idempotencyKey: failed.key }),
    onAdded: async (stop) => {
      const there = `${tripUrl(tripId)}#city/${encodeURIComponent(String(stop.id))}`;
      try {
        if (!(await app.settleForLeave())) { navigate(there); return; }
        app.store.replaceTrip(await getTrip(tripId));
        const dest = app.store.trip.destinations.find((d) => d.id === String(stop.id));
        if (dest) app.go({ step: 'city', destKey: dest._key, date: null });
      } catch {
        navigate(there);
      }
    },
  });
  const banners = document.getElementById('te-banners');
  if (banners) banners.before(notice);
  else (document.getElementById('main-content') ?? document.body).prepend(notice);
}

/** A stop the dashboard could not add (no optimistic create) and that the server's copy does not hold after all. */
function sameStop(d: { city_name?: string; lat?: unknown; lng?: unknown }, b: FailedFirstStop['body']): boolean {
  // Coordinates may come back as decimal strings (ApiCoordinate).
  const lat = Number(d.lat);
  const lng = Number(d.lng);
  return d.city_name === b.city_name && d.lat != null && d.lng != null && Math.abs(lat - b.lat) < 1e-6 && Math.abs(lng - b.lng) < 1e-6;
}

/**
 * Optimistic create: show the trip being created at once, create it, then put `?tripId=N` in the address (no reload) and open
 * the editor with what the API answered. A failure stays on the page with Try again and keeps the typed values.
 */
function startPendingCreate(stash: NonNullable<ReturnType<typeof readPendingTrip>>, backToDashboard: () => void, navigate: (url: string) => void): void {
  const host = document.getElementById('main-content') ?? document.body;
  document.body.classList.add('ready');
  // UX-03: the first stop's request, kept so a failure can be worded and tried again with the same key.
  let stopKey = '';
  let stopError: unknown = null;
  runPendingCreate(host, stash, {
    create: (p) => createTrip({ name: p.name, description: p.description ?? undefined, start_date: p.start_date ?? undefined, end_date: p.end_date ?? undefined, is_public: false }),
    // REF-03: the place chosen in the dialog becomes the first stop, over the trip's dates (POST /trips, then this).
    addDestination: async (trip, dest) => {
      stopKey = newIdempotencyKey();
      try {
        return await createDestination(String(trip.id), firstStopBody(dest, stash), { idempotencyKey: stopKey });
      } catch (err) {
        stopError = err;
        throw err;
      }
    },
    onTripExists: (trip) => {
      try { window.history.replaceState(null, '', tripUrl(trip.id)); } catch { /* the address stays; the editor still opens */ }
    },
    onCreated: (trip, destinationFailed) => {
      // One stop: open on it (its days and the place search), not on a route of one city (UX-03).
      const only = trip.destinations?.length === 1 ? trip.destinations[0] : undefined;
      try { window.history.replaceState(null, '', `${tripUrl(trip.id)}${only ? `#city/${encodeURIComponent(String(only.id))}` : ''}`); } catch { /* the address stays; the editor still opens */ }
      const app = openEditor(trip);
      if (destinationFailed && stash.destination) {
        showFailedFirstStop(app, { tripId: String(trip.id), body: firstStopBody(stash.destination, stash), key: stopKey, error: stopErrorOf(stopError) }, navigate);
      }
    },
    onBack: backToDashboard,
    statusHost: document.querySelector<HTMLElement>('#te-shell .te-shell-status') ?? undefined,
    onFailed: hideEditorShell,
  });
}

async function loadEditor(tripId: string, backToDashboard: () => void, navigate: (url: string) => void): Promise<void> {
  let settled = false;
  // The name and dates of the copy kept on this device paint while the server answers (the copy is the signed-in owner's only).
  const sub = getUserInfo()?.id;
  if (sub) {
    void tripCache().load(sub, tripId).then((rec) => { if (rec && !settled) paintEditorShell(rec.trip); }).catch(() => undefined);
  }
  try {
    const trip = await getTrip(tripId);
    settled = true;
    // The dashboard created this trip but not its first stop (UX-03); unless the server holds it after all, say so.
    const failed = takeFailedFirstStop(String(trip.id));
    const app = openEditor(trip);
    if (failed && !(trip.destinations ?? []).some((d) => sameStop(d, failed.body))) showFailedFirstStop(app, failed, navigate);
  } catch (err) {
    settled = true;
    hideEditorShell();
    // FP-01: offline with changes kept on this device for this trip, the one toast says they are safe and go out the next
    // time the trip opens with a connection (this page has no offline banner of its own to stack with, UX-14).
    const offline = navigator.onLine === false || isNetworkFailure(err);
    const kept = offline && sub ? await keptChangeCount(sub, tripId) : 0;
    showToast(kept > 0 ? plural('editor.outbox.loadOffline', kept) : t('editor.loadFailed'), 'error');
    setTimeout(backToDashboard, kept > 0 ? LOAD_FAILED_KEPT_BACK_MS : LOAD_FAILED_BACK_MS);
  }
}

// Started by hand (initTripEdit) when the trip page hands the document over (modules/appRouter.ts).
if (!import.meta.env.VITEST && !isEntryStartDeferred()) {
  // This entry has its own offline banner (the editor's), which never mounts the in-app notice, but it can
  // send the visitor to sign in: show the same informative notice inside another app's browser. Never blocks.
  if (isInAppBrowser()) void import('@/modules/inAppBanner').then((m) => { m.initInAppBanner(); }).catch(() => undefined);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initTripEdit());
  } else {
    initTripEdit();
  }
}
