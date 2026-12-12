/**
 * One piece for "this could not be done", by kind of failure (WP-03, docs/design/mobile-ux-v2/WP-03-errors.md).
 *
 * Five kinds, the same words wherever they show: no connection (`network`), the server answered with an error
 * (`server`), a third-party service the server asked did not answer (`upstream`: the news source, the place search;
 * UX-01, never "check your connection" for it), too many requests (`rate`, with the Retry-After seconds when the
 * server said them) and an expired session (`session`, with Sign in inside). A screen supplies only what is its own: the heading ("We couldn't load
 * your trips"), an optional reassuring note and the action to run again.
 *
 * `classifyFailure` reads an error from api/client.ts (ApiError), modules/boundedFetch.ts (FetchStatusError,
 * timeouts) or fetch itself (TypeError); `renderFailure` builds the block; `failureText` is just the sentence,
 * for the places that only have a line (the create-trip form).
 */

import '@/i18n/areas/failure';
import '@/styles/failure.css';
import { t, plural, formatDateTime } from '@/i18n';

export type FailureKind = 'network' | 'server' | 'upstream' | 'rate' | 'session';

/** `code` of an API error that blames a third-party service (backend/src/routes/geocode.ts UPSTREAM_UNAVAILABLE). */
const UPSTREAM_CODE = 'upstream_unavailable';

export interface Failure {
  kind: FailureKind;
  /** Seconds the server asked to wait (Retry-After) for kind `rate`; null when it did not say. */
  retryAfterSec: number | null;
}

/**
 * From this wait on, the words give the clock time and the minutes ("you can try again in 58 minutes (3:04 AM)") and
 * the held button counts minutes. The wait itself is never shortened (UX-02): a shorter promise than the server's
 * Retry-After sends the person into the same limit again.
 */
export const LONG_WAIT_SEC = 120;

export function classifyFailure(err: unknown): Failure {
  const e = typeof err === 'object' && err !== null ? (err as { status?: unknown; code?: unknown; retryAfterSec?: unknown; name?: unknown }) : null;
  const status = typeof e?.status === 'number' ? e.status : null;
  if (status === 401) return { kind: 'session', retryAfterSec: null };
  if (status === 429) {
    const raw = typeof e?.retryAfterSec === 'number' && Number.isFinite(e.retryAfterSec) ? Math.ceil(e.retryAfterSec) : 0;
    return { kind: 'rate', retryAfterSec: raw > 0 ? raw : null };
  }
  if (status !== null) return { kind: e?.code === UPSTREAM_CODE ? 'upstream' : 'server', retryAfterSec: null };
  // No HTTP answer at all: the request never got there (offline, DNS, CORS, a timeout the page set itself).
  const unreached = err instanceof TypeError || e?.name === 'TimeoutError' || e?.name === 'AbortError' || e?.name === 'NetworkError';
  if (unreached || (typeof navigator !== 'undefined' && navigator.onLine === false)) return { kind: 'network', retryAfterSec: null };
  // Something else went wrong after the server answered (an unreadable body): not the user's connection.
  return { kind: 'server', retryAfterSec: null };
}

/** The sentence for a failure, the same on every screen. `now` places a long wait on the clock (tests). */
export function failureText(failure: Failure, now: number = Date.now()): string {
  switch (failure.kind) {
    case 'network': return t('failure.network');
    case 'server': return t('failure.server');
    case 'upstream': return t('failure.upstream');
    case 'session': return t('failure.session');
    case 'rate': {
      const wait = failure.retryAfterSec;
      if (!wait) return t('failure.rateNoWait');
      if (wait < LONG_WAIT_SEC) return plural('failure.rate', wait);
      // Rounded up to the minute, like the count, so "in 59 minutes (3:05)" agree and 3:05 is never too early.
      const at = Math.ceil((now + wait * 1000) / 60_000) * 60_000;
      const time = formatDateTime(new Date(at), { hour: 'numeric', minute: '2-digit' });
      return plural('failure.rateUntil', Math.ceil(wait / 60), { time });
    }
  }
}

export interface FailureView {
  failure: Failure;
  /** What could not be done, in the screen's own words ("We couldn't load your trips"). */
  heading: string;
  headingTag?: 'h1' | 'h2' | 'p';
  /** A line after the sentence that is true on this screen ("Your trips are safe."). */
  note?: string;
  /** Replaces the shared sentence (a 403 the server explained itself). */
  body?: string;
  /** Show the heading only: another notice on the page already says the sentence (the expired-session notice). */
  headingOnly?: boolean;
  /** Runs the failed action again. Not offered for an expired session: Sign in comes first. */
  onRetry?: () => void;
  /** Starts the sign-in; offered inside the piece for an expired session. */
  onSignIn?: () => void;
  /** Extra controls after the main one (a "Back" link). */
  extra?: HTMLElement[];
  /**
   * The piece is the whole content of a screen (the dashboard list, the trip page): on a phone it fills about half
   * the screen and its buttons sit at the bottom of it, where the thumb is, instead of right under the sentence.
   */
  page?: boolean;
  id?: string;
  className?: string;
  actionsClass?: string;
  retryId?: string;
  signInId?: string;
  retryLabel?: string;
  /** Hold the retry button (disabled, counting down) for the Retry-After seconds. Default true. */
  waitForRetryAfter?: boolean;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/**
 * The failure block: role=alert, heading, the shared sentence, an optional note and the actions. Sign in (expired
 * session) or Try again (the rest) is the first button; with a Retry-After the retry button counts down and
 * enables itself, so the person is told how long and cannot press into the limit.
 */
export function renderFailure(view: FailureView): HTMLElement {
  const root = node('div', ['failure', `failure--${view.failure.kind}`, view.page ? 'failure--page' : '', view.className].filter(Boolean).join(' '));
  if (view.id) root.id = view.id;
  root.dataset['failure'] = view.failure.kind;
  root.setAttribute('role', 'alert');
  root.tabIndex = -1;

  root.append(node(view.headingTag ?? 'h2', 'failure-title', view.heading));
  if (!view.headingOnly) root.append(node('p', 'failure-body', view.body ?? failureText(view.failure)));
  if (view.note) root.append(node('p', 'failure-note', view.note));

  const actions = node('div', ['failure-actions', view.actionsClass].filter(Boolean).join(' '));
  if (view.failure.kind === 'session') {
    if (view.onSignIn) {
      const signIn = node('button', 'btn btn-primary failure-signin', t('nav.signIn'));
      signIn.type = 'button';
      if (view.signInId) signIn.id = view.signInId;
      signIn.addEventListener('click', view.onSignIn);
      actions.append(signIn);
    }
  } else if (view.onRetry) {
    const retry = node('button', 'btn btn-primary failure-retry', t('common.tryAgain'));
    retry.type = 'button';
    if (view.retryId) retry.id = view.retryId;
    if (view.retryLabel) retry.setAttribute('aria-label', view.retryLabel);
    retry.addEventListener('click', view.onRetry);
    actions.append(retry);
    const wait = view.failure.kind === 'rate' && view.waitForRetryAfter !== false ? view.failure.retryAfterSec : null;
    if (wait) holdRetry(retry, wait);
  }
  if (view.extra) actions.append(...view.extra);
  if (actions.childElementCount > 0) root.append(actions);
  return root;
}

/**
 * Disable `button` for `seconds`, showing "Try again in 12 s", or "Try again in 58 min" for a long wait (not live: only
 * the button text changes), then restore it. Counted against the clock, not by ticks, so a background tab that slows
 * the timer never enables the button early or late. Exported for screens that build their own retry button.
 */
export function holdRetry(button: HTMLButtonElement, seconds: number): void {
  const label = button.textContent ?? '';
  const until = Date.now() + seconds * 1000;
  const paint = (left: number): void => {
    button.textContent = seconds >= LONG_WAIT_SEC
      ? t('failure.retryInMin', { n: Math.ceil(left / 60) })
      : t('failure.retryIn', { n: left });
  };
  button.disabled = true;
  paint(seconds);
  const timer = setInterval(() => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left > 0 && button.isConnected) { paint(left); return; }
    clearInterval(timer);
    button.disabled = false;
    button.textContent = label;
  }, 1000);
}

/**
 * Put the keyboard focus where the person's action was: the first usable button of the piece (Try again, Sign in),
 * or the piece itself while the only button is still counting down. Without it the focus falls to the body when the
 * control that was pressed is replaced (D-03).
 */
export function focusFailure(root: HTMLElement): void {
  const primary = root.querySelector<HTMLElement>('.failure-actions > .btn');
  const unusable = !primary || (primary instanceof HTMLButtonElement && primary.disabled) || getComputedStyle(primary).display === 'none';
  (unusable ? root : primary).focus();
}
