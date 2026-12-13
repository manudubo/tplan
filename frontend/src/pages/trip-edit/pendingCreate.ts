/**
 * Optimistic trip creation (V4-05). The dashboard validates the form, stores the values here and navigates to
 * `trip-edit.html?pending=1` at once; the editor page calls POST /trips itself (the dashboard page is gone by then, a
 * request of it would be cancelled) and, when the trip exists, swaps the address to `?tripId=N` and opens the editor with the
 * trip the API answered with (no second GET).
 *
 * What the person sees meanwhile: their trip's name and dates and one sentence ("Setting up ..."), immediately. On failure:
 * the shared sentence of the failure kind, "What you typed is kept.", Try again and Back to dashboard. The values stay in
 * sessionStorage until the trip exists, so a retry or a reload never loses them. Marked `sent` just before the request, so a
 * reload while it was in flight says "we can't tell" instead of silently creating a second trip.
 */
import { t, formatDay } from '@/i18n';
import '@/i18n/areas/failure';
import { classifyFailure, failureText, holdRetry } from '@/modules/failure';
import { clearPendingTrip, markPendingSent, type PendingDestination, type PendingTrip } from '@/modules/pendingTrip';
import type { ApiDestination, ApiTrip } from '@/types';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function datesLine(p: PendingTrip): string {
  if (!p.start_date && !p.end_date) return '';
  const fmt = (iso: string | null): string => (iso ? formatDay(iso, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  return [fmt(p.start_date), fmt(p.end_date)].filter(Boolean).join(' - ');
}

export interface CreateHandlers {
  create(trip: PendingTrip): Promise<ApiTrip>;
  /**
   * REF-03: add the place chosen in the create dialog as the trip's first stop (POST /trips/:id/destinations), after the trip
   * exists. A failure here never creates the trip again: the editor opens without the stop and says so.
   */
  addDestination?(trip: ApiTrip, destination: PendingDestination): Promise<ApiDestination>;
  /** The trip exists (before its first stop is added): put its id in the address, so a reload opens it instead of asking again. */
  onTripExists?(trip: ApiTrip): void;
  /** The trip exists: open the editor with it. `destinationFailed`: the city of a chosen first stop that was not saved. */
  onCreated(trip: ApiTrip, destinationFailed?: string | null): void;
  /** "Back to dashboard". */
  onBack(): void;
  /** When given, the working state is one status line in this host (the editor's skeleton shows the name and dates). */
  statusHost?: HTMLElement;
  /** Called when the card for a failure replaces the skeleton. */
  onFailed?(): void;
}

/**
 * Show the creating screen in `host` and run the creation. Resolves when the screen is gone (success) or settled on an
 * error; Try again runs it again. One request at a time.
 */
export function runPendingCreate(host: HTMLElement, pending: PendingTrip & { sent?: boolean }, h: CreateHandlers): void {
  let busy = false;
  const section = el('section', 'page-card te-creating');
  section.id = 'te-creating';
  section.setAttribute('aria-labelledby', 'te-creating-title');
  // The page's one h1 is the trip's name in the editor bar (trip-edit.html, painted from the typed values): the card goes
  // under that bar and titles itself with an h2, so the outline reads "Lisbon" > "We couldn't create the trip" (UX-02).
  const place = (): void => {
    const bar = host.querySelector(':scope > .te-bar');
    if (bar) bar.after(section);
    else host.prepend(section);
  };
  place();

  /** `waitSec`: the server's Retry-After of a rate limit; Try again stays held, counting down, until then (UX-02). */
  const draw = (state: 'working' | 'failed', message = '', waitSec: number | null = null): void => {
    if (state === 'working' && h.statusHost) {
      const status = el('p', 'te-creating-status', t('editor.creating.title'));
      status.setAttribute('role', 'status');
      section.replaceChildren(status);
      section.className = 'te-creating-line';
      h.statusHost.append(section);
      return;
    }
    section.className = 'page-card te-creating';
    if (section.parentElement !== host) place();
    if (state === 'failed') h.onFailed?.();
    const title = el('h2', undefined, state === 'working' ? t('editor.creating.title') : t('editor.creating.failedTitle'));
    title.id = 'te-creating-title';
    title.tabIndex = -1;
    const summary = el('p', 'te-creating-summary');
    const name = el('strong', undefined, pending.name);
    summary.append(name);
    const dates = datesLine(pending);
    if (dates) summary.append(el('span', 'te-creating-dates', dates));
    const children: HTMLElement[] = [title, summary];
    if (state === 'working') {
      const status = el('p', 'te-creating-status', t('editor.creating.body'));
      status.setAttribute('role', 'status');
      children.push(status);
    } else {
      const error = el('p', 'te-creating-error', message);
      error.id = 'te-creating-error';
      error.setAttribute('role', 'alert');
      const actions = el('div', 'te-creating-actions');
      const retry = el('button', 'btn btn-primary', t('common.tryAgain'));
      retry.type = 'button';
      retry.id = 'te-creating-retry';
      retry.addEventListener('click', () => { void attempt(); });
      const back = el('button', 'btn btn-secondary', t('editor.creating.back'));
      back.type = 'button';
      back.addEventListener('click', h.onBack);
      actions.append(retry, back);
      children.push(error, actions);
      if (waitSec) holdRetry(retry, waitSec);
    }
    section.replaceChildren(...children);
    if (state === 'failed') title.focus();
  };

  const attempt = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    draw('working');
    markPendingSent();
    try {
      const trip = await h.create({ name: pending.name, description: pending.description, start_date: pending.start_date, end_date: pending.end_date });
      clearPendingTrip();
      h.onTripExists?.(trip);
      let opened = trip;
      let destinationFailed: string | null = null;
      const dest = pending.destination;
      if (dest && h.addDestination) {
        try {
          const stop = await h.addDestination(trip, dest);
          opened = { ...trip, destinations: [...(trip.destinations ?? []), stop] };
        } catch {
          destinationFailed = dest.city_name;
        }
      }
      section.remove();
      if (destinationFailed) h.onCreated(opened, destinationFailed);
      else h.onCreated(opened);
    } catch (err) {
      const failure = classifyFailure(err);
      draw('failed', `${failureText(failure)} ${t('failure.kept')}`, failure.kind === 'rate' ? failure.retryAfterSec : null);
    } finally {
      busy = false;
    }
  };

  if (pending.sent) {
    // The page was reloaded while the request was in flight: it may have been created. Say so, do not create again unasked.
    draw('failed', t('editor.creating.unconfirmed', { name: pending.name }));
    return;
  }
  void attempt();
}
