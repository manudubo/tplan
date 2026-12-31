import './promiseWithResolvers'; // before keycloak-js loads: it needs Promise.withResolvers (Safari 17.4+)
import type Keycloak from 'keycloak-js';
import { createAuthSignals, type AuthSignal, type AuthSignals } from './crossTab';
import { clearUserStorage } from './clientState';
import { clearTripCache } from '@/modules/tripCache';
import { clearCoverCache } from '@/modules/coverCache';
import { clearAiKey } from '@/modules/ai/keyStore';
import { resolveConfigUrl } from '@/config/configUrl';
import { SPANISH_ENABLED, locale as appLocale } from '@/i18n/locale';
import { __resetSessionTimingForTests, endSessionCheck, startSessionCheck } from './sessionTiming';
import { DEMO_PAGES, pageNameFromPath } from '@/modules/searchScope';

// ---------------------------------------------------------------------------
// Configuration — injected via Vite env vars at build time
// ---------------------------------------------------------------------------

/**
 * Base URL incl. a path in single-host mode (https://host/auth); trailing slashes dropped. A
 * root-relative value ("/auth", same-origin hosting) is resolved against the page's origin.
 */
export function keycloakBaseUrl(raw: string | undefined): string {
  return resolveConfigUrl(raw ?? 'http://localhost:8080').replace(/\/+$/, '');
}

export const KEYCLOAK_URL = keycloakBaseUrl(import.meta.env.VITE_KEYCLOAK_URL as string | undefined);
export const KEYCLOAK_REALM = import.meta.env.VITE_KEYCLOAK_REALM as string | undefined ?? 'japan-trip';
const KEYCLOAK_CLIENT_ID = import.meta.env.VITE_KEYCLOAK_CLIENT_ID as string | undefined ?? 'japan-trip-frontend';

// ---------------------------------------------------------------------------
// Keycloak JS adapter instance
//
// keycloak-js refuses a second init() on the same instance, so an explicit
// retry runs on a fresh instance. `keycloak` is an ES live binding: importers
// always see the instance whose answer was adopted (see setInstance).
//
// keycloak-js (~8 KB gz) is NOT in the page's initial JS: it is imported
// dynamically the first time something needs it (the session check, a sign-in
// or sign-up click). Until then there is no instance, and every synchronous reader
// below treats that as "no session" (docs/design/SESSION-ARCHITECTURE-DECISION.md,
// "Anonymous public pages skip the silent check").
// ---------------------------------------------------------------------------

type KeycloakCtor = typeof Keycloak;
let keycloakCtor: KeycloakCtor | null = null;
let ctorLoading: Promise<KeycloakCtor> | null = null;

/** Load keycloak-js once (a failed load is not remembered, so a retry can succeed). */
function loadKeycloak(): Promise<KeycloakCtor> {
  if (keycloakCtor) return Promise.resolve(keycloakCtor);
  ctorLoading ??= import('keycloak-js').then(
    (mod) => {
      keycloakCtor = mod.default;
      return mod.default;
    },
    (err: unknown) => {
      ctorLoading = null;
      throw err;
    },
  );
  return ctorLoading;
}

function createKeycloak(Ctor: KeycloakCtor): Keycloak {
  return new Ctor({
    url: KEYCLOAK_URL,
    realm: KEYCLOAK_REALM,
    clientId: KEYCLOAK_CLIENT_ID,
  });
}

/** The live instance; null until the first session check / sign-in started one. */
let instance: Keycloak | null = null;

/**
 * The same instance for the importers that only run on authenticated pages (dashboard, profile,
 * passkey campaign call `keycloak.login({ action })` after the session check). Typed non-null
 * because they only run once the check started one; before that it is undefined.
 */
export let keycloak!: Keycloak;

function setInstance(kc: Keycloak | null): void {
  instance = kc;
  keycloak = kc as Keycloak;
}
/** Resolves with the instance of the latest attempt once its init() was CALLED (adapter wired). */
let started: Promise<Keycloak> | null = null;

// ---------------------------------------------------------------------------
// Auth status
//
// The UI must never wait on Keycloak unboundedly: keycloak-js waits 10 s for
// its 3rd-party-cookie iframe and has no timeout at all on the silent
// check-sso iframe. Callers get a bounded answer after AUTH_INIT_TIMEOUT_MS
// ('unavailable'); if the real attempt finishes later, the status is updated
// and listeners fire (late success), without a second init(). The first
// attempt to answer wins, so a slow original attempt still counts after Retry.
// ---------------------------------------------------------------------------

/** How long pages wait for Keycloak before showing the logged-out state. */
export const AUTH_INIT_TIMEOUT_MS = 4000;

export type AuthStatus = 'pending' | 'authenticated' | 'anonymous' | 'unavailable';
export type AuthUnavailableReason = 'timeout' | 'error' | 'offline';

export class AuthUnavailableError extends Error {
  readonly reason: AuthUnavailableReason;
  constructor(reason: AuthUnavailableReason, cause?: unknown) {
    super(`Sign-in service unavailable (${reason})`);
    this.name = 'AuthUnavailableError';
    this.reason = reason;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

type AuthListener = (status: AuthStatus) => void;

let status: AuthStatus = 'pending';
/** This page had a live session and lost it (refresh refused, signed out elsewhere, the server refused the token for good). */
let sessionLostHere = false;
let unavailableReason: AuthUnavailableReason | null = null;
const listeners = new Set<AuthListener>();

/** keycloak.init() of the latest instance (null: never started, e.g. offline). */
let attempt: Promise<boolean> | null = null;
/** What callers await: the attempt raced against the timeout. */
let bounded: Promise<boolean> | null = null;
let onlineRetryArmed = false;

function setStatus(next: AuthStatus, reason: AuthUnavailableReason | null = null): void {
  if (status === next && unavailableReason === reason) return;
  // The "checking session" state ends here (SESSION-MEASURE-01): time it, whatever the answer.
  if (status === 'pending' && next !== 'pending') {
    endSessionCheck(next === 'unavailable' ? (reason ?? 'error') : next);
  }
  status = next;
  unavailableReason = reason;
  if (next === 'authenticated') {
    sessionLostHere = false;
    setSessionHint(true);
  }
  for (const listener of [...listeners]) {
    try {
      listener(next);
    } catch (err) {
      console.error('[auth] status listener failed', err);
    }
  }
}

export function getAuthStatus(): AuthStatus {
  return status;
}

export function getAuthUnavailableReason(): AuthUnavailableReason | null {
  return unavailableReason;
}

/** Subscribe to status changes (not called with the current value). Returns an unsubscribe. */
export function onAuthStatusChange(listener: AuthListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The app's base URL with a trailing slash (Vite BASE_URL: /tplan/ on Pages, / in tests). */
function appBase(): string {
  const base = ((import.meta.env.BASE_URL as string | undefined) ?? '/').replace(/\/?$/, '/');
  return window.location.origin + base;
}

/** Absolute URL of an app page, e.g. appPageUrl('dashboard.html'). */
export function appPageUrl(page: string): string {
  return appBase() + page;
}

// The "?home" marker (an explicit Home action) lives in homeIntent.ts, free of keycloak-js so
// any page can build a Home link; re-exported here for the callers that already import it.
export { HOME_PARAM, HOME_HREF, isHomeIntent } from './homeIntent';

// ---------------------------------------------------------------------------
// Session hint and one-shot markers
//
// SESSION_HINT_KEY (localStorage) records "this browser had a signed-in session lately". It
// holds a timestamp only, never a token or an identity, and is NOT proof of anything: it lets
// the app ask Keycloak first (top-level, where its cookie is always visible) before sending a
// possibly signed-in visitor to a page Keycloak will not show while a session is alive (the
// registration form: "You are already logged in"). Cleared on logout, when the session is seen
// to have ended, and when Keycloak answers that there is no session.
// ---------------------------------------------------------------------------

export const SESSION_HINT_KEY = 'travelmap.auth.hint';
/** The realm's SSO max lifespan (terraform sso_session_max_lifespan, 10h): older hints are stale. */
export const SESSION_HINT_TTL_MS = 10 * 60 * 60 * 1000;
export const SIGNUP_PREFLIGHT_KEY = 'travelmap.auth.signupPreflight';
export const LOGOUT_PENDING_KEY = 'travelmap.auth.logoutPending';
/** sessionStorage: this tab session already tried the load-time recovery (kept until the tab closes). */
export const RECOVERY_ATTEMPT_KEY = 'travelmap.auth.recoveryAttempt';
/** sessionStorage, one-shot: the Keycloak callback this page load is the answer to the recovery request. */
export const RECOVERY_INFLIGHT_KEY = 'travelmap.auth.recoveryInflight';
const RECOVERY_INFLIGHT_TTL_MS = 2 * 60 * 1000;
const PREFLIGHT_TTL_MS = 5 * 60 * 1000;
const LOGOUT_PENDING_TTL_MS = 2 * 60 * 1000;

function store(kind: 'local' | 'session'): Storage | null {
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Set once this page has started a sign-out (logout()): the page is on its way to Keycloak's end_session, and nothing it
 * still does may mark the browser as signed in again. A token refresh that was already on its way could otherwise set
 * the hint back, and with the hint the campaign store writes its per-account copy after the keys were cleared
 * (SESS-AUDIT-09, real-stack-journeys test 5).
 */
let signingOut = false;

function setSessionHint(on: boolean): void {
  if (on && signingOut) return;
  try {
    const ls = store('local');
    if (!ls) return;
    if (on) ls.setItem(SESSION_HINT_KEY, String(Date.now()));
    else ls.removeItem(SESSION_HINT_KEY);
  } catch {
    // Storage blocked: the hint only makes Sign up smarter, nothing depends on it.
  }
}

/** True when this browser's app had a signed-in session within the SSO lifetime. */
export function hasSessionHint(now: number = Date.now()): boolean {
  try {
    const raw = store('local')?.getItem(SESSION_HINT_KEY) ?? null;
    const at = raw === null ? NaN : Number(raw);
    return Number.isFinite(at) && now - at <= SESSION_HINT_TTL_MS && at <= now + 60_000;
  } catch {
    return false;
  }
}

/** Remember `value` under `key` in sessionStorage, with the time. */
function putMarker(key: string, value: string): void {
  try {
    store('session')?.setItem(key, JSON.stringify({ value, at: Date.now() }));
  } catch {
    // Blocked: the feature that wanted the marker degrades; the login itself does not.
  }
}

/** Read and remove a marker; null when absent, stale or malformed. */
function takeMarker(key: string, ttlMs: number): string | null {
  const ss = store('session');
  if (!ss) return null;
  let raw: string | null = null;
  try {
    raw = ss.getItem(key);
    ss.removeItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const entry = JSON.parse(raw) as { value?: unknown; at?: unknown };
    if (typeof entry.value !== 'string' || typeof entry.at !== 'number') return null;
    if (Date.now() - entry.at > ttlMs || entry.at > Date.now() + 60_000) return null;
    return entry.value;
  } catch {
    return null;
  }
}

function silentCheckSsoRedirectUri(): string {
  return appPageUrl('silent-check-sso.html');
}

// ---------------------------------------------------------------------------
// Login redirect URIs
//
// Keycloak accepts only the exact redirect URIs registered for the client
// (terraform/keycloak/main.tf `redirect_pages`: no query strings, no
// wildcards, which would let any page under the origin receive codes). Sending
// window.location.href from trip-edit.html?tripId=12 got 400 "Invalid
// redirect_uri". So every login goes to a registered page, and the real
// target (same app, path + query + hash) waits in sessionStorage until the
// landing page has processed Keycloak's callback, then the user is sent back.
// ---------------------------------------------------------------------------

/** Registered redirect pages (silent-check-sso.html is only for the silent iframe). */
export const LOGIN_REDIRECT_PAGES = ['dashboard.html', 'profile.html', 'index.html', 'trip.html', 'trip-edit.html'] as const;
const DEFAULT_LANDING_PAGE = 'dashboard.html';
export const RETURN_TO_KEY = 'travelmap.auth.returnTo';
/** A remembered target older than this belongs to an abandoned login. */
export const RETURN_TO_TTL_MS = 15 * 60 * 1000;

let navigateTo: (url: string) => void = (url) => window.location.replace(url);

/** Test-only: observe the post-login navigation (jsdom cannot navigate). */
export function __setNavigateForTests(fn: (url: string) => void): void {
  navigateTo = fn;
}

function storeReturnTo(path: string | null): void {
  try {
    if (path === null) window.sessionStorage.removeItem(RETURN_TO_KEY);
    else window.sessionStorage.setItem(RETURN_TO_KEY, JSON.stringify({ path, at: Date.now() }));
  } catch {
    // Storage blocked: the login still works, the user just lands on the registered page.
  }
}

/** A same-app path (+query+hash) for `raw`, or null for anything that could leave the app. */
function sameAppPath(raw: string): string | null {
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null;
  let url: URL;
  try {
    url = new URL(raw, window.location.origin);
  } catch {
    return null;
  }
  const base = new URL(appBase());
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return null;
  // Same-origin hosting (base "/"): the API and Keycloak live on this origin too, and are not app pages.
  if (/^(?:api|auth)(?:\/|$)/.test(url.pathname.slice(base.pathname.length))) return null;
  return url.pathname + url.search + url.hash;
}

/** The remembered target (once: the entry is removed), or null if absent, stale or invalid. */
function takeReturnTo(): string | null {
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(RETURN_TO_KEY);
  } catch {
    return null;
  }
  storeReturnTo(null);
  if (!raw) return null;
  try {
    const entry = JSON.parse(raw) as { path?: unknown; at?: unknown };
    if (typeof entry.path !== 'string' || typeof entry.at !== 'number') return null;
    if (Date.now() - entry.at > RETURN_TO_TTL_MS || entry.at > Date.now() + 60_000) return null;
    return sameAppPath(entry.path);
  } catch {
    return null;
  }
}

/**
 * The redirect URI to send to Keycloak for a login that should end on
 * `target` (default: this page). A registered page without query or hash is
 * sent as is; anything else lands on a registered page (the same page when it
 * is registered, else the dashboard) and `target` is remembered. Targets
 * outside the app are never remembered.
 */
export function loginRedirectUri(target: string = window.location.href): string {
  let url: URL | null = null;
  try {
    url = new URL(target, window.location.href);
  } catch {
    url = null;
  }
  const path = url && url.origin === window.location.origin ? sameAppPath(url.pathname + url.search + url.hash) : null;
  if (!url || path === null) {
    storeReturnTo(null);
    return appPageUrl(DEFAULT_LANDING_PAGE);
  }
  const rest = url.pathname.slice(new URL(appBase()).pathname.length);
  const page = rest === '' ? 'index.html' : rest;
  const registered = (LOGIN_REDIRECT_PAGES as readonly string[]).includes(page);
  if (registered && !url.search && !url.hash) {
    storeReturnTo(null);
    return appPageUrl(page);
  }
  storeReturnTo(path);
  return appPageUrl(registered ? page : DEFAULT_LANDING_PAGE);
}

/** keycloak-js puts the authorization response in the fragment (responseMode 'fragment'). */
function isLoginCallback(hash: string): boolean {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  return params.has('state') && (params.has('code') || params.has('error'));
}

/** The OAuth `error` of a callback fragment (e.g. access_denied), or null. */
function callbackError(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  return params.has('state') ? params.get('error') : null;
}

let lastCallbackError: string | null = null;

/**
 * The OAuth error Keycloak sent back on this page load (user cancelled the
 * sign-up/sign-in, realm refused it, ...), or null. Read it once auth settled.
 */
export function getLoginCallbackError(): string | null {
  return lastCallbackError;
}

/** The remembered target (consumed) when it is not the page we are on, else null. */
function takeReturnToElsewhere(): string | null {
  const target = takeReturnTo();
  if (target === null) return null;
  const here = window.location.pathname + window.location.search;
  return target === here || target.split('#')[0] === here ? null : target;
}

/**
 * Go to the remembered target. `inPlace` (the load-time recovery) keeps the page when only its
 * query/hash differ: a full navigation would reload it, and in the browsers the recovery exists
 * for the reload's iframe check answers anonymous again, throwing the restored session away
 * (tokens live in memory only). Returns true when the browser is navigating away.
 */
function goToReturnTarget(target: string): boolean {
  if (new URL(target, window.location.origin).pathname === window.location.pathname) {
    window.history.replaceState(null, '', target);
    return false;
  }
  navigateTo(window.location.origin + target);
  return true;
}

/** After the callback was processed: send the user back to where the login started. */
function finishLoginRedirect(authenticated: boolean): void {
  const target = takeReturnToElsewhere();
  if (authenticated && target !== null) goToReturnTarget(target);
}

// ---------------------------------------------------------------------------
// Load-time session recovery (docs/design/SESSION-MANAGEMENT.md, G7)
//
// Browsers that block third-party cookies/iframes (Safari ITP, Brave, Firefox strict) make the
// hidden check-sso iframe answer "anonymous" although the Keycloak SSO session is alive, so a
// signed-in user would look signed out on every load. Keycloak's own cookie is visible to a
// top-level request, so for exactly those users the app asks once with prompt=none (OIDC Core
// 3.1.2.1). Safeguards, all required: this browser has the recent-session hint; the iframe check
// ended anonymous; the page is a registered redirect page (a prompt=none request to any other
// redirect_uri is an error page); not offline; not right after Sign out; not a page load that is
// itself a Keycloak callback (that covers the Sign up probe); and at most ONCE per tab session:
// the marker is written BEFORE navigating (and read back, so a blocked storage means no
// attempt), hence login_required, an error or the back button can never come around again.
// ---------------------------------------------------------------------------

/** The registered redirect page this URL is (index.html for the bare base), else null. */
function registeredPageName(): string | null {
  const basePath = new URL(appBase()).pathname;
  const { pathname } = window.location;
  if (!pathname.startsWith(basePath)) return null;
  const rest = pathname.slice(basePath.length);
  const page = rest === '' ? 'index.html' : rest;
  return (LOGIN_REDIRECT_PAGES as readonly string[]).includes(page) ? page : null;
}

function recoveryAttempted(): boolean {
  try {
    return window.sessionStorage.getItem(RECOVERY_ATTEMPT_KEY) !== null;
  } catch {
    return true; // cannot remember an attempt, so never make one
  }
}

/** Record the attempt; false when it could not be remembered (then no attempt may be made). */
function markRecoveryAttempted(): boolean {
  try {
    window.sessionStorage.setItem(RECOVERY_ATTEMPT_KEY, String(Date.now()));
    return window.sessionStorage.getItem(RECOVERY_ATTEMPT_KEY) !== null;
  } catch {
    return false;
  }
}

function canRecoverSession(logoutPending: boolean): boolean {
  return (
    !logoutPending &&
    !isOffline() &&
    hasSessionHint() &&
    registeredPageName() !== null &&
    !recoveryAttempted()
  );
}

/**
 * Keycloak answered login_required to the recovery: there is no session after all. Forget the
 * hint and, when the recovery started from another page, go back to it (true: navigating, so the
 * caller leaves the status alone). The attempt marker keeps this from ever coming around again.
 */
function leaveRecoveryQuietly(): boolean {
  setSessionHint(false);
  const back = takeReturnToElsewhere();
  return back !== null && goToReturnTarget(back);
}

/** Start the one top-level prompt=none request; false when it must not be made. */
function startRecovery(kc: Keycloak): boolean {
  if (!markRecoveryAttempted()) return false;
  putMarker(RECOVERY_INFLIGHT_KEY, '1');
  kc.login({
    redirectUri: loginRedirectUri(),
    scope: 'openid profile email',
    prompt: 'none',
  }).catch(() => {
    // The redirect could not start: stay anonymous (the marker keeps this from repeating).
    if (kc === instance && status === 'pending') {
      bounded = Promise.resolve(false);
      setStatus('anonymous');
    }
  });
  return true;
}

// ---------------------------------------------------------------------------
// Session lifecycle: what ends a session in this tab, and how tabs agree
//
// Rules (docs/design/SESSION-MANAGEMENT.md):
// - The Keycloak SSO session is the source of truth; tokens in memory are a lease on it.
// - A refresh answered 400 invalid_grant (keycloak-js clears the token and calls onAuthLogout)
//   means the session is gone: this tab moves to 'anonymous' once. A refresh that fails for any
//   other reason (offline, 5xx, blocked) keeps the session: it is retried when the tab comes
//   back to the foreground, the browser comes online, or an API call needs a token.
// - Nothing here ever redirects on its own: the page shows a notice and the user chooses to
//   sign in (so a broken session can never become a redirect loop).
// - Tabs tell each other 'login' / 'logout' (no tokens); a signal only triggers a check.
// ---------------------------------------------------------------------------

let ending = false;
let rechecking = false;
let signals: AuthSignals | null = null;
let disarmWatchers: (() => void) | null = null;

function getSignals(): AuthSignals {
  signals ??= createAuthSignals();
  return signals;
}

/** This tab's session is over: forget the tokens, leave 'authenticated' (listeners show the notice). */
function endSession(kc: Keycloak): void {
  if (kc !== instance || status !== 'authenticated' || ending) return;
  ending = true;
  try {
    setSessionHint(false);
    try {
      kc.clearToken();
    } catch {
      // Test doubles and half-initialised instances may lack it.
    }
  } finally {
    ending = false;
  }
  sessionLostHere = true;
  setStatus('anonymous');
}

/**
 * Where a "Sign in" that is not on the page's own content should bring the person back to. A visitor who never had a
 * session goes to the dashboard (the usual first page); someone whose session just ended goes back to the very page and
 * query they were on (a trip, the editor with its offered-back draft), so losing the session does not lose the place.
 * `undefined` is login()'s "this page". One decision, for every Sign in that is not the session notice's own button.
 */
export function signInReturnTarget(): string | undefined {
  return sessionLostHere ? undefined : new URL('dashboard.html', window.location.href).href;
}

/**
 * The server refused this tab's session for good (a 401 that a refresh did not fix): leave 'authenticated' like any
 * other end of session, so every listener (header, bottom bar, the page) shows a guest and the one notice. No-op
 * when there is no live session or it already ended.
 */
export function expireSession(): void {
  if (instance) endSession(instance);
}

/**
 * Ask Keycloak whether the session this tab holds is still alive, by refreshing now. A dead
 * session ends here (via onAuthLogout); an unreachable Keycloak leaves everything as is.
 * Returns true when the session is known to be alive, false when it ended or is unknown.
 */
export async function revalidateSession(force = true): Promise<boolean> {
  const kc = instance;
  if (status !== 'authenticated' || !kc?.refreshToken) return false;
  try {
    await kc.updateToken(force ? -1 : 30);
    return status === 'authenticated';
  } catch {
    return false;
  }
}

/** A fresh silent check after another tab signed in: adopt the session if there is one. */
async function recheckSession(): Promise<void> {
  if (rechecking || status !== 'anonymous') return;
  rechecking = true;
  try {
    const kc = createKeycloak(await loadKeycloak());
    wireInstance(kc);
    const authenticated = await kc.init(initOptions());
    if (authenticated && status === 'anonymous') {
      setInstance(kc);
      bounded = Promise.resolve(true);
      setStatus('authenticated');
    }
  } catch {
    // Still signed out (or Keycloak unreachable): stay anonymous.
  } finally {
    rechecking = false;
  }
}

function onSignal(signal: AuthSignal): void {
  if (signal === 'logout' && status === 'authenticated') {
    // Another tab logged out. Verify with a refresh; without a refresh token there is nothing
    // to verify with, and the signal is the only evidence there is. Once it is confirmed, this is the same voluntary
    // sign-out of the same account on this browser: whatever this tab wrote for the account since goes too
    // (SESS-AUDIT-09). A refresh that keeps the session alive removes nothing.
    if (instance && !instance.refreshToken) {
      endSession(instance);
      clearUserStorage();
    } else {
      void revalidateSession(true).then(() => {
        if (status === 'anonymous') clearUserStorage();
      });
    }
  } else if (signal === 'login' && status === 'anonymous') {
    void recheckSession();
  }
}

/** Page-lifecycle triggers for re-checking; installed once, removable for tests. */
function armSessionWatchers(): void {
  if (disarmWatchers || typeof window === 'undefined') return;
  const onPageShow = (e: PageTransitionEvent): void => {
    // Back/forward cache: the page (and its in-memory token) comes back as it was, possibly
    // after a logout elsewhere or in this tab.
    if (e.persisted) void revalidateSession(true);
  };
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') void revalidateSession(false);
  };
  const onOnline = (): void => {
    void revalidateSession(false);
  };
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onOnline);
  const unsubscribe = getSignals().subscribe(onSignal);
  disarmWatchers = () => {
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', onOnline);
    unsubscribe();
    disarmWatchers = null;
  };
}

/** Token handlers every instance gets (inert once the instance is no longer the live one). */
function wireInstance(kc: Keycloak): void {
  kc.onTokenExpired = () => {
    if (kc !== instance) return;
    if (import.meta.env.DEV) console.debug('[auth] token expired, refreshing');
    if (!kc.refreshToken) {
      // Nothing to renew the lease with: the access token has run out.
      endSession(kc);
      return;
    }
    refreshToken().then((ok) => {
      if (!ok && status === 'authenticated') {
        console.warn('[auth] token refresh failed, will retry when the tab is active or back online');
      }
    });
  };
  // keycloak-js calls this after a refresh answered 400 (invalid_grant: the SSO session ended
  // by idle/max timeout, logout elsewhere, admin action, password change with revocation...).
  kc.onAuthLogout = () => {
    if (kc === instance && !ending) endSession(kc);
  };
  kc.onAuthRefreshSuccess = () => {
    if (kc === instance) setSessionHint(true);
  };
}

function initOptions(): Keycloak.KeycloakInitOptions {
  return {
    onLoad: 'check-sso',
    silentCheckSsoRedirectUri: silentCheckSsoRedirectUri(),
    // When the hidden iframe cannot answer (iOS and other browsers that block third-party
    // storage), keycloak-js would otherwise redirect the whole page with prompt=none and the
    // CURRENT url as redirect_uri, which is rarely a registered one (the app root, or a page
    // with a query like trip-edit.html?tripId=3): "Invalid parameter: redirect_uri". The user
    // simply stays signed out and uses Sign in.
    silentCheckSsoFallback: false,
    pkceMethod: 'S256',
    responseMode: 'fragment',
    // No login-status iframe: it polls a third-party cookie and goes silent exactly where the
    // silent check fails. Cross-tab changes arrive as signals (crossTab.ts) and every refresh
    // re-validates the session instead.
    checkLoginIframe: false,
  };
}

/**
 * The sign-up that was routed through a prompt=none probe (see register()): the page it
 * returned to continues to the registration form when Keycloak found no session.
 */
function takeSignUpPreflight(): string | null {
  return takeMarker(SIGNUP_PREFLIGHT_KEY, PREFLIGHT_TTL_MS);
}

/** After a completed logout redirect: tell the other tabs, now that Keycloak ended the session. */
function announceLogout(pending: boolean, authenticated: boolean): void {
  if (!pending || authenticated) return;
  // Keycloak has ended the session. Another tab of this browser may have written its copy of a per-account key between
  // logout() and now (it was still signed in): sweep again before telling the others (SESS-AUDIT-09).
  clearUserStorage();
  getSignals().post('logout');
}

function startAttempt(): Promise<boolean> {
  // Read before init(): keycloak-js consumes the callback fragment.
  const callback = typeof window !== 'undefined' && isLoginCallback(window.location.hash);
  const oauthError = callback ? callbackError(window.location.hash) : null;
  const signUpPreflight = callback ? takeSignUpPreflight() : null;
  // The login_required of a sign-up probe or of the load-time recovery is an answer, not a
  // refusal to show the user.
  const recovering = callback && signUpPreflight === null && takeMarker(RECOVERY_INFLIGHT_KEY, RECOVERY_INFLIGHT_TTL_MS) !== null;
  const recoveryAnswer = recovering && oauthError === 'login_required';
  if (callback) lastCallbackError = signUpPreflight === null && !recoveryAnswer ? oauthError : null;

  // keycloak-js is fetched now (first use), then the instance is created and init() is CALLED in
  // the same turn: that is what wires its redirect adapter (login() waits for `started`).
  let kc!: Keycloak;
  let initDone!: Promise<boolean>;
  const loaded = loadKeycloak().then((Ctor) => {
    // Always this attempt's own instance (a Retry that shared the first one would init() it twice);
    // it becomes the live one when nothing else is, or when its answer is adopted below.
    kc = createKeycloak(Ctor);
    if (!instance) setInstance(kc);
    wireInstance(kc);
    initDone = kc.init(initOptions());
    return kc;
  });
  started = loaded;
  /** This attempt is the live one (not superseded by a Retry). Before the instance exists: by attempt identity. */
  const isLatest = (): boolean => (kc ? kc === instance : attempt === p);

  const p: Promise<boolean> = loaded.then(() => initDone).then(
    (authenticated) => {
      // Another attempt already answered: keep that one.
      if (status === 'authenticated' || status === 'anonymous') return authenticated;
      setInstance(kc); // adopt (may be an older, slow attempt that finished after a Retry)
      if (signUpPreflight !== null && !authenticated) {
        // Keycloak has no session for this browser: carry on to the registration form the
        // user asked for. The marker is gone, so this can never come back around.
        setSessionHint(false);
        register(signUpPreflight, { probe: false }).catch(() => {
          bounded = Promise.resolve(false);
          setStatus('anonymous');
        });
        return false;
      }
      if (import.meta.env.DEV) {
        const tokenState = !authenticated
          ? 'unauthenticated'
          : kc.token
            ? `token=present (sub=${kc.tokenParsed?.['sub']?.slice(0, 8)})`
            : 'WARN: authenticated=true but token=null — broken auth state';
        console.debug(`[auth] init: ${tokenState}`);
      }
      // Read now, whatever the answer: the marker belongs to the page Keycloak returned to.
      const logoutPending = takeMarker(LOGOUT_PENDING_KEY, LOGOUT_PENDING_TTL_MS) !== null;
      if (!authenticated && !callback && canRecoverSession(logoutPending) && startRecovery(kc)) {
        // Status stays 'pending' (like the Sign up probe): the page is already on its way to
        // Keycloak, so it never flashes the signed-out state.
        endSessionCheck('recovery-redirect');
        return false;
      }
      // keycloak-js settles a prompt=none login_required as "not authenticated", not as an error.
      if (recoveryAnswer && !authenticated && leaveRecoveryQuietly()) {
        bounded = Promise.resolve(false);
        return false;
      }
      if (callback) finishLoginRedirect(authenticated);
      // Recovery succeeded: let subsequent documents attempt recovery too.
      if (authenticated && recovering) {
        try { window.sessionStorage.removeItem(RECOVERY_ATTEMPT_KEY); } catch { /* blocked */ }
      }
      // A late answer replaces an earlier timeout for every later caller.
      bounded = Promise.resolve(authenticated);
      setStatus(authenticated ? 'authenticated' : 'anonymous');
      // Other tabs: an interactive sign-in just completed here; a logout just completed.
      if (authenticated && callback) getSignals().post('login');
      announceLogout(logoutPending, authenticated);
      return authenticated;
    },
    (err: unknown) => {
      // Keycloak answered with an OAuth error (user cancelled, sign-up refused): keycloak-js
      // rejects init(), but the service is up and the user is simply not signed in. Showing
      // "can't reach the sign-in service" here would be wrong.
      if (oauthError && isLatest() && status !== 'authenticated' && status !== 'anonymous') {
        bounded = Promise.resolve(false);
        storeReturnTo(null);
        setStatus('anonymous');
        return false;
      }
      // Only the latest attempt's failure matters; an older one failing after a Retry is noise.
      if (isLatest() && status !== 'authenticated' && status !== 'anonymous') {
        setStatus('unavailable', 'error');
      }
      throw err;
    },
  );
  p.catch(() => { /* surfaced through bounded(); avoid unhandled rejections */ });
  attempt = p;
  return p;
}

function withTimeout(p: Promise<boolean>): Promise<boolean> {
  const result = new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (status === 'pending') setStatus('unavailable', 'timeout');
      reject(new AuthUnavailableError('timeout'));
    }, AUTH_INIT_TIMEOUT_MS);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof AuthUnavailableError ? e : new AuthUnavailableError('error', e));
      },
    );
  });
  result.catch(() => { /* callers handle it; keep a stored promise from being "unhandled" */ });
  return result;
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function armOnlineRetry(): void {
  if (onlineRetryArmed || typeof window === 'undefined') return;
  onlineRetryArmed = true;
  window.addEventListener('online', () => {
    onlineRetryArmed = false;
    if (status === 'unavailable') retryAuth().catch(() => { /* status carries it */ });
  }, { once: true });
}

function begin(): Promise<boolean> {
  sessionCheckSkipped = false;
  startSessionCheck();
  armSessionWatchers();
  setStatus('pending');
  if (isOffline()) {
    setStatus('unavailable', 'offline');
    armOnlineRetry();
    bounded = Promise.reject(new AuthUnavailableError('offline'));
    bounded.catch(() => { /* see withTimeout */ });
    return bounded;
  }
  bounded = withTimeout(startAttempt());
  return bounded;
}

/**
 * Initialize the Keycloak adapter (silent check-sso). Safe to call many times:
 * every caller shares one attempt.
 *
 * Resolves true/false (signed in or not) or rejects with AuthUnavailableError
 * after at most AUTH_INIT_TIMEOUT_MS, so no page can hang on Keycloak. Tokens
 * live only in keycloak-js memory (never localStorage/sessionStorage); after a
 * reload the session is restored from the Keycloak SSO cookie.
 */
export function initKeycloak(): Promise<boolean> {
  return bounded ?? begin();
}

// ---------------------------------------------------------------------------
// Anonymous public pages skip the silent check (SESSION-ARCHITECTURE-DECISION.md, "Auth out of the
// critical path"). A city page (the static demo itinerary) shows nothing that depends on the
// session, so a visitor who has no recent-session hint, is not coming back from Keycloak and has
// no flow in flight costs Keycloak nothing: no keycloak-js download, no hidden iframe, no request.
// The session is detected when they press Sign in (login() starts the instance then; Keycloak's
// own SSO cookie signs them straight in). Everyone else keeps the exact previous behaviour.
// ---------------------------------------------------------------------------

/**
 * This page load skipped the session check: nothing is known about a live SSO session, so Sign up
 * must ask Keycloak first (register()) exactly like a visitor with a session hint.
 */
let sessionCheckSkipped = false;

/** One-shot markers that mean a Keycloak round trip is being finished on this page load. */
function flowInFlight(): boolean {
  try {
    const ss = window.sessionStorage;
    return [LOGOUT_PENDING_KEY, SIGNUP_PREFLIGHT_KEY, RECOVERY_INFLIGHT_KEY].some((k) => ss.getItem(k) !== null);
  } catch {
    return true; // cannot tell: keep the safe (previous) behaviour
  }
}

/**
 * True when this page load may skip the session check: a public demo page, no session hint, not
 * the return from a login/sign-up/logout (code/state/error in the URL, or a marker), and nobody
 * has started the check already. Never true on dashboard, trip, trip-edit, profile or recover.
 */
export function canSkipSessionCheck(): boolean {
  if (typeof window === 'undefined' || bounded) return false;
  if (!DEMO_PAGES.has(pageNameFromPath(window.location.pathname))) return false;
  if (hasSessionHint()) return false;
  if (isLoginCallback(window.location.hash)) return false;
  return !flowInFlight();
}

/**
 * The navigation bar's session check: initKeycloak(), except on an anonymous public page, where
 * it resolves null without touching Keycloak (status stays 'pending': nothing was asked).
 */
export function initKeycloakForNav(): Promise<boolean | null> {
  if (!canSkipSessionCheck()) return initKeycloak();
  sessionCheckSkipped = true;
  return Promise.resolve(null);
}

/**
 * Re-attempt after 'unavailable' on a fresh keycloak-js instance (an instance
 * can only init once, and a hung one may never settle: keycloak-js has no
 * timeout on the silent-SSO iframe). Rapid calls share one attempt; a previous
 * attempt that answers first still wins (see startAttempt).
 */
export function retryAuth(): Promise<boolean> {
  if (status === 'pending' && bounded) return bounded;
  if (status === 'authenticated' || status === 'anonymous') return bounded ?? initKeycloak();
  if (attempt) setInstance(null); // a fresh instance is created by the new attempt
  attempt = null;
  return begin();
}

/** Test-only: forget all state and start with a fresh instance. */
export function __resetAuthForTests(): void {
  sessionLostHere = false;
  signingOut = false;
  disarmWatchers?.();
  signals = null;
  ending = false;
  rechecking = false;
  setInstance(null);
  started = null;
  sessionCheckSkipped = false;
  status = 'pending';
  unavailableReason = null;
  listeners.clear();
  attempt = null;
  bounded = null;
  onlineRetryArmed = false;
  lastCallbackError = null;
  __resetSessionTimingForTests();
}

// ---------------------------------------------------------------------------
// Auth actions
// ---------------------------------------------------------------------------

/**
 * `ui_locales` for the login redirect (keycloak-js `locale` option): the Keycloak page opens in the app's language
 * (saved choice, claim, browser, else English; see src/i18n/locale.ts). Empty while Spanish is off, so the realm
 * keeps choosing by itself (Accept-Language, then the theme's default). Not sent on the silent prompt=none probe.
 */
export function uiLocaleOption(enabled: boolean = SPANISH_ENABLED): { locale?: string } {
  return enabled ? { locale: appLocale() } : {};
}

/**
 * The instance whose init() has been called, so its redirect adapter is wired. keycloak-js wires
 * the adapter synchronously at the start of init(); make sure that happened even if the session
 * check was skipped (offline, or an anonymous public page) so login/register/logout work. Loads
 * keycloak-js if nothing did yet.
 */
async function wiredInstance(): Promise<Keycloak> {
  if (!attempt) bounded = withTimeout(startAttempt());
  const mine = started as Promise<Keycloak>;
  try {
    const first = await mine;
    // The LIVE instance wins: another tab's login makes recheckSession() adopt a newer one, the only
    // one holding the tokens (logout needs its idToken for id_token_hint; reauth its e-mail).
    return instance ?? first;
  } catch (err) {
    // keycloak-js could not be loaded (chunk 404 after a deploy, flaky network): forget the dead
    // attempt so the next click tries again instead of failing until the page is reloaded.
    if (started === mine) {
      attempt = null;
      started = null;
    }
    throw err;
  }
}

/**
 * Redirect to Keycloak login page with PKCE + passkey flow. After login the
 * user comes back to `target` (default: this page, query string included);
 * see loginRedirectUri.
 */
export async function login(target?: string, options: { loginHint?: string } = {}): Promise<void> {
  const kc = await wiredInstance();
  // V4-06: an e-mail the person just typed (password recovery) comes back as an OIDC `login_hint`, so
  // Keycloak's username step is pre-filled. It is only the address, never a credential, and the
  // sign-in itself (passkey or password) is untouched.
  const loginHint = reauthLoginHint(options.loginHint);
  await kc.login({
    redirectUri: loginRedirectUri(target),
    scope: 'openid profile email',
    ...uiLocaleOption(),
    ...(loginHint ? { loginHint } : {}),
  });
}

/**
 * Redirect to the realm's registration page (keycloak-js register(): the
 * `/protocol/openid-connect/registrations` endpoint). Same redirect URI rules
 * as login(): a registered page without a query string; the real target waits
 * in sessionStorage. The realm decides whether sign-up is allowed.
 */
export async function register(target?: string, options: { probe?: boolean } = {}): Promise<void> {
  const kc = await wiredInstance();
  // Keycloak shows its registration form even to someone with a live SSO session, and then
  // refuses the submit ("You are already authenticated" / "You are already logged in", a page
  // with no way forward). The app can look signed out while the session is alive (hidden
  // iframe blocked, or the check skipped on a public page), so when this browser recently had a
  // session, or no check ran on this page, ask Keycloak first with a
  // top-level prompt=none request (OIDC Core 3.1.2.1): a live session comes back signed in,
  // no session comes back login_required and startAttempt continues to the form.
  if ((options.probe ?? true) && status !== 'authenticated' && (hasSessionHint() || sessionCheckSkipped)) {
    putMarker(SIGNUP_PREFLIGHT_KEY, target ?? window.location.href);
    await kc.login({
      redirectUri: loginRedirectUri(target),
      scope: 'openid profile email',
      prompt: 'none',
    });
    return;
  }
  await kc.register({
    redirectUri: loginRedirectUri(target),
    scope: 'openid profile email',
    ...uiLocaleOption(),
  });
}

/**
 * Ask Keycloak for a fresh sign-in (the passkey or password again) and come back to `target`: the
 * OIDC `prompt=login` with `max_age=0`, so an existing SSO session is not enough. Used before an
 * irreversible action (account deletion); the backend checks the token's auth_time.
 */
export async function reauthenticate(target?: string, options: { acrValues?: string } = {}): Promise<void> {
  const kc = await wiredInstance();
  const loginHint = reauthLoginHint(kc.tokenParsed?.['email']);
  await kc.login({
    redirectUri: loginRedirectUri(target),
    scope: 'openid profile email',
    prompt: 'login',
    maxAge: 0,
    // ACR step-up (modules/stepUpFlag.ts): only the account deletion passes it, and only with VITE_STEPUP_ACR on.
    ...(options.acrValues ? { acrValues: options.acrValues } : {}),
    ...uiLocaleOption(),
    // The person is already known: Keycloak's username step comes pre-filled (one less field to type before the passkey).
    ...(loginHint ? { loginHint } : {}),
  });
}

/** The e-mail of the signed-in account as an OIDC `login_hint`, or undefined when the token has none that looks like one. */
export function reauthLoginHint(email: unknown): string | undefined {
  if (typeof email !== 'string') return undefined;
  const value = email.trim();
  return value.length > 0 && value.length <= 254 && value.includes('@') && !/[\s<>]/.test(value) ? value : undefined;
}

/** The access token's `auth_time` (seconds of the last interactive sign-in), or null when it has none. */
export function getAuthTime(): number | null {
  const t = instance?.tokenParsed?.['auth_time'];
  return typeof t === 'number' && Number.isFinite(t) ? t : null;
}

/**
 * The account was deleted by the server: this browser keeps nothing about it (hint, per-account keys)
 * and the other tabs are told, so they find out their session is gone.
 */
export function accountDeleted(): void {
  setSessionHint(false);
  clearUserStorage();
  getSignals().post('logout');
}

/**
 * Force a token refresh now (e.g. right after the email was verified, so the
 * new token carries email_verified=true). False when it could not refresh.
 */
export async function forceRefreshToken(): Promise<boolean> {
  try {
    return (await instance?.updateToken(-1)) ?? false;
  } catch {
    return false;
  }
}

/**
 * RP-Initiated Logout (OIDC): keycloak-js sends the browser to the end_session endpoint with
 * id_token_hint (when it holds one), client_id and post_logout_redirect_uri. Keycloak then ends
 * the SSO session for every client and redirects straight back, with no confirmation page
 * because the redirect URI is registered (terraform post_logout_uris) and the id_token_hint
 * identifies the session (without the hint a live session gets Keycloak's confirmation page and
 * stays signed in: tests/e2e/contract-idp.spec.ts). The default target is a registered post-logout URI (the bare origin is not).
 *
 * Local state: tokens live only in this page's memory and vanish with the navigation; the
 * session hint and the per-account localStorage keys (clientState.ts) are dropped now. Other tabs are told once the redirect lands (the marker below),
 * i.e. after Keycloak really ended the session, so their check cannot race the logout.
 * Nothing else is revoked: keycloak-js does not call the revocation endpoint, and ending the
 * SSO session invalidates the session's refresh tokens at Keycloak.
 */
export async function logout(redirectUri?: string): Promise<void> {
  setSessionHint(false);
  signingOut = true;
  clearAiKey(); // the AI provider key lives in memory only; it must not outlive the account
  clearUserStorage(); // per-account keys (SESS-AUDIT-09): a shared browser keeps nothing about who used it
  clearTripCache(); // offline trip copy (OFFLINE-02): same rule
  clearCoverCache(); // and the cover pictures kept on this device
  putMarker(LOGOUT_PENDING_KEY, '1');
  try {
    const kc = await wiredInstance();
    await kc.logout({
      redirectUri: redirectUri ?? appPageUrl('index.html'),
    });
  } catch (err) {
    signingOut = false; // the page did not leave: it is still the signed-in page it was
    throw err;
  }
}

/**
 * Returns the current access token, refreshing it first if it expires within
 * the next 30 seconds. Throws if the user is not authenticated.
 */
export async function getToken(): Promise<string> {
  const kc = instance;
  if (!kc?.authenticated) {
    throw new Error('User is not authenticated');
  }

  if (import.meta.env.DEV) {
    console.debug(`[auth] getToken: hasToken=${!!kc.token}, hasRefresh=${!!kc.refreshToken}, expiredIn30s=${kc.isTokenExpired(30)}`);
  }

  // Only attempt a refresh when the token is actually near expiry.
  // updateToken(30) throws "Not authenticated" if there is no refresh token
  // (e.g. after a silent-check-sso exchange that KC issues without one).
  // Skipping it when the access token is still valid avoids that throw.
  if (kc.isTokenExpired(30)) {
    try {
      await kc.updateToken(30);
    } catch {
      throw new Error('Failed to refresh access token — please log in again');
    }
  }

  if (!kc.token) {
    throw new Error('No access token available');
  }

  return kc.token;
}

/**
 * Silently refresh the access token. Returns true on success, false on failure.
 */
export async function refreshToken(): Promise<boolean> {
  try {
    const refreshed = (await instance?.updateToken(30)) ?? false;
    return refreshed;
  } catch {
    return false;
  }
}

/**
 * Returns true if the user is currently authenticated with a valid token.
 */
export function isAuthenticated(): boolean {
  return instance?.authenticated === true && !!instance.token;
}

/**
 * Returns the decoded token payload, or null if not authenticated.
 */
export function getTokenParsed(): Keycloak.KeycloakTokenParsed | undefined {
  return instance?.tokenParsed;
}

/**
 * Returns a standard user info object from the decoded token, or null if not
 * authenticated.
 *
 * Source of truth — getUserInfo() vs getMe() (api/client.ts):
 * - getUserInfo() is synchronous and local (JWT claims as issued by Keycloak
 *   at the last token refresh). Use it for identity and instant UI that must
 *   not wait on the network: the Keycloak subject (`id`, e.g. the passkey
 *   campaign key), the navbar name, and first paint of greetings/profile.
 * - getMe() is the backend's app-DB user record (numeric id, avatar_url,
 *   preferences, created_at). Use it for anything the app stores or edits, and
 *   prefer its name/email once loaded; the backend refreshes email/name from
 *   the token on each authenticated request, so the two converge.
 * Pattern: render from getUserInfo() first, then enrich from getMe()
 * (see dashboard.ts renderUserGreeting and profile.ts).
 */
export function getUserInfo(): {
  id: string;
  email: string;
  name: string;
  preferredUsername: string;
} | null {
  const parsed = instance?.tokenParsed;
  if (!parsed || !instance?.authenticated) return null;

  return {
    id: (parsed['sub'] as string) ?? '',
    email: (parsed['email'] as string) ?? '',
    name: (parsed['name'] as string) ?? (parsed['preferred_username'] as string) ?? '',
    preferredUsername: (parsed['preferred_username'] as string) ?? '',
  };
}



// ---------------------------------------------------------------------------
// Warm start. The keycloak-js chunk used to be requested only when the page had finished loading
// its other modules (measured on production: ~1.3 s after the page script, a pure waterfall before
// the silent check could even begin). When this load will run the session check anyway, fetch it
// now, in parallel with the rest of the page. A failed fetch is not remembered (loadKeycloak).
// ---------------------------------------------------------------------------
if (typeof window !== 'undefined' && import.meta.env.MODE !== 'test' && !canSkipSessionCheck()) {
  loadKeycloak().catch(() => undefined);
}
