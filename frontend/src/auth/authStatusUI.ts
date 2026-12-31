/**
 * Shared page-level handling of the Keycloak auth status.
 *
 * - watchAuth(): one subscription that calls the page's handler for the current status and
 *   again on every change (late success after a timeout, retry, coming back online).
 * - Auth-gated pages (dashboard, trip, profile) render a full "can't reach sign-in" state
 *   with an <h1>, Retry and a link home when Keycloak is unavailable.
 * - Public pages (landing) show a small, dismissible, non-blocking notice instead.
 * - Offline is said once (UX-14): the full state, which lists the saved trips, takes over the "You are offline"
 *   banner (modules/offlineBanner.ts) and follows the connection while it is up; the notice stays away while offline,
 *   because the banner already gives the one cause.
 * All DOM is built with textContent (no innerHTML) and carries its own `lang`.
 */

import {
  initKeycloak,
  retryAuth,
  login,
  getUserInfo,
  getAuthStatus,
  getAuthUnavailableReason,
  revalidateSession,
  onAuthStatusChange,
  HOME_HREF,
  type AuthStatus,
} from './keycloak';
import { authLocale, authText, type AuthMessageKey } from './authMessages';
import type { SignUpOutcome } from './registration';
import { installEmailVerificationGate } from './verifyEmailGate';
import { clearTripCache } from '@/modules/tripCache';
import { clearCoverCache } from '@/modules/coverCache';
import { setPageShowsOffline } from '@/modules/offlineBanner';

/** What a handler may want to know about the change it is told of. */
export interface AuthChange {
  /** The user was signed in on this page and now is not: the session ended mid-use (the one notice is already up). */
  sessionEnded: boolean;
}

export type AuthHandlers = Partial<Record<AuthStatus, (change: AuthChange) => void>>;

let gateInstalled = false;

/**
 * Once signed in, any API call answering 403 `email_not_verified` raises the email
 * verification screen (src/auth/verifyEmail.ts) on every auth-gated page, and the page reloads
 * once the address is verified. Installed once per page load.
 */
function ensureVerificationGate(): void {
  if (gateInstalled) return;
  gateInstalled = true;
  installEmailVerificationGate(() => {
    const info = getUserInfo();
    return info ? { email: info.email || null, userKey: info.id } : null;
  });
}

/**
 * Start (or join) the auth check and route every status to the page's handlers.
 * Handlers run on transitions only, so each is safe to write as "render this state".
 */
export function watchAuth(handlers: AuthHandlers): () => void {
  let last: AuthStatus | null = null;
  const dispatch = (next: AuthStatus): void => {
    if (next === last) return;
    const wasAuthenticated = last === 'authenticated';
    const sessionEnded = next === 'anonymous' && wasAuthenticated;
    last = next;
    if (next === 'authenticated') {
      ensureVerificationGate();
      hideSessionEndedNotice();
    }
    // Signed in, then anonymous without the user asking: the session ended mid-use (refresh
    // refused, or signed out in another tab). Say so and offer Sign in; never redirect.
    if (sessionEnded) {
      clearTripCache(); // session over: no offline copy of the previous user's trip stays behind
      clearCoverCache(); // nor their cover pictures
      showSessionEndedNotice();
    }
    handlers[next]?.({ sessionEnded });
  };
  const off = onAuthStatusChange(dispatch);
  const settle = (): void => dispatch(getAuthStatus());
  initKeycloak().then(settle, settle);
  return off;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { className?: string; id?: string; text?: string } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.id) node.id = props.id;
  if (props.text !== undefined) node.textContent = props.text;
  return node;
}

function t(key: AuthMessageKey): string {
  return authText(key, authLocale());
}

/** Offline (the browser says so, or the failed check was classified so): the page can say that and list what is saved. */
function isOffline(): boolean {
  return getAuthUnavailableReason() === 'offline' || (typeof navigator !== 'undefined' && navigator.onLine === false);
}

function unavailableTitle(): string {
  return isOffline() ? t('offlineTitle') : t('unavailableTitle');
}

/**
 * While offline, list the trips saved on this device with a link to each (they open without a connection), right under
 * the explanation. Loaded on demand; anything else removes the list. Never throws: the state works without it.
 */
function syncSavedTrips(section: HTMLElement): void {
  const anchor = section.querySelector('[role="alert"]');
  if (!anchor) return;
  if (!isOffline()) {
    section.querySelector('.auth-saved-trips')?.remove();
    return;
  }
  void import('@/modules/offlineTrip/savedList')
    .then((m) => (isOffline() ? m.showSavedTrips(anchor) : undefined))
    .catch(() => undefined);
}

function unavailableBody(): string {
  return getAuthUnavailableReason() === 'offline' ? t('offlineBody') : t('unavailableBody');
}

/**
 * Extra line for a request that looks blocked or unreachable (timeout / network error), not
 * for "you are offline". Browsers that gate a public page's access to a private address (a
 * VPN or tailnet one) behind a permission prompt leave the page exactly in this state until
 * the prompt is answered.
 */
function localNetworkHint(): string | null {
  const reason = getAuthUnavailableReason();
  return reason === 'timeout' || reason === 'error' ? t('unavailableLocalNetwork') : null;
}

function syncLocalNetworkHint(container: Element): void {
  let node = container.querySelector('.auth-unavailable-hint');
  const text = localNetworkHint();
  if (text === null) {
    node?.remove();
    return;
  }
  if (!node) {
    node = el('p', { className: 'auth-unavailable-hint' });
    container.querySelector('.auth-unavailable-body')?.after(node);
  }
  node.textContent = text;
}

function homeHref(): string {
  return new URL(HOME_HREF, window.location.href).href;
}

/**
 * Retry button behaviour shared by the full state and the notice: one attempt at a time
 * (retryAuth dedupes too), visible busy state, and a status line when it fails again.
 */
function wireRetry(button: HTMLButtonElement, statusLine: HTMLElement): void {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = t('retrying');
    statusLine.textContent = '';
    retryAuth()
      .catch(() => {
        // Still unavailable: page stays as is; say so for screen readers too.
        if (button.isConnected) statusLine.textContent = t('stillUnavailable');
      })
      .finally(() => {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = t('retry');
      });
  });
}

// ---------------------------------------------------------------------------
// Full-page state (auth-gated pages)
// ---------------------------------------------------------------------------

const STATE_ID = 'auth-unavailable';
const PENDING_ID = 'auth-pending';

function mainEl(): HTMLElement {
  return document.getElementById('main-content') ?? document.querySelector('main') ?? document.body;
}

/** Replace the page content with the "can't reach the sign-in service" state. */
export function showAuthUnavailableState(): HTMLElement {
  hideAuthPending();
  setPageShowsOffline(true);
  followConnection();
  const main = mainEl();
  const existing = document.getElementById(STATE_ID);
  if (existing) {
    const body = existing.querySelector('.auth-unavailable-body');
    if (body) body.textContent = unavailableBody();
    const title = existing.querySelector(`#${STATE_ID}-title`);
    if (title) title.textContent = unavailableTitle();
    syncLocalNetworkHint(existing);
    syncSavedTrips(existing);
    return existing;
  }

  // Hide (not delete) the page so a late sign-in can restore it untouched.
  for (const child of Array.from(main.children)) {
    if (child instanceof HTMLElement && !child.hidden) {
      child.hidden = true;
      child.dataset['authHidden'] = '';
    }
  }

  const section = el('section', { className: 'page-card auth-unavailable', id: STATE_ID });
  section.setAttribute('aria-labelledby', `${STATE_ID}-title`);
  section.lang = authLocale();

  const alert = el('div');
  alert.setAttribute('role', 'alert');
  const heading = el('h1', { id: `${STATE_ID}-title`, text: unavailableTitle() });
  heading.tabIndex = -1;
  alert.append(heading, el('p', { className: 'auth-unavailable-body', text: unavailableBody() }));
  syncLocalNetworkHint(alert);

  const actions = el('div', { className: 'auth-unavailable-actions' });
  const retry = el('button', { className: 'btn btn-primary', text: t('retry') });
  retry.type = 'button';
  retry.id = `${STATE_ID}-retry`;
  const home = el('a', { className: 'btn btn-secondary', text: t('home') });
  home.href = homeHref();
  actions.append(retry, home);

  const statusLine = el('p', { className: 'auth-unavailable-status' });
  statusLine.setAttribute('role', 'status');

  section.append(alert, actions, statusLine);
  main.prepend(section);
  wireRetry(retry, statusLine);
  syncSavedTrips(section);
  return section;
}

/**
 * While the full state is up it says what the connection is now: going offline turns "Can't reach the sign-in
 * service" into "You're offline" with the saved trips (the banner leaves that to it), and back online the other way.
 */
let unfollowConnection: (() => void) | null = null;
function followConnection(): void {
  if (unfollowConnection || typeof window === 'undefined') return;
  const resync = (): void => { if (document.getElementById(STATE_ID)) showAuthUnavailableState(); };
  window.addEventListener('online', resync);
  window.addEventListener('offline', resync);
  unfollowConnection = () => {
    window.removeEventListener('online', resync);
    window.removeEventListener('offline', resync);
    unfollowConnection = null;
  };
}

/** Remove the unavailable state and restore whatever it hid. */
export function clearAuthUnavailableState(): void {
  unfollowConnection?.();
  setPageShowsOffline(false);
  document.getElementById(STATE_ID)?.remove();
  for (const child of Array.from(mainEl().querySelectorAll<HTMLElement>('[data-auth-hidden]'))) {
    child.hidden = false;
    delete child.dataset['authHidden'];
  }
}

/**
 * How long the first session check may run before the page says it is checking. Every page load
 * of this multi-page app re-establishes the session (docs/design/SESSION-MANAGEMENT.md section 8),
 * and on a healthy connection that answers well under this: a notice that flashes for a fraction
 * of a second is noise, so it only appears for a check that is really slow.
 */
export const AUTH_PENDING_DELAY_MS = 700;

let pendingTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Small "Checking sign-in..." line for a first check that takes longer than
 * AUTH_PENDING_DELAY_MS (and is still pending when the delay ends). Bounded by the auth timeout
 * (AUTH_INIT_TIMEOUT_MS) like the check itself. Safe to call more than once.
 */
export function showAuthPending(delayMs: number = AUTH_PENDING_DELAY_MS): void {
  if (pendingTimer !== null || document.getElementById(PENDING_ID) || document.getElementById(STATE_ID)) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    if (getAuthStatus() !== 'pending') return;
    if (document.getElementById(PENDING_ID) || document.getElementById(STATE_ID)) return;
    const line = el('p', { className: 'auth-pending', id: PENDING_ID, text: t('checking') });
    line.setAttribute('role', 'status');
    line.lang = authLocale();
    mainEl().prepend(line);
  }, delayMs);
}

export function hideAuthPending(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  document.getElementById(PENDING_ID)?.remove();
}

// ---------------------------------------------------------------------------
// Non-blocking notice (public pages)
// ---------------------------------------------------------------------------

const NOTICE_ID = 'auth-notice';
let noticeDismissed = false;
/** The page asked for the notice and has not withdrawn it; it may be held back while offline. */
let noticeWanted = false;
let noticeFollowsConnection = false;

/**
 * Offline, the "You are offline" banner already gives the one cause, so the notice is held back (UX-14) and taken
 * down when the connection drops. Back online it returns if sign-in is still unavailable for a reason of its own; when
 * the reason was only "offline", Keycloak retries by itself and the next status decides.
 */
function noticeFollowConnection(): void {
  if (noticeFollowsConnection || typeof window === 'undefined') return;
  noticeFollowsConnection = true;
  window.addEventListener('offline', () => { document.getElementById(NOTICE_ID)?.remove(); });
  window.addEventListener('online', () => {
    if (noticeWanted && getAuthStatus() === 'unavailable' && getAuthUnavailableReason() !== 'offline') showAuthNotice();
  });
}

export function showAuthNotice(): void {
  noticeWanted = true;
  noticeFollowConnection();
  if (noticeDismissed || document.getElementById(NOTICE_ID) || isOffline()) return;

  const notice = el('div', { className: 'auth-notice', id: NOTICE_ID });
  notice.setAttribute('role', 'status');
  notice.lang = authLocale();

  const text = el('p', { className: 'auth-notice-text', text: t('notice') });
  const statusLine = el('span', { className: 'auth-notice-status' });
  text.append(' ', statusLine);

  const retry = el('button', { className: 'btn btn-secondary btn-small auth-notice-retry', text: t('retry') });
  retry.type = 'button';
  const dismiss = el('button', { className: 'auth-notice-dismiss', text: '×' });
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', t('dismiss'));
  dismiss.addEventListener('click', () => {
    noticeDismissed = true;
    notice.remove();
  });

  notice.append(text, retry, dismiss);
  mainEl().prepend(notice);
  wireRetry(retry, statusLine);
}

export function hideAuthNotice(): void {
  noticeWanted = false;
  document.getElementById(NOTICE_ID)?.remove();
}

// ---------------------------------------------------------------------------
// Session-ended notice (any page, non-blocking)
// ---------------------------------------------------------------------------

const SESSION_ENDED_ID = 'session-ended-notice';

/**
 * Where the notice goes on a page that has a place of its own for it (the editor's banner area); null: the top of
 * <main>. A modal sheet that is open takes it instead (see placeSessionNotice): behind its backdrop the notice would
 * be inert and its Sign in unreachable.
 */
let sessionNoticeHost: HTMLElement | null = null;

export function setSessionNoticeHost(host: HTMLElement | null): void {
  sessionNoticeHost = host;
}

function placeSessionNotice(notice: HTMLElement): void {
  const open = document.querySelectorAll<HTMLDialogElement>('dialog[open]');
  const dialog = open.length > 0 ? open[open.length - 1]! : null;
  if (!dialog) {
    (sessionNoticeHost?.isConnected ? sessionNoticeHost : mainEl()).prepend(notice);
    return;
  }
  dialog.append(notice);
  dialog.addEventListener(
    'close',
    () => {
      if (notice.parentElement === dialog) (sessionNoticeHost?.isConnected ? sessionNoticeHost : mainEl()).prepend(notice);
    },
    { once: true },
  );
}

/**
 * "Your session ended. Sign in to continue." with a Sign in button. It does not touch the page
 * (unsaved work stays where it is) and does not redirect. Sign in returns to this very page:
 * login() remembers the current path and query (return-to).
 */
export function showSessionEndedNotice(): HTMLElement {
  // One message: this notice, or the failure piece a screen drew for the same thing (modules/failure.ts, kind
  // `session`, Sign in inside); a second request that is refused after it must not bring the notice back.
  const existing = document.getElementById(SESSION_ENDED_ID) ?? document.querySelector<HTMLElement>('.failure--session');
  if (existing) return existing;

  const notice = el('div', { className: 'auth-notice auth-notice--session', id: SESSION_ENDED_ID });
  notice.setAttribute('role', 'status');
  notice.tabIndex = -1;
  notice.lang = authLocale();
  const text = el('p', { className: 'auth-notice-text', text: t('sessionEnded') });
  const signIn = el('button', { className: 'btn btn-primary btn-small auth-notice-retry', text: t('signIn') });
  signIn.type = 'button';
  signIn.id = `${SESSION_ENDED_ID}-signin`;
  signIn.addEventListener('click', () => {
    if (signIn.disabled) return;
    signIn.disabled = true;
    login(window.location.href).catch((err: unknown) => {
      console.warn('[auth] could not start sign-in', err);
      signIn.disabled = false;
    });
  });
  const dismiss = el('button', { className: 'auth-notice-dismiss', text: '×' });
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', t('dismiss'));
  dismiss.addEventListener('click', () => notice.remove());
  notice.append(text, signIn, dismiss);
  // On a phone the notice has no Sign in of its own once the page is a guest's (the bar's item is Sign in, core.css).
  // While the session is only doubtful (Keycloak unreachable) the bar still says Account, so the button stays.
  const syncGuest = (): void => { notice.toggleAttribute('data-guest', getAuthStatus() !== 'authenticated'); };
  syncGuest();
  const off = onAuthStatusChange(() => {
    if (notice.isConnected) syncGuest();
    else off();
  });
  placeSessionNotice(notice);
  return notice;
}

// ---------------------------------------------------------------------------
// Doubtful session (a 401 while the sign-in service did not answer)
// ---------------------------------------------------------------------------

const SESSION_DOUBT_ID = 'session-doubt-notice';
/** Bounded automatic retries of the revalidation while the doubt lasts; after the last one only the button and the page lifecycle remain. */
export const SESSION_DOUBT_RETRY_MS: readonly number[] = [3000, 10000, 30000];

/**
 * A 401 arrived and Keycloak could not be asked whether the session lives (no connection, service down). That is not
 * a dead session, so the page does NOT say "session ended" and the header stays as it is: it says it cannot confirm the
 * session, with Retry, and asks again by itself after 3 s, 10 s and 30 s. When an answer comes: refused means the
 * session ended (the usual path shows the guest header and the one session notice together, and this notice goes);
 * accepted means it is fine and this notice goes. Invariant: "Your session ended" never shows while the page still
 * says signed in.
 */
export function showSessionDoubtNotice(): HTMLElement {
  const existing = document.getElementById(SESSION_DOUBT_ID);
  if (existing) return existing;

  const notice = el('div', { className: 'auth-notice auth-notice--doubt', id: SESSION_DOUBT_ID });
  notice.setAttribute('role', 'status');
  notice.lang = authLocale();
  const text = el('p', { className: 'auth-notice-text', text: t('sessionDoubt') });
  const retry = el('button', { className: 'btn btn-secondary btn-small auth-notice-retry', text: t('retry') });
  retry.type = 'button';
  const dismiss = el('button', { className: 'auth-notice-dismiss', text: '×' });
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', t('dismiss'));
  notice.append(text, retry, dismiss);

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const offStatus: { off?: () => void } = {};
  const close = (): void => {
    for (const timer of timers) clearTimeout(timer);
    offStatus.off?.();
    notice.remove();
  };
  /** Ask again. Done when the session is confirmed or ended (this notice goes); if Keycloak still does not answer it stays. */
  const attempt = async (): Promise<void> => {
    if (!notice.isConnected) return;
    const alive = await revalidateSession(true).catch(() => false);
    if (alive || getAuthStatus() !== 'authenticated') close();
  };
  retry.addEventListener('click', () => {
    if (retry.disabled) return;
    retry.disabled = true;
    void attempt().finally(() => { retry.disabled = false; });
  });
  dismiss.addEventListener('click', close);
  // Any change of status (session ended elsewhere, signed in again) makes this notice moot.
  offStatus.off = onAuthStatusChange(close);
  for (const ms of SESSION_DOUBT_RETRY_MS) timers.push(setTimeout(() => { void attempt(); }, ms));

  placeSessionNotice(notice);
  return notice;
}

export function hideSessionEndedNotice(): void {
  document.getElementById(SESSION_ENDED_ID)?.remove();
}

/** Move the keyboard focus to the notice's Sign in button (the action that follows an expired session). */
export function focusSessionEndedNotice(): void {
  const notice = document.getElementById(SESSION_ENDED_ID);
  const signIn = document.getElementById(`${SESSION_ENDED_ID}-signin`);
  // Where the bottom bar shows, the notice has no Sign in of its own (core.css): the notice itself takes the focus.
  if (signIn && getComputedStyle(signIn).display !== 'none') signIn.focus();
  else notice?.focus();
}

// ---------------------------------------------------------------------------
// Sign-up outcome notice (public pages and the dashboard prompt)
// ---------------------------------------------------------------------------

const SIGNUP_NOTICE_ID = 'signup-notice';

const SIGNUP_NOTICE_KEYS: Partial<Record<SignUpOutcome | 'unavailable', AuthMessageKey>> = {
  cancelled: 'signupCancelled',
  refused: 'signupUnavailable',
  incomplete: 'signupIncomplete',
  unavailable: 'signupUnavailable',
};

/**
 * Small, dismissible notice after a sign-up that did not complete (or could not start).
 * Same look as the auth notice; nothing for 'none'/'completed'. Returns the notice or null.
 */
export function showSignUpNotice(outcome: SignUpOutcome | 'unavailable'): HTMLElement | null {
  const key = SIGNUP_NOTICE_KEYS[outcome];
  if (!key) return null;
  document.getElementById(SIGNUP_NOTICE_ID)?.remove();

  const notice = el('div', { className: 'auth-notice', id: SIGNUP_NOTICE_ID });
  notice.setAttribute('role', 'status');
  notice.lang = authLocale();
  notice.dataset['outcome'] = outcome;
  const text = el('p', { className: 'auth-notice-text', text: t(key) });
  const dismiss = el('button', { className: 'auth-notice-dismiss', text: '×' });
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', t('dismiss'));
  dismiss.addEventListener('click', () => notice.remove());
  notice.append(text, dismiss);
  mainEl().prepend(notice);
  return notice;
}

/** Test-only. */
export function __resetAuthUIForTests(): void {
  noticeDismissed = false;
  noticeWanted = false;
  unfollowConnection?.();
  setPageShowsOffline(false);
  hideAuthPending();
}
