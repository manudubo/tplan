/**
 * Sheet: the one dialog primitive for mobile-first UI. A bottom sheet on phones, a centred card on wider screens.
 *
 * - Built on a native <dialog> opened with showModal(): focus is trapped, the page behind is inert, Escape fires
 *   `cancel`, and the top layer sits above everything (no z-index fights).
 * - Without HTMLDialogElement.showModal (old browsers) it falls back to the existing overlay + modal markup and
 *   modules/modalFocus.ts (same keyboard contract). No polyfill.
 * - Accessible name from the visible title (aria-labelledby); `role: 'alertdialog'` for destructive confirmations
 *   (focus then starts on the safest control: pass `initialFocus`).
 * - Close by Escape, by the close button (inline SVG, labelled), by the backdrop (not for alertdialog) or `close()`.
 *   Focus returns to the opener.
 * - The footer is fixed below a scrolling body, so the primary action never scrolls away. The keyboard height
 *   (`--jp-kb`, modules/viewportKeyboard.ts) lifts the sheet above the on-screen keyboard.
 * - Content is passed as DOM nodes: user text must go in with textContent, never innerHTML.
 */

import { t } from '@/i18n';
import '@/i18n/areas/sheet';
import '@/styles/sheet.css';
import { engageModalFocus, type ModalFocusHandle } from './modalFocus';
import { isMotionV2Enabled } from './motionFlag';
import { initViewportKeyboard } from './viewportKeyboard';

export interface SheetOptions {
  /** Visible heading; also the accessible name. */
  title: string;
  /** Scrolling content. */
  body: Node;
  /** Fixed footer (primary action last / trailing). Omit for a sheet without actions. */
  footer?: Node;
  /** `alertdialog` for destructive confirmations. */
  role?: 'dialog' | 'alertdialog';
  /** Where focus goes on open; defaults to the close button's neighbour: the first focusable control in the body. */
  initialFocus?: () => HTMLElement | null;
  /** Element that opened the sheet; focus returns here (defaults to the focused element at open). */
  opener?: HTMLElement | null;
  /** Id of an element inside the body that describes the dialog (aria-describedby). */
  describedBy?: string;
  /** Return false to refuse closing (a request is running). */
  canClose?: () => boolean;
  /** Called once after the sheet is closed. */
  onClose?: () => void;
  /** Extra class on the panel, for the caller's own layout. */
  className?: string;
}

export interface SheetHandle {
  /** The <dialog> (or the fallback overlay). */
  readonly element: HTMLElement;
  /** The scrolling body container. */
  readonly bodyElement: HTMLElement;
  /** Close (ignores `canClose`; the caller decided). Safe to call twice. */
  close(): void;
}

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';
const SCROLL_LOCK_CLASS = 'jp-sheet-open';
const CLOSE_ICON =
  '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>';

let counter = 0;
let lockCount = 0;

function lockScroll(): void {
  if (lockCount++ === 0) document.documentElement.classList.add(SCROLL_LOCK_CLASS);
}
function unlockScroll(): void {
  if (lockCount > 0 && --lockCount === 0) document.documentElement.classList.remove(SCROLL_LOCK_CLASS);
}

export function supportsNativeDialog(): boolean {
  return typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal === 'function';
}

export function openSheet(options: SheetOptions): SheetHandle {
  const id = `jp-sheet-${++counter}`;
  const native = supportsNativeDialog();
  const role = options.role ?? 'dialog';
  const opener = options.opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  initViewportKeyboard();

  const root: HTMLElement = document.createElement(native ? 'dialog' : 'div');
  root.id = id;
  // The panel inside carries the dialog role and name; the <dialog> box around it must not be a second, unnamed dialog.
  if (native) root.setAttribute('role', 'presentation');
  root.classList.add('jp-sheet');
  if (!native) root.classList.add('overlay', 'jp-sheet--fallback');

  const panel = document.createElement('div');
  panel.className = `jp-sheet__panel${native ? '' : ' modal'}${options.className ? ` ${options.className}` : ''}`;
  panel.setAttribute('role', role);
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', `${id}-title`);
  if (options.describedBy) panel.setAttribute('aria-describedby', options.describedBy);
  panel.tabIndex = -1;

  const header = document.createElement('div');
  header.className = 'jp-sheet__header';
  const title = document.createElement('h2');
  title.id = `${id}-title`;
  title.className = 'jp-sheet__title';
  title.textContent = options.title;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'jp-sheet__close';
  closeBtn.setAttribute('aria-label', t('sheet.close'));
  closeBtn.innerHTML = CLOSE_ICON;
  header.append(title, closeBtn);

  const body = document.createElement('div');
  body.className = 'jp-sheet__body';
  body.append(options.body);

  panel.append(header, body);
  if (options.footer) {
    const footer = document.createElement('div');
    footer.className = 'jp-sheet__footer';
    footer.append(options.footer);
    panel.append(footer);
  }
  root.append(panel);

  let closed = false;
  let focusHandle: ModalFocusHandle | null = null;

  const finish = (): void => {
    if (closed) return;
    closed = true;
    unlockScroll();
    focusHandle?.release();
    focusHandle = null;
    root.remove();
    if (native && opener?.isConnected) opener.focus();
    options.onClose?.();
  };

  // The person's own close (the close button, Escape, the backdrop). Motion v2 lets the panel slide out; the returned
  // `close()` that callers use from code stays instant, since they may open the next sheet on the next line. The motion
  // code is fetched only with the switch on, so a page that opens a sheet loads nothing more while it is off.
  const requestClose = (): void => {
    if (options.canClose && !options.canClose()) return;
    if (!isMotionV2Enabled()) {
      close();
      return;
    }
    void import('./motion').then((m) => { m.runMotionTransition('sheet', close); }, () => close());
  };

  function close(): void {
    if (closed) return;
    if (native) {
      // `close` event runs finish(); closing an already-closed dialog is a no-op, so finish directly too.
      if ((root as HTMLDialogElement).open) (root as HTMLDialogElement).close();
      finish();
    } else finish();
  }

  closeBtn.addEventListener('click', requestClose);

  const initial = (): HTMLElement | null => options.initialFocus?.() ?? body.querySelector<HTMLElement>(FOCUSABLE) ?? closeBtn;

  document.body.append(root);
  lockScroll();

  if (native) {
    const dialog = root as HTMLDialogElement;
    // Escape: stop the browser closing it when the caller refuses (request in flight).
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      requestClose();
    });
    // Chrome makes a second Escape without a user gesture in between non-cancelable, so `cancel` alone cannot keep a
    // busy dialog open: cancel the keydown itself (that stops the browser's close request) and ask ourselves.
    dialog.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      requestClose();
    });
    dialog.addEventListener('close', () => {
      // Safety net: closed by the browser while the caller refuses (request in flight): put it back.
      if (!closed && options.canClose && !options.canClose()) {
        if (!dialog.open) dialog.showModal();
        return;
      }
      finish();
    });
    // A modal <dialog> keeps the page inert but lets Tab walk past its last control into the browser's own UI (and
    // back the other way), which is not the contract callers and their tests rely on: wrap inside the panel.
    dialog.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => !el.closest('[hidden]'));
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !panel.contains(active) || active === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !panel.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    });
    // Backdrop click: the dialog box is the full-screen flex container, the panel sits inside it.
    // Only when the press AND the release were on the backdrop: a text selection dragged out of a field and let go
    // outside the panel must not close the dialog (it would lose what was typed).
    if (role === 'dialog') {
      let downOnBackdrop = false;
      dialog.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === dialog; });
      dialog.addEventListener('click', (e) => {
        const intended = e.target === dialog && downOnBackdrop;
        downOnBackdrop = false;
        if (intended) requestClose();
      });
    }
    dialog.showModal();
    initial()?.focus();
  } else {
    const siblings = (): Element[] => Array.from(document.body.children).filter((el) => el !== root && el.tagName !== 'SCRIPT');
    focusHandle = engageModalFocus({
      modal: panel,
      initialFocus: initial,
      inertTargets: siblings,
      canClose: () => !options.canClose || options.canClose(),
      requestClose: close,
    });
  }

  return { element: root, bodyElement: body, close };
}
