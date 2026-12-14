/**
 * Confirmation dialog for deleting a trip (opened from the trip editor's "Danger zone").
 *
 * - Built on the Sheet primitive (modules/sheet.ts): a native <dialog>, role=alertdialog, labelled by its title and
 *   described by the consequences text; focus starts on Cancel (the safe choice), Tab stays inside, Escape and
 *   Cancel close it (not while the request runs), focus returns to the opener. Phones get a bottom sheet.
 * - One request at a time: the confirm button is disabled and aria-busy while DELETE runs, so a
 *   double click or Enter sends once.
 * - Errors stay in the dialog (role=alert) and never leave it stuck: the buttons come back so the
 *   user can retry or cancel. 401 is already handled by the API client (session notice, no
 *   redirect, docs/design/SESSION-MANAGEMENT.md); the dialog only says what to do next.
 * - Built with textContent only (the trip name is user text).
 */

import { plural, t, tNodes } from '@/i18n';
import { ApiError, deleteTrip } from '@/api/client';
import { isStaleTrip } from '@/api/statusCompat';
import { openSheet } from '@/modules/sheet';

export const DELETE_TRIP_DIALOG_ID = 'delete-trip-dialog';

export interface TripLoss {
  cities: number;
  days: number;
  places: number;
}

export interface DeleteTripDialogOptions {
  tripId: string;
  name: string;
  /** What the trip holds, to say what is lost. */
  loss: TripLoss;
  /** Element that opened the dialog; focus returns here when it closes without deleting. */
  opener?: HTMLElement | null;
  /** Called once, after the server confirmed the deletion (the dialog is already closed). */
  onDeleted: () => void;
}

export interface DeleteTripDeps {
  remove?: (tripId: string) => Promise<void>;
}

export interface DeleteTripHandle {
  close(): void;
}

/** "It has 2 destinations, 3 days with plans and 5 places." (what the deletion removes). */
export function describeLoss(loss: TripLoss): string {
  if (loss.cities === 0 && loss.places === 0) return t('editor.del.lossNone');
  return t('editor.del.loss', { destinations: plural('editor.count.destinations', loss.cities), days: plural('common.days', loss.days), places: plural('editor.count.places', loss.places) });
}

/** What to tell the user when DELETE failed. Never empty, never the raw server text. */
export function deleteTripErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return t('editor.del.err401');
    if (err.status === 403 || err.status === 404) {
      return t('editor.del.err403');
    }
    // 409, or 412 for a stale If-Match with API_STATUS_V2 (BE-08 point 7, phase A).
    if (err.status === 409 || isStaleTrip(err)) return t('editor.del.err409');
    if (err.status === 429) return t('editor.del.err429');
    return t('editor.del.errOther');
  }
  return t('common.network');
}

let openHandle: DeleteTripHandle | null = null;

export function openDeleteTripDialog(options: DeleteTripDialogOptions, deps: DeleteTripDeps = {}): DeleteTripHandle {
  if (openHandle) return openHandle;
  const remove = deps.remove ?? deleteTrip;
  const name = options.name.trim() || t('editor.del.untitled');
  let busy = false;

  // Copy wrapper: `delete-trip-modal` keeps the paragraph rhythm of the old card (main.css).
  const body = document.createElement('div');
  body.className = 'delete-trip-modal';
  const text = document.createElement('div');
  text.id = `${DELETE_TRIP_DIALOG_ID}-body`;
  const lead = document.createElement('p');
  const strong = document.createElement('strong');
  strong.className = 'delete-trip-name';
  strong.textContent = `“${name}”`;
  lead.append(...tNodes('editor.del.about', { name: strong, loss: describeLoss(options.loss) }));
  const warn = document.createElement('p');
  warn.textContent = t('editor.del.warn');
  text.append(lead, warn);

  const error = document.createElement('p');
  error.className = 'field-error delete-trip-error';
  error.id = `${DELETE_TRIP_DIALOG_ID}-error`;
  error.setAttribute('role', 'alert');
  error.setAttribute('aria-live', 'assertive');
  body.append(text, error);

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.id = 'delete-trip-cancel';
  cancel.className = 'btn btn-secondary';
  cancel.textContent = t('common.cancel');

  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.id = 'delete-trip-confirm';
  confirm.className = 'btn btn-danger btn-danger--filled';
  confirm.textContent = t('editor.del.confirm');

  const footer = document.createDocumentFragment();
  footer.append(cancel, confirm);

  // Destructive: alertdialog, focus on Cancel (the safe choice), no backdrop dismissal (Sheet), no close while DELETE runs.
  const sheet = openSheet({
    title: t('editor.del.title'),
    body,
    footer,
    role: 'alertdialog',
    describedBy: text.id,
    initialFocus: () => cancel,
    opener: options.opener,
    canClose: () => !busy,
    onClose: () => { openHandle = null; },
  });
  sheet.element.id = DELETE_TRIP_DIALOG_ID;
  const panel = sheet.element.querySelector<HTMLElement>('[role="alertdialog"]')!;

  function setBusy(on: boolean): void {
    busy = on;
    confirm.disabled = on;
    cancel.disabled = on;
    confirm.textContent = on ? t('editor.del.deleting') : t('editor.del.confirm');
    if (on) confirm.setAttribute('aria-busy', 'true');
    else confirm.removeAttribute('aria-busy');
  }

  confirm.addEventListener('click', () => {
    if (busy || !openHandle) return;
    error.textContent = '';
    setBusy(true);
    panel.focus(); // a disabled button cannot keep focus; keep it inside the dialog
    remove(options.tripId).then(
      () => {
        // The trip is gone whether or not the dialog is still open: the callback never depends on the UI.
        busy = false;
        sheet.close();
        options.onDeleted();
      },
      (err: unknown) => {
        if (!openHandle) return;
        setBusy(false);
        error.textContent = deleteTripErrorMessage(err);
        confirm.focus();
      },
    );
  });
  cancel.addEventListener('click', () => { if (!busy) sheet.close(); });

  openHandle = { close: () => { if (!busy) sheet.close(); } };
  return openHandle;
}
