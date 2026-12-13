/**
 * The part of the command palette that ships up front, on the account pages only (the landing and the demo city pages
 * never import this file): the Ctrl/Cmd+K shortcut, the top bar's Commands button, how to open the lazy chunk, and the one
 * slot where a trip page offers its destinations. Everything else is `./palette`, a separate chunk fetched on the first
 * shortcut or the first click on the button. Rules: docs/design/ux-redesign-v4/V5-B-command-palette.md.
 */
import { t } from '@/i18n';
import { pageKindFromPath } from '@/modules/searchScope';

/**
 * The palette replaces "focus the search field" for Ctrl/Cmd+K on the account pages (dashboard, trip, editor, profile),
 * where there is something to navigate to. The landing and the demo city pages keep the old behaviour: they have nothing
 * but search to offer, so the shortcut still lands in the search field there.
 */
export function paletteEnabled(pathname: string = window.location.pathname): boolean {
  return pageKindFromPath(pathname) === 'account';
}

/** The focused element, looking through shadow roots (the top bar and the search field keep their controls in one). */
export function deepActiveElement(root: Document | ShadowRoot = document): HTMLElement | null {
  let el: Element | null = root.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el instanceof HTMLElement ? el : null;
}

/** Fetch the palette chunk (once) and open it. `opener` gets the focus back on close. Rejects when the chunk cannot load. */
export function openCommandPalette(opener?: HTMLElement | null): Promise<void> {
  // Another dialog (a confirmation, the create form) is open: the palette must not stack on top of it.
  const others = Array.from(document.querySelectorAll('dialog.jp-sheet[open], .jp-sheet--fallback')).filter((d) => !d.querySelector('.jp-palette'));
  if (others.length > 0) return Promise.resolve();
  const from = opener ?? deepActiveElement();
  return import('./palette').then((m) => m.openPalette(from));
}

/** One jump target of the open trip: `index` is the stop's `destIndex`, null is the trip overview. */
export interface TripJump {
  label: string;
  index: number | null;
}

export interface TripPaletteContext {
  targets: readonly TripJump[];
  go: (index: number | null) => void;
}

let tripContext: TripPaletteContext | null = null;

/** The trip page calls this when its data is loaded and with null when it goes away. */
export function setTripPaletteContext(context: TripPaletteContext | null): void {
  tripContext = context;
}

export function getTripPaletteContext(): TripPaletteContext | null {
  return tripContext;
}

/** Styles of the Commands button, inside the top bar's shadow tree (a render of the bar replaces them, see addTrigger). */
const TRIGGER_CSS =
  '.palette-trigger:hover{color:var(--jp-text);text-decoration:underline;text-underline-offset:6px}' +
  '.palette-trigger svg{width:18px;height:18px;flex-shrink:0}' +
  '@media(max-width:899px){.palette-trigger{width:var(--jp-control-h);padding:0}' +
  '.palette-trigger span{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}}';

/**
 * Put a Commands button in front of the account area of a top bar: a quiet text control like Sign out (the bar's own
 * `.nav-auth-btn`). Under 900px only its icon shows (a 44px square; the text stays for screen readers). On phones the
 * auth area is hidden with the rest of the brand strip, so the button is too: the shortcut still works there.
 */
function addTrigger(nav: Element): void {
  const root = nav.shadowRoot;
  const area = root?.querySelector('.nav-auth');
  if (!root || !area || area.querySelector('.palette-trigger')) return;
  const style = document.createElement('style');
  style.textContent = TRIGGER_CSS;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'nav-auth-btn palette-trigger';
  button.title = t('palette.triggerTitle');
  button.setAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  button.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M4 6l6 6-6 6M12 18h8"/></svg><span></span>';
  button.querySelector('span')!.textContent = t('palette.trigger');
  // The button itself is the opener: the host element cannot take the focus back.
  button.addEventListener('click', () => void openCommandPalette(button).catch(() => undefined));
  root.append(style);
  area.prepend(button);
}

function onShortcut(e: KeyboardEvent): void {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !e.altKey && !e.shiftKey) {
    // Capture phase, before the search bar's own Cmd/Ctrl+K handler (which only focuses its field): stop it here.
    e.preventDefault();
    e.stopImmediatePropagation();
    // Already open: the shortcut closes it (through its own close button, so focus goes back to the opener).
    const close = document.querySelector<HTMLElement>('.jp-palette-panel .jp-sheet__close');
    if (close) {
      close.click();
      return;
    }
    void openCommandPalette().catch(() => document.querySelector<HTMLElement & { open?: () => Promise<void> }>('search-bar')?.open?.());
  }
}

let mounted = false;

/**
 * Turn the palette on for this document: the shortcut and the button. Called by every account page's entry; once per document
 * (the in-document handoff between dashboard, trip and editor keeps the same bar), and nothing on other pages.
 */
export function mountCommandPalette(): void {
  if (mounted || !paletteEnabled()) return;
  mounted = true;
  document.addEventListener('keydown', onShortcut, true);
  document.querySelectorAll('travel-nav').forEach(addTrigger);
  // The bar renders again when a page sets its destinations: put the button back.
  document.addEventListener('nav-render', (e) => addTrigger(e.target as Element));
}
