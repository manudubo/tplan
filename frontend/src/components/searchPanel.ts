import { search, searchEntries, buildSearchIndex, getTypeIcon, getSuggestions } from '@/modules/search';
import type { SearchResult } from '@/modules/search';
import { highlightMatch } from '@/modules/highlight';
import { markerPaint } from '@/modules/markerColors';
import {
  currentTripIdFromLocation,
  pageKindFromPath,
  resolveSearchScope,
  scopeFallback,
  scopeLabels,
  type PageKind,
  type ScopeFallback,
  type SearchScope,
} from '@/modules/searchScope';
import {
  invalidateUserSearchIndex,
  isAbortError,
  UserIndexError,
  userSearchIndex,
  type UserIndexSnapshot,
} from '@/modules/userSearchIndex';
import { TRIPS_CHANGED_EVENT } from '@/modules/tripsChanged';
import { getAuthStatus, initKeycloak, login, onAuthStatusChange, retryAuth } from '@/auth/keycloak';
import { SEARCH_PANEL_CSS } from './searchPanelStyles';
import { plural, t, type MessageKey } from '@/i18n';
import '@/i18n/areas/sheet';
import { initViewportKeyboard } from '@/modules/viewportKeyboard';

const CLOSE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>';

const TYPE_LABEL: Record<SearchResult['type'], MessageKey> = {
  activity: 'search.type.place',
  city: 'search.type.city',
  hotel: 'search.type.hotel',
  day: 'search.type.day',
  trip: 'search.type.trip',
};

const keyboardHintHtml = (): string => `
  <span><kbd>↑</kbd><kbd>↓</kbd> ${t('search.hint.navigate')}</span>
  <span><kbd>↵</kbd> ${t('search.hint.select')}</span>
  <span><kbd>esc</kbd> ${t('search.hint.close')}</span>
`;

const DEBOUNCE_MS = 150;
const SUGGESTION_LIMIT = 8;
const USER_RESULT_LIMIT = 10;

/**
 * The search behaviour behind <search-bar> (SearchBar.ts), loaded on first interaction so the
 * search code, its styles and the itinerary index stay out of every page's up-front JavaScript.
 *
 * SearchBar.ts renders the field (input, clear button, empty dropdown) and hands this class the
 * host and its shadow root; this class paints the results, runs the keyboard handling and
 * decides what is searched. What it searches depends on where it is (see searchScope.ts): the
 * demo itinerary on the landing and city pages, the signed-in user's own trips on dashboard /
 * trip / profile pages.
 *
 * Colours come from the document's CSS custom properties, which inherit into the shadow root
 * (no :host-context(), which Safari/iOS lacks).
 */
export class SearchPanel {
  private input: HTMLInputElement | null = null;
  private dropdown: HTMLElement | null = null;
  private container: HTMLElement | null = null;
  private isOpen = false;
  /** Index of the active option (aria-activedescendant), -1 when none. */
  private selectedIndex = -1;
  private results: SearchResult[] = [];

  private pageKind: PageKind = 'demo';
  private scope: SearchScope = 'demo';
  private fallback: ScopeFallback | null = null;
  private currentTripId: string | null = null;
  private demoIndexBuilt = false;

  /** Identifies the latest run; an older run that finishes later sees a different value and drops its result. */
  private seq = 0;
  private abort: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The query whose result is on screen (or being loaded): what the highlight uses. */
  private shownQuery = '';
  /** The last run was cut off (closed mid-load), so reopening must run it again. */
  private interrupted = false;

  private cleanups: Array<() => void> = [];

  constructor(
    private readonly host: HTMLElement,
    private readonly shadow: ShadowRoot,
  ) {}

  /**
   * Attach to the rendered field. `first` is the event that made SearchBar.ts load this code
   * (focus, click or typing): its own listener could not see it, so it is replayed here.
   */
  start(first?: string): void {
    const style = document.createElement('style');
    style.textContent = SEARCH_PANEL_CSS;
    this.shadow.appendChild(style);
    initViewportKeyboard(); // --jp-kb: the phone sheet keeps its results above the on-screen keyboard
    this.setupEventListeners();
    this.updateScope();
    if (first === 'focus' || first === 'click') this.onFocusOrClick();
    else if (first === 'input') this.onInput();
  }

  stop(): void {
    this.cancelPending();
    this.cleanups.forEach((fn) => fn());
    this.cleanups = [];
  }

  // ---------------------------------------------------------------------
  // Scope
  // ---------------------------------------------------------------------

  /** Recompute scope from the page and the auth status. Returns true when the scope changed. */
  private updateScope(): boolean {
    const before = this.scope;
    this.pageKind = pageKindFromPath(window.location.pathname);
    const auth = getAuthStatus();
    this.scope = resolveSearchScope(this.pageKind, auth);
    this.fallback = scopeFallback(this.pageKind, auth);
    this.currentTripId = currentTripIdFromLocation(window.location.pathname, window.location.search);

    if (this.scope === 'demo' && !this.demoIndexBuilt) {
      buildSearchIndex();
      this.demoIndexBuilt = true;
    }

    const labels = scopeLabels(this.scope);
    this.input?.setAttribute('placeholder', labels.placeholder);
    this.input?.setAttribute('aria-label', labels.ariaLabel);
    this.container?.setAttribute('data-scope', this.scope);
    return before !== this.scope;
  }

  private onAuthChange(): void {
    const changed = this.updateScope();
    // Results on screen were for the old scope: redo them for the new one.
    if (changed && this.isOpen) void this.run(this.input?.value ?? '');
  }

  // ---------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------

  private onFocusOrClick(): void {
    const input = this.input;
    const container = this.container;
    if (!input || !container) return;
    container.classList.add('expanded');
    if (input.value) {
      container.classList.add('has-value');
      this.openDropdown();
      if (this.interrupted) void this.run(input.value);
    } else {
      void this.run('');
    }
  }

  private onInput(): void {
    const input = this.input;
    if (!input) return;
    this.container?.classList.toggle('has-value', input.value.length > 0);
    this.scheduleRun(input.value);
  }

  /** Close the list and fold the field back to its icon. */
  private collapse(): void {
    this.closeDropdown();
    this.container?.classList.remove('expanded');
  }

  private setupEventListeners(): void {
    this.input = this.shadow.querySelector('.search-input');
    this.dropdown = this.shadow.querySelector('.search-dropdown');
    this.container = this.shadow.querySelector('.search-container');
    const clearBtn = this.shadow.querySelector('.clear-btn');

    if (!this.input || !this.dropdown || !this.container) return;
    const input = this.input;
    const container = this.container;

    // Focus to expand. A click covers the case where Escape closed the list but kept focus.
    input.addEventListener('focus', () => this.onFocusOrClick());
    input.addEventListener('click', () => {
      if (!this.isOpen) this.onFocusOrClick();
    });
    input.addEventListener('input', () => this.onInput());

    // Keyboard navigation
    input.addEventListener('keydown', (e) => this.handleKeydown(e));

    // Clear button
    clearBtn?.addEventListener('click', () => {
      input.value = '';
      input.focus();
      container.classList.remove('has-value');
      this.scheduleRun('');
    });

    // Phones: the open search is a full-screen sheet, so it needs a visible way out (Escape has no key there).
    if (!this.shadow.querySelector('.close-btn')) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'close-btn';
      closeBtn.setAttribute('aria-label', t('sheet.close'));
      closeBtn.innerHTML = CLOSE_ICON;
      closeBtn.addEventListener('click', () => {
        this.collapse();
        input.blur();
      });
      this.shadow.querySelector('.search-input-wrapper')?.after(closeBtn);
    }

    // Tabbing out of the field (to a control outside this component) folds it back.
    this.shadow.addEventListener('focusout', (e) => {
      const next = (e as FocusEvent).relatedTarget as Node | null;
      if (next && !this.host.contains(next) && !this.shadow.contains(next)) this.collapse();
    });

    // Click outside to close. The bottom bar's Search item is this field's own opener (it opens it in the same
    // click): it must not close it again.
    this.listen(document, 'click', (e) => {
      const target = e.target as Element;
      if (!this.host.contains(target) && target.localName !== 'bottom-nav') this.collapse();
    });

    // Escape anywhere closes the results (Cmd/Ctrl + K is handled by SearchBar.ts).
    this.listen(document, 'keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape' && this.isOpen) {
        e.preventDefault(); // keep the typed text: the field's own Escape would clear it and reopen the list
        this.collapse();
        input.blur();
      }
    });

    // Sign-in state settles after load (or changes): re-evaluate the scope.
    this.cleanups.push(onAuthStatusChange(() => this.onAuthChange()));

    // A trip was created/edited/deleted: what we hold may be stale.
    this.listen(window, TRIPS_CHANGED_EVENT, () => {
      invalidateUserSearchIndex();
      if (this.isOpen && this.scope === 'user') void this.run(input.value);
      else this.interrupted = true;
    });
  }

  private listen(target: Document | Window, type: string, fn: (e: Event) => void): void {
    target.addEventListener(type, fn);
    this.cleanups.push(() => target.removeEventListener(type, fn));
  }

  // ---------------------------------------------------------------------
  // Running a search
  // ---------------------------------------------------------------------

  /** Debounced entry point for typing. An empty query is immediate (suggestions). */
  private scheduleRun(query: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (query.length === 0) {
      void this.run('');
      return;
    }
    // Whatever was in flight answers an older query; closing before the timer fires must re-run on reopen.
    this.seq++;
    this.interrupted = true;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run(query);
    }, DEBOUNCE_MS);
  }

  /** Stop everything pending: the debounce timer, the in-flight load, and any late answer. */
  private cancelPending(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.seq++;
    this.abort?.abort();
    this.abort = null;
  }

  private isCurrent(seq: number): boolean {
    return seq === this.seq;
  }

  /**
   * Run `query` ('' means suggestions) in the current scope and paint the outcome. Safe to
   * call at any time: a newer run, a close or a scope change makes an older one drop its result.
   */
  private async run(query: string, retry = false): Promise<void> {
    this.abort?.abort();
    const abort = (this.abort = new AbortController());
    const seq = ++this.seq;
    this.shownQuery = query;
    this.interrupted = true;
    this.openDropdown();

    // Account pages: wait (bounded) for the sign-in check so we know whose trips to search.
    if (this.pageKind === 'account' && getAuthStatus() === 'pending') {
      this.paintStatus({ kind: 'loading', title: t('search.checkingSignIn') });
      await Promise.race([
        initKeycloak().catch(() => false),
        new Promise<void>((resolve) => abort.signal.addEventListener('abort', () => resolve(), { once: true })),
      ]);
      if (!this.isCurrent(seq)) return;
    }
    this.updateScope();

    if (this.scope === 'demo') {
      this.paintDemo(query);
      this.interrupted = false;
      return;
    }

    if (retry || userSearchIndex.needsNetwork()) {
      this.paintStatus({ kind: 'loading', title: t('search.loadingTrips') });
    }

    let snapshot: UserIndexSnapshot;
    try {
      snapshot = await userSearchIndex.ensureLoaded({
        signal: abort.signal,
        priorityTripId: this.currentTripId,
        retry,
      });
    } catch (err) {
      if (isAbortError(err) || !this.isCurrent(seq)) return;
      this.interrupted = false;
      this.paintError(err);
      return;
    }
    if (!this.isCurrent(seq)) return;

    this.interrupted = false;
    this.paintUser(query, snapshot);
  }

  // ---------------------------------------------------------------------
  // Painting
  // ---------------------------------------------------------------------

  private paintDemo(query: string): void {
    if (query === '') {
      this.results = getSuggestions();
      this.paintResults({ suggestionsHeader: 'Cities' });
    } else {
      this.results = search(query);
      this.paintResults({});
    }
  }

  private paintUser(query: string, snapshot: UserIndexSnapshot): void {
    if (snapshot.tripCount === 0) {
      this.results = [];
      this.paintStatus({
        kind: 'empty-account',
        title: t('search.empty.title'),
        detail: t('search.empty.detail'),
      });
      return;
    }

    const current = this.currentTripId;
    if (query === '') {
      const trips = snapshot.tripEntries.slice();
      if (current) trips.sort((a, b) => Number(b.tripId === current) - Number(a.tripId === current));
      this.results = trips.slice(0, SUGGESTION_LIMIT);
      this.paintResults({ suggestionsHeader: t('search.user.chip'), partial: snapshot.partial });
      return;
    }

    this.results = searchEntries(snapshot.entries, query, { limit: USER_RESULT_LIMIT, currentTripId: current });
    this.paintResults({ groupByCurrentTrip: !!current, partial: snapshot.partial });
  }

  private paintError(err: unknown): void {
    const kind = err instanceof UserIndexError ? err.kind : 'network';
    const copy: Record<string, string> = {
      timeout: t('search.error.timeout'),
      unauthorized: t('search.error.unauthorized'),
      'email-not-verified': t('search.error.emailNotVerified'),
      network: t('search.error.network'),
    };
    this.paintStatus({ kind: 'error', title: copy[kind] ?? copy['network']!, errorKind: kind });
  }

  /** The scope bar every state starts with: what is searched, and why if it fell back to the demo. */
  private buildScopeBar(): HTMLDivElement {
    // Outside the listbox: a listbox may only hold options and groups, and this row has buttons.
    const bar = document.createElement('div');
    bar.className = 'scope-bar';

    const chip = document.createElement('span');
    chip.className = 'scope-chip';
    chip.textContent = scopeLabels(this.scope).chip;
    bar.appendChild(chip);

    if (this.fallback === 'signed-out') {
      bar.append(
        this.note(t('search.note.signedOut')),
        this.actionButton(t('nav.signIn'), () => void login().catch(() => undefined)),
      );
    } else if (this.fallback === 'auth-unavailable') {
      bar.append(
        this.note(t('search.note.authDown')),
        this.actionButton(t('search.retry'), () => {
          void retryAuth()
            .catch(() => false)
            .then(() => {
              this.updateScope();
              void this.run(this.input?.value ?? '');
            });
        }),
      );
    }
    return bar;
  }

  private note(text: string): HTMLSpanElement {
    const span = document.createElement('span');
    span.className = 'scope-note';
    span.textContent = text;
    return span;
  }

  private actionButton(label: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'link-btn';
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  private paintStatus(status: {
    kind: 'loading' | 'error' | 'empty-account';
    title: string;
    detail?: string;
    errorKind?: string;
  }): void {
    const regions = this.regions();
    if (!regions) return;
    this.results = [];
    this.setActive(-1);

    const row = document.createElement('div');
    row.className = `search-status ${status.kind}`;

    if (status.kind === 'loading') {
      const spinner = document.createElement('div');
      spinner.className = 'spinner';
      spinner.setAttribute('aria-hidden', 'true');
      row.appendChild(spinner);
    }

    const title = document.createElement('div');
    title.className = 'status-title';
    title.textContent = status.title;
    row.appendChild(title);

    if (status.detail) {
      const detail = document.createElement('div');
      detail.textContent = status.detail;
      row.appendChild(detail);
    }

    if (status.kind === 'empty-account') {
      const link = document.createElement('a');
      link.className = 'link-btn';
      link.href = 'dashboard.html';
      link.textContent = t('cards.empty.create');
      row.appendChild(link);
    } else if (status.kind === 'error') {
      if (status.errorKind === 'unauthorized') {
        row.appendChild(this.actionButton(t('nav.signIn'), () => void login().catch(() => undefined)));
      } else if (status.errorKind !== 'email-not-verified') {
        row.appendChild(this.actionButton(t('search.retry'), () => this.retryLoad()));
      }
    }

    regions.scope.replaceChildren(this.buildScopeBar());
    regions.list.replaceChildren();
    regions.extra.replaceChildren(row);
    this.announce(status.title);
  }

  private retryLoad(): void {
    this.input?.focus();
    void this.run(this.input?.value ?? '', true);
  }

  private paintResults(options: {
    suggestionsHeader?: string;
    groupByCurrentTrip?: boolean;
    partial?: boolean;
  }): void {
    const regions = this.regions();
    if (!regions) return;
    this.setActive(-1);
    const isSuggestions = options.suggestionsHeader !== undefined;

    // The listbox holds only options, or groups of options named by their header (WAI-ARIA combobox pattern);
    // the empty state, the keyboard hint and the partial note sit after it.
    const frag = document.createDocumentFragment();
    const extra = document.createDocumentFragment();
    let target: Node = frag;

    if (this.results.length === 0) {
      // Static markup only: no data interpolated.
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.innerHTML = `
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/>
            <path d="M21 21l-4.35-4.35"/>
          </svg>
          <div class="empty-text"></div>
      `;
      empty.querySelector('.empty-text')!.textContent =
        this.scope === 'user' ? t('search.noResultsUser') : t('search.noResults');
      extra.appendChild(empty);
    } else {
      // SEC-10: build result items with DOM APIs — titles, subtitles and the
      // query-highlight are text nodes, never parsed HTML.
      let lastGroup: boolean | null = null;
      let groups = 0;
      const openGroup = (label: string): void => {
        const group = this.buildGroup(label, groups++);
        frag.appendChild(group.li);
        target = group.options;
      };
      if (isSuggestions) openGroup(options.suggestionsHeader!);

      this.results.forEach((result, index) => {
        if (options.groupByCurrentTrip) {
          const inCurrent = result.tripId === this.currentTripId;
          if (inCurrent !== lastGroup) {
            openGroup(inCurrent ? t('search.group.current') : t('search.group.other'));
            lastGroup = inCurrent;
          }
        }
        target.appendChild(this.buildResultItem(result, index));
      });

      if (!isSuggestions) {
        const hint = document.createElement('div');
        hint.className = 'keyboard-hint';
        // Static markup only — no data interpolated.
        hint.innerHTML = keyboardHintHtml();
        extra.appendChild(hint);
      }
    }

    if (options.partial) {
      const note = document.createElement('div');
      note.className = 'search-note';
      const text = document.createElement('span');
      text.textContent = t('search.partial');
      note.append(text, this.actionButton(t('search.retry'), () => this.retryLoad()));
      extra.appendChild(note);
    }

    regions.scope.replaceChildren(this.buildScopeBar());
    regions.list.replaceChildren(frag);
    regions.extra.replaceChildren(extra);
    this.announce(
      this.results.length === 0
        ? t('search.live.none')
        : plural('search.live.count', this.results.length),
    );
  }

  /** The three parts of the open panel: what is searched, the listbox, and the rows after it. */
  private regions(): { scope: HTMLElement; list: HTMLElement; extra: HTMLElement } | null {
    const scope = this.shadow.querySelector<HTMLElement>('.search-scope');
    const list = this.shadow.querySelector<HTMLElement>('.search-results');
    const extra = this.shadow.querySelector<HTMLElement>('.search-extra');
    return scope && list && extra ? { scope, list, extra } : null;
  }

  /** A named group of options: `role="group"` labelled by its visible header. */
  private buildGroup(text: string, n: number): { li: HTMLLIElement; options: HTMLUListElement } {
    const li = document.createElement('li');
    li.className = 'search-group';
    li.setAttribute('role', 'group');
    const header = document.createElement('div');
    header.className = 'section-header';
    header.id = `search-group-${n}`;
    header.setAttribute('role', 'presentation');
    header.textContent = text;
    li.setAttribute('aria-labelledby', header.id);
    const options = document.createElement('ul');
    options.className = 'search-group-options';
    options.setAttribute('role', 'presentation');
    li.append(header, options);
    return { li, options };
  }

  private announce(message: string): void {
    const live = this.shadow.querySelector('#search-live');
    if (live) live.textContent = message;
  }

  private buildResultItem(result: SearchResult, index: number): HTMLLIElement {
    const li = document.createElement('li');
    li.setAttribute('role', 'presentation');
    const a = document.createElement('a');
    a.href = result.url;
    a.className = 'search-result';
    a.id = `search-option-${index}`;
    a.setAttribute('role', 'option');
    a.setAttribute('aria-selected', String(index === this.selectedIndex));
    a.dataset.index = String(index);

    const icon = document.createElement('div');
    icon.className = result.color ? 'result-icon has-color' : 'result-icon';
    // CSSOM assignment: an invalid/hostile value is simply dropped. The glyph takes the fill's ink (markerColors.ts).
    if (result.color) {
      const paint = markerPaint(result.color);
      icon.style.setProperty('background', paint.bg);
      icon.style.setProperty('--marker-fg', paint.fg);
    }
    icon.innerHTML = getTypeIcon(result.type); // static SVG from a fixed map

    const content = document.createElement('div');
    content.className = 'result-content';
    const title = document.createElement('div');
    title.className = 'result-title';
    title.appendChild(highlightMatch(result.title, this.shownQuery));
    const subtitle = document.createElement('div');
    subtitle.className = 'result-subtitle';
    subtitle.textContent = result.subtitle;
    content.append(title, subtitle);
    if (result.context) {
      const context = document.createElement('div');
      context.className = 'result-context';
      context.textContent = result.context;
      content.appendChild(context);
    }

    const badge = document.createElement('span');
    badge.className = 'result-badge';
    badge.textContent = t(TYPE_LABEL[result.type]);

    a.append(icon, content, badge);
    a.addEventListener('click', (e) => {
      // Let the browser handle new-tab clicks; a plain click navigates below.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      this.handleResultClick(result);
      this.closeDropdown();
    });
    li.appendChild(a);
    return li;
  }

  private handleResultClick(result: SearchResult): void {
    // The URL is complete (page, trip, destination, day and activity parameters).
    window.location.href = result.url;
  }

  private handleKeydown(e: KeyboardEvent): void {
    if (!this.isOpen) {
      // Combobox pattern: Down (or Up) on a closed field opens the list; the focus stays in the field.
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        this.onFocusOrClick();
      }
      return;
    }

    const last = this.results.length - 1;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (last >= 0) this.setActive(Math.min(this.selectedIndex + 1, last));
        break;

      case 'ArrowUp':
        e.preventDefault();
        // From the field (no active option) Up goes to the last option.
        if (last >= 0) this.setActive(this.selectedIndex < 0 ? last : Math.max(this.selectedIndex - 1, 0));
        break;

      case 'Enter':
        e.preventDefault();
        if (this.selectedIndex >= 0 && this.results[this.selectedIndex]) {
          this.handleResultClick(this.results[this.selectedIndex]!);
        }
        break;

      case 'Escape':
        // type="search" clears itself on Escape and fires `input`, which would reopen the list we just closed.
        e.preventDefault();
        this.collapse();
        break;
    }
  }

  /**
   * Make option `index` the active one (-1: none). The focus never leaves the field: the field points at the
   * option with aria-activedescendant and the option says aria-selected="true", which is also what paints it.
   */
  private setActive(index: number): void {
    this.selectedIndex = index;
    const items = this.shadow.querySelectorAll<HTMLElement>('.search-result');
    items.forEach((item, i) => item.setAttribute('aria-selected', String(i === index)));
    const active = index >= 0 ? items[index] : undefined;
    if (active) {
      this.input?.setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView({ block: 'nearest' });
    } else {
      this.input?.removeAttribute('aria-activedescendant');
    }
  }

  private openDropdown(): void {
    if (!this.dropdown || !this.input) return;
    this.isOpen = true;
    this.dropdown.classList.add('open');
    this.input.setAttribute('aria-expanded', 'true');
  }

  private closeDropdown(): void {
    if (!this.dropdown || !this.input) return;
    this.cancelPending();
    this.isOpen = false;
    this.dropdown.classList.remove('open');
    this.input.setAttribute('aria-expanded', 'false');
    this.setActive(-1);
  }
}
