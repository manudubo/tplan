/**
 * "Your trip is ready, but Kyoto was not added" (UX-03, 2026-12-12 audit). The create dialog (REF-03) makes the trip and then
 * adds the chosen place as its first stop; when the second call fails the trip exists without its stop. Before, the dashboard
 * dropped that silently and the optimistic create showed a toast with no reason and no way back.
 *
 * Now the editor shows one banner, in the editor's own banner style, above its save banners:
 *   - what happened, with the city's name;
 *   - why, in the shared words of the failure kind (modules/failure.ts: no connection, the place search service is down
 *     (`upstream_unavailable`), too many requests with the server's Retry-After, the server) or the trip is full
 *     (`trip_quota_exceeded`, serverIssues.quotaText);
 *   - Try again, held and counting down for a Retry-After, with the same Idempotency-Key as the failed request so a stop the
 *     server did make is never made twice. Not offered when it cannot help: a full trip, an expired session (its own notice
 *     has Sign in);
 *   - Dismiss, and the way by hand ("Add a destination").
 *
 * A retry that works removes the banner and hands the new stop to `onAdded` (the editor opens on it).
 */
import { t } from '@/i18n';
import '@/i18n/areas/editor';
import '@/i18n/areas/failure';
import { classifyFailure, failureText, holdRetry } from '@/modules/failure';
import { quotaText } from '@/modules/serverIssues';
import { stopErrorOf, type StopError } from '@/modules/pendingTrip';
import type { ApiDestination } from '@/types';

export interface FirstStopNoticeOptions {
  /** The city the person chose ("Kyoto"). */
  city: string;
  error: StopError;
  /** POST /trips/:id/destinations again, with the same body and Idempotency-Key. */
  add(): Promise<ApiDestination>;
  /** The stop exists now: open the editor on it. */
  onAdded(stop: ApiDestination): void | Promise<void>;
}

/** A StopError as the shared helpers read errors (classifyFailure, quotaText are duck-typed). */
function asError(e: StopError): unknown {
  return {
    ...(e.status !== null ? { status: e.status } : {}),
    code: e.code ?? undefined,
    retryAfterSec: e.retryAfterSec ?? undefined,
    quota: e.quota,
    ...(e.unreached ? { name: 'NetworkError' } : {}),
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The why of the banner and whether trying again can help. Exported for the tests. */
export function firstStopReason(e: StopError): { text: string; retry: boolean; waitSec: number | null } {
  const err = asError(e);
  const quota = quotaText(err);
  if (quota) return { text: quota, retry: false, waitSec: null };
  const failure = classifyFailure(err);
  return {
    text: failureText(failure),
    retry: failure.kind !== 'session',
    waitSec: failure.kind === 'rate' ? failure.retryAfterSec : null,
  };
}

/** Build the banner (its own host, `#te-first-stop`); the caller puts it in the page. */
export function firstStopNotice(opts: FirstStopNoticeOptions): HTMLElement {
  const host = el('div', 'te-banners te-first-stop');
  host.id = 'te-first-stop';
  let busy = false;

  const draw = (error: StopError, focus: boolean): void => {
    const reason = firstStopReason(error);
    const banner = el('div', 'te-banner te-banner--error');
    banner.setAttribute('role', 'alert');
    const text = el('div', 'te-banner-text');
    text.append(el('strong', undefined, t('firstStop.title', { city: opts.city })), el('span', undefined, reason.text));
    text.append(el('span', undefined, t('firstStop.byHand')));
    const actions = el('div', 'te-banner-actions');
    let retry: HTMLButtonElement | null = null;
    if (reason.retry) {
      retry = el('button', 'btn btn-primary btn-small', t('firstStop.retry', { city: opts.city }));
      retry.type = 'button';
      retry.id = 'first-stop-retry';
      retry.addEventListener('click', () => { void attempt(); });
      actions.append(retry);
      if (reason.waitSec) holdRetry(retry, reason.waitSec);
    }
    const dismiss = el('button', 'btn btn-secondary btn-small', t('common.dismiss'));
    dismiss.type = 'button';
    dismiss.id = 'first-stop-dismiss';
    dismiss.addEventListener('click', () => { host.remove(); });
    actions.append(dismiss);
    banner.append(text, actions);
    host.replaceChildren(banner);
    if (focus) (retry && !retry.disabled ? retry : dismiss).focus();
  };

  const attempt = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    const working = el('div', 'te-banner');
    working.setAttribute('role', 'status');
    working.append(el('span', undefined, t('firstStop.adding', { city: opts.city })));
    host.replaceChildren(working);
    let stop: ApiDestination;
    try {
      stop = await opts.add();
    } catch (err) {
      busy = false;
      draw(stopErrorOf(err), true);
      return;
    }
    busy = false;
    host.remove();
    await opts.onAdded(stop);
  };

  draw(opts.error, false);
  return host;
}
