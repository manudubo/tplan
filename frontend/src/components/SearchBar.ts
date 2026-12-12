import { getAuthStatus, onAuthStatusChange } from '@/auth/keycloak';
import { pageKindFromPath, resolveSearchScope, scopeLabels } from '@/modules/searchScope';
import { locale, t } from '@/i18n';
import { SEARCH_BAR_CSS } from './searchBarStyles';
import type { SearchPanel } from './searchPanel';

/** Interactions that wake the search: the first of them loads the panel, and is replayed to it. */
type FirstEvent = 'focus' | 'click' | 'input';

/**
 * <search-bar>: the search field in the navigation row.
 *
 * Only the field itself ships up front: a 46px icon square (a real <input>, so it is focusable,
 * labelled and tappable from the first paint). The search code, the itinerary index and the
 * results styles are a separate chunk (searchPanel.ts) fetched on the first focus, click, typing,
 * hover or Cmd/Ctrl + K. Nothing here executes inline script, and the chunk is not preloaded.
 *
 * Place it as `<search-bar slot="search">` inside `<travel-nav>`: the nav row has a slot for it.
 */
class SearchBar extends HTMLElement {
  private shadow: ShadowRoot;
  private panel: SearchPanel | null = null;
  private loading: Promise<void> | null = null;
  private pending: FirstEvent | null = null;
  private offAuth: (() => void) | null = null;
  private cleanups: Array<() => void> = [];

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
  }

  connectedCallback(): void {
    this.lang = locale(); // pages that are not translated as a whole keep lang="en" on <html>
    this.render();
    this.wire();
  }

  disconnectedCallback(): void {
    this.cleanups.forEach((fn) => fn());
    this.cleanups = [];
    this.panel?.stop();
    this.panel = null;
    this.loading = null;
    this.pending = null;
  }

  /**
   * Load the search code and attach it to this field. Safe to call any number of times: the
   * chunk is fetched once. Resolves when the panel is running (or the load failed; the next
   * interaction tries again).
   */
  public activate(first?: FirstEvent): Promise<void> {
    if (first) this.pending = first;
    if (this.loading) return this.loading;
    this.loading = import('./searchPanel')
      .then(({ SearchPanel }) => {
        if (!this.isConnected) return;
        const input = this.shadow.querySelector('.search-input');
        const replay = this.pending ?? (this.shadow.activeElement === input ? 'focus' : undefined);
        this.pending = null;
        this.offAuth?.();
        this.offAuth = null;
        this.panel = new SearchPanel(this, this.shadow);
        this.panel.start(replay);
      })
      .catch(() => {
        this.loading = null;
      });
    return this.loading;
  }

  /**
   * Open the search and put the caret in its field. On phones the collapsed field is hidden in the header (the
   * bottom bar's Search item is the way in: searchBarStyles.ts), so it must be revealed before it can take focus.
   * Focus comes first and synchronously, inside the tap, so the on-screen keyboard rises on iOS.
   */
  public open(): Promise<void> {
    const input = this.shadow.querySelector<HTMLInputElement>('.search-input');
    const container = this.shadow.querySelector('.search-container');
    container?.classList.add('expanded');
    input?.focus();
    // Refocus once the panel runs, but only if it is still open: a hidden field must never take the focus back.
    return this.activate('focus').then(() => {
      if (container?.classList.contains('expanded')) input?.focus();
    });
  }

  private scopeLabels(): ReturnType<typeof scopeLabels> & { scope: string } {
    const scope = resolveSearchScope(pageKindFromPath(window.location.pathname), getAuthStatus());
    return { ...scopeLabels(scope), scope };
  }

  private render(): void {
    const labels = this.scopeLabels();
    this.shadow.innerHTML = `
      <style>${SEARCH_BAR_CSS}</style>
      <div class="search-container" role="search" data-scope="${labels.scope}">
        <div class="search-input-wrapper">
          <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/>
            <path d="M21 21l-4.35-4.35"/>
          </svg>
          <input
            type="search"
            enterkeyhint="search"
            inputmode="search"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="search-input"
            placeholder="${labels.placeholder}"
            aria-label="${labels.ariaLabel}"
            role="combobox"
            aria-expanded="false"
            aria-controls="search-listbox"
            aria-autocomplete="list"
            autocomplete="off"
          >
          <button class="clear-btn" type="button" aria-label="${t('search.clear')}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"/>
              <line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>

        <div class="search-dropdown" id="search-dropdown">
          <div class="search-scope"></div>
          <ul class="search-results" id="search-listbox" role="listbox" aria-label="${t('search.results')}"></ul>
          <div class="search-extra"></div>
        </div>
        <div class="sr-only" role="status" aria-live="polite" id="search-live"></div>
      </div>
    `;
  }

  /**
   * Phones: the open search is a full-screen sheet, so it goes in the top layer (a manual popover). The nav
   * host is a stacking context (view-transition-name) and the page content after it would otherwise paint over
   * the results, hiding the focused row (WCAG 2.2 SC 2.4.11). Synced from the `expanded` class, which both
   * this file and the lazy panel toggle. No popover support: the plain fixed layout stays (CSS).
   */
  private sheetOnPhones(container: HTMLElement): void {
    if (typeof container.showPopover !== 'function' || typeof window.matchMedia !== 'function') return;
    const phone = window.matchMedia('(max-width: 599px)');
    const sync = (): void => {
      const want = phone.matches && container.classList.contains('expanded');
      const has = container.hasAttribute('popover');
      try {
        if (want && !has) {
          container.setAttribute('popover', 'manual');
          container.showPopover();
        } else if (!want && has) {
          container.hidePopover();
          container.removeAttribute('popover');
        }
      } catch {
        container.removeAttribute('popover');
      }
    };
    const observer = new MutationObserver(sync);
    observer.observe(container, { attributes: true, attributeFilter: ['class'] });
    phone.addEventListener('change', sync);
    this.cleanups.push(() => {
      observer.disconnect();
      phone.removeEventListener('change', sync);
    });
  }

  private wire(): void {
    const input = this.shadow.querySelector<HTMLInputElement>('.search-input');
    const container = this.shadow.querySelector<HTMLElement>('.search-container');
    if (!input || !container) return;

    const on = (type: FirstEvent): void => {
      container.classList.add('expanded');
      void this.activate(type);
    };
    input.addEventListener('focus', () => on('focus'));
    input.addEventListener('click', () => on('click'));
    input.addEventListener('input', () => on('input'));
    this.sheetOnPhones(container);
    // Warm the chunk on hover so it is usually there by the time the click lands.
    this.addEventListener('pointerenter', () => void this.activate());

    // Tabbing away before the panel is running: fold back (the panel does it once it is).
    this.shadow.addEventListener('focusout', (e) => {
      const next = (e as FocusEvent).relatedTarget as Node | null;
      if (!this.panel && next && !this.contains(next) && !this.shadow.contains(next)) {
        container.classList.remove('expanded');
      }
    });

    // Cmd/Ctrl + K focuses the field from anywhere; the focus wakes the search.
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        container.classList.add('expanded'); // a hidden field (phones) cannot take focus
        input.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    this.cleanups.push(() => document.removeEventListener('keydown', onKey));

    // The label names what is searched, which depends on the sign-in state. Once the panel
    // runs it keeps the labels itself (activate() drops this subscription).
    this.offAuth = onAuthStatusChange(() => {
      const labels = this.scopeLabels();
      input.setAttribute('placeholder', labels.placeholder);
      input.setAttribute('aria-label', labels.ariaLabel);
      container.setAttribute('data-scope', labels.scope);
    });
    this.cleanups.push(() => this.offAuth?.());
  }
}

customElements.define('search-bar', SearchBar);

export default SearchBar;
