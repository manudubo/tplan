/**
 * The two dialogs of "Delete my account" (ACC-01), built like deleteTripDialog.ts on the Sheet primitive
 * (modules/sheet.ts, a native <dialog>):
 *
 *  1. Intro: what is erased now, what is kept and for how long, the export offered FIRST, then "Continue",
 *     which sends the person to Keycloak to sign in again (the page does that in onContinue).
 *  2. Confirm (after the round trip): type the account's e-mail, then the irreversible button.
 *
 * Accessibility: role=alertdialog, labelled and described; focus starts on the safe choice
 * (Cancel / the field), Tab stays inside, Escape closes (not while a request runs), the page behind is inert
 * and focus returns to the opener. Errors are role=alert text inside the dialog and say whether anything was
 * deleted; state is never conveyed by colour alone. One request at a time (aria-busy). Text via textContent only.
 */
import { t } from '@/i18n';
import { ApiError, deleteMyAccount, exportMyData } from '@/api/client';
import { openSheet, type SheetHandle } from '@/modules/sheet';
import { confirmationOk, exportFilename, expectedConfirmation } from '@/modules/accountDelete';
import {
  DELETE_MESSAGES,
  EXPORT_MESSAGES,
  classifyDeleteFailure,
  exportFailureMessage,
  type DeleteFailure,
} from '@/modules/accountDeleteMessages';

export const DELETE_ACCOUNT_DIALOG_ID = 'delete-account-dialog';

export interface AccountDialogDeps {
  exportData?: () => Promise<Blob>;
  remove?: (confirm: string) => Promise<{ state: 'deleted' | 'deleting' }>;
  /** Hands the file to the browser (default: a temporary link with the download attribute). */
  save?: (blob: Blob, filename: string) => void;
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Download the export; resolves with the message to show (never throws). */
export async function runExport(deps: AccountDialogDeps = {}): Promise<{ ok: boolean; message: string }> {
  try {
    const blob = await (deps.exportData ?? exportMyData)();
    (deps.save ?? saveBlob)(blob, exportFilename());
    return { ok: true, message: EXPORT_MESSAGES.ok };
  } catch (err) {
    return { ok: false, message: exportFailureMessage(err) };
  }
}

let current: { close(): void } | null = null;

/** Test-only: forget an open dialog (the Sheet's <dialog> is removed by the test's own cleanup). */
export function __resetAccountDialogsForTests(): void {
  current = null;
  document.getElementById(DELETE_ACCOUNT_DIALOG_ID)?.remove();
}

interface Shell {
  title: string;
  /** Copy wrapper (account.css styles `.delete-account-modal` paragraphs and lists). */
  body: HTMLElement;
  error: HTMLElement;
  /** Buttons for the Sheet footer; becomes the live footer element once mounted. */
  actions: DocumentFragment | HTMLElement;
  /** The alertdialog panel (set by mount): receives aria-busy and focus while a request runs. */
  modal: HTMLElement;
  sheet: SheetHandle | null;
}

function shell(title: string): Shell {
  const wrapper = document.createElement('div');
  wrapper.className = 'delete-account-modal';
  const text = document.createElement('div');
  text.id = `${DELETE_ACCOUNT_DIALOG_ID}-body`;
  const error = document.createElement('p');
  error.id = 'delete-account-error';
  error.className = 'field-error delete-account-error';
  error.setAttribute('role', 'alert');
  error.setAttribute('aria-live', 'assertive');
  wrapper.append(text, error);
  return { title, body: text, error, actions: document.createDocumentFragment(), modal: wrapper, sheet: null };
}

function para(text: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.textContent = text;
  return p;
}

function list(heading: string, items: string[]): HTMLElement {
  const section = document.createElement('section');
  section.className = 'delete-account-list';
  const h = document.createElement('h3');
  h.textContent = heading;
  const ul = document.createElement('ul');
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = item;
    ul.appendChild(li);
  }
  section.append(h, ul);
  return section;
}

function button(id: string, label: string, cls: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.id = id;
  b.className = `btn ${cls}`;
  b.textContent = label;
  return b;
}

/** Both steps are destructive: alertdialog, focus on the safe control, no backdrop dismissal, no close while busy. */
function mount(s: Shell, initial: () => HTMLElement, canClose: () => boolean, onClose: () => void): SheetHandle {
  const wrapper = s.modal;
  const sheet = openSheet({
    title: s.title,
    body: wrapper,
    footer: s.actions as DocumentFragment,
    role: 'alertdialog',
    describedBy: s.body.id,
    initialFocus: initial,
    canClose,
    onClose,
  });
  sheet.element.id = DELETE_ACCOUNT_DIALOG_ID;
  s.sheet = sheet;
  s.modal = sheet.element.querySelector<HTMLElement>('[role="alertdialog"]')!;
  s.actions = sheet.element.querySelector<HTMLElement>('.jp-sheet__footer')!;
  return sheet;
}

export interface IntroOptions {
  opener?: HTMLElement | null;
  /** The person chose to continue: start the sign-in round trip. May reject; the dialog then says so. */
  onContinue: () => Promise<void>;
}

/** Step 1. */
export function openDeleteIntroDialog(options: IntroOptions, deps: AccountDialogDeps = {}): { close(): void } {
  if (current) return current;
  const s = shell(t('accountDelete.intro.title'));
  s.body.append(
    para(t('accountDelete.intro.lead')),
    list(t('accountDelete.intro.erasedTitle'), [
      t('accountDelete.intro.erased.trips'),
      t('accountDelete.intro.erased.links'),
      t('accountDelete.intro.erased.signIn'),
    ]),
    list(t('accountDelete.intro.staysTitle'), [
      t('accountDelete.intro.stays.backups'),
      t('accountDelete.intro.stays.logs'),
      t('accountDelete.intro.stays.mail'),
    ]),
    para(t('accountDelete.intro.next')),
  );
  const status = document.createElement('p');
  status.className = 'delete-account-export-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  s.body.appendChild(status);

  // The export is an offer, not a step: a text link under the sentence that mentions it, not a third button.
  const exportBtn = button('delete-account-export', t('accountDelete.intro.export'), 'btn-link delete-account-export');
  const cancel = button('delete-account-cancel', t('common.cancel'), 'btn-secondary');
  const next = button('delete-account-continue', t('accountDelete.intro.continue'), 'btn-danger btn-danger--filled');
  s.body.insertBefore(exportBtn, status);
  s.actions.append(cancel, next);

  let busy = false;
  const setBusy = (on: boolean): void => {
    busy = on;
    for (const b of [exportBtn, cancel, next]) b.disabled = on;
    if (on) s.modal.setAttribute('aria-busy', 'true');
    else s.modal.removeAttribute('aria-busy');
  };
  const close = (): void => {
    if (busy) return;
    s.sheet?.close();
  };

  exportBtn.addEventListener('click', () => {
    if (busy) return;
    s.error.textContent = '';
    status.textContent = '';
    setBusy(true);
    s.modal.focus();
    void runExport(deps).then((r) => {
      setBusy(false);
      if (r.ok) status.textContent = r.message;
      else s.error.textContent = r.message;
      exportBtn.focus();
    });
  });
  cancel.addEventListener('click', close);
  next.addEventListener('click', () => {
    if (busy) return;
    s.error.textContent = '';
    setBusy(true);
    s.modal.focus();
    options.onContinue().catch(() => {
      setBusy(false);
      s.error.textContent = t('accountDelete.signInFailed');
      next.focus();
    });
    // On success the browser is leaving for Keycloak: the dialog stays busy until the page unloads.
  });
  // Back through the bfcache from that round trip: unlock the dialog instead of leaving it busy for ever.
  window.addEventListener('pageshow', (e) => { if (e.persisted && busy) setBusy(false); }, { once: true });

  mount(s, () => cancel, () => !busy, () => { current = null; });
  current = { close };
  return current;
}

export interface ConfirmOptions {
  /** The account's address, as the server has it. */
  email: string;
  opener?: HTMLElement | null;
  /**
   * Start the sign-in round trip again (offered when the server says the sign-in is too old or not strong enough).
   * `acrValues` is the level the server named in its 403 `step_up_required`, when it named one.
   */
  onReauth: (acrValues?: string) => Promise<void>;
  /** The server accepted the deletion; the page leaves. `pending` = 202, the last part is queued. */
  onDeleted: (pending: boolean) => void;
}

/** Step 2, after the Keycloak round trip. */
export function openDeleteConfirmDialog(options: ConfirmOptions, deps: AccountDialogDeps = {}): { close(): void } {
  if (current) return current;
  const remove = deps.remove ?? deleteMyAccount;
  const wanted = expectedConfirmation(options.email);
  const s = shell(t('accountDelete.confirm.title'));
  s.body.append(para(t(options.email.trim() === '' ? 'accountDelete.confirm.bodyWord' : 'accountDelete.confirm.bodyEmail')));
  const label = document.createElement('label');
  label.htmlFor = 'delete-account-confirm-input';
  label.className = 'delete-account-label';
  label.textContent = options.email.trim() === '' ? t('accountDelete.confirm.labelWord', { wanted }) : t('accountDelete.confirm.labelEmail');
  const hint = document.createElement('span');
  hint.id = 'delete-account-confirm-hint';
  hint.className = 'delete-account-hint';
  hint.textContent = t('accountDelete.confirm.hint', { wanted });
  const input = document.createElement('input');
  input.type = options.email.trim() === '' ? 'text' : 'email';
  input.id = 'delete-account-confirm-input';
  input.className = 'input delete-account-input';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('aria-describedby', `${hint.id} ${s.error.id}`);
  s.body.append(label, input, hint);

  const cancel = button('delete-account-cancel', t('common.cancel'), 'btn-secondary');
  const confirm = button('delete-account-confirm', t('accountDelete.confirm.submit'), 'btn-danger btn-danger--filled');
  confirm.disabled = true;
  s.actions.append(cancel, confirm);

  let busy = false;
  const close = (): void => {
    if (busy) return;
    s.sheet?.close();
  };
  const setBusy = (on: boolean): void => {
    busy = on;
    cancel.disabled = on;
    confirm.disabled = on || !confirmationOk(input.value, options.email);
    input.disabled = on;
    confirm.textContent = on ? t('common.deleting') : t('accountDelete.confirm.submit');
    if (on) s.modal.setAttribute('aria-busy', 'true');
    else s.modal.removeAttribute('aria-busy');
  };
  input.addEventListener('input', () => {
    if (!busy) confirm.disabled = !confirmationOk(input.value, options.email);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !confirm.disabled) {
      e.preventDefault();
      confirm.click();
    }
  });
  cancel.addEventListener('click', close);

  const showFailure = (kind: DeleteFailure, acrValues: string | null = null): void => {
    s.error.textContent = DELETE_MESSAGES[kind];
    s.actions.querySelector('#delete-account-reauth')?.remove();
    if (kind === 'reauth' || kind === 'stepup') {
      const again = button('delete-account-reauth', t('accountDelete.confirm.signInAgain'), 'btn-primary');
      again.addEventListener('click', () => {
        again.disabled = true;
        options.onReauth(acrValues ?? undefined).catch(() => {
          again.disabled = false;
          s.error.textContent = t('accountDelete.signInFailed');
        });
      });
      s.actions.appendChild(again);
      again.focus();
    } else {
      input.focus();
    }
  };

  confirm.addEventListener('click', () => {
    if (busy || !confirmationOk(input.value, options.email)) return;
    s.error.textContent = '';
    setBusy(true);
    s.modal.focus();
    remove(input.value.trim()).then(
      (r) => {
        busy = false;
        s.sheet?.close();
        options.onDeleted(r.state === 'deleting');
      },
      (err: unknown) => {
        setBusy(false);
        const kind = classifyDeleteFailure(err);
        if (kind === 'in_progress') {
          options.onDeleted(true);
          return;
        }
        showFailure(kind, err instanceof ApiError ? err.acrValues : null);
      },
    );
  });

  mount(s, () => input, () => !busy, () => { current = null; });
  current = { close };
  return current;
}
