/**
 * In-document handoff between the trip page and the editor (docs/design/FEWER-DOCUMENTS-SESSION-CHECKS.md, CL3 and CL4).
 *
 * Every full page load re-runs the Keycloak session check (about 2.6 s measured). Moving between the trip page and the
 * editor therefore swaps the page INSIDE the same document: the other page's HTML shell replaces this one's, this page is
 * torn down (modules/appViews.ts), the other starts, and the address changes with pushState (Back and Forward swap again).
 * `keycloak.ts` keeps its state in the module, so the new page's watchAuth joins the check that already answered.
 *
 * Rules that keep it safe:
 * - Anything unusual is the normal navigation, never an error: modified or non-primary click, target/download, another
 *   origin, another page, `?slug=` (public view), a failed download, a shell that is not the page's. The visitor ends up
 *   where the link points, only slower. On Back/Forward the address has already changed, so the fallback is a reload.
 * - The next page's module is downloaded BEFORE this page is touched; once teardown starts there is no way back, so the
 *   one failure left (the new page throwing while it starts) reloads the address.
 * - Leaving the editor first asks it to settle (view.settle): anything unsynced, refused or offline means the normal
 *   navigation, where the browser's own "leave site?" question appears as it always did.
 * - Visuals are the target page's own: its shell, its stylesheets (the other page's are disabled), its title.
 */
import { currentView, deferEntryStart, onViewRegistered, setDocumentHop } from './appViews';
import type { AppView } from './appViews';

export type PageKind = AppView['name'];

/** The page modules the router starts by hand (their self-start is deferred while the router downloads them). */
export interface PageLoaders {
  editor: () => Promise<{ initTripEdit(): void }>;
  trip: () => Promise<{ mountTripPage(): void }>;
  dashboard: () => Promise<{ mountDashboard(): void }>;
}

export interface Shell {
  /** The page's `.container` (and the editor's snackbar), ready to insert. */
  nodes: HTMLElement[];
  title: { i18n: string | null; text: string };
  description: { content: string; i18n: string | null } | null;
  /** Absolute hrefs of the stylesheets the page links. */
  stylesheets: string[];
}

export interface RouterDeps {
  /** Downloads a page module WITHOUT starting it (the entry checks isEntryStartDeferred). */
  load: PageLoaders;
  /** Fetches and parses a page's shell; null when it cannot be used. Default: fetch of the page itself. */
  fetchShell?: (kind: PageKind, url: URL) => Promise<Shell | null>;
  /** Normal navigation. Default: location.assign. */
  navigate?: (url: string) => void;
  reload?: () => void;
}

const PAGE_FILE: Record<PageKind, string> = { editor: 'trip-edit.html', trip: 'trip.html', dashboard: 'dashboard.html' };
/** An element only that page's shell has: a page that lacks it (an offline or error page) is not used. */
const PAGE_MARKER: Record<PageKind, string> = { editor: 'te-workspace', trip: 'trip-card', dashboard: 'trips-grid' };
/** The body children that belong to a page (the rest of the body, the navigation and the footer, is shared). */
const PAGE_OWNED = ':scope > .container, :scope > .te-snackbar, :scope > #create-trip-content';

function pageTarget(kind: PageKind, link: HTMLAnchorElement | null, ev: MouseEvent, here: URL): URL | null {
  if (!link || ev.defaultPrevented) return null;
  if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return null;
  const target = link.getAttribute('target');
  if (target && target !== '_self') return null;
  if (link.hasAttribute('download')) return null;
  const href = link.getAttribute('href');
  if (!href || href === '#') return null;
  let url: URL;
  try {
    url = new URL(link.href, here);
  } catch {
    return null;
  }
  if (url.origin !== here.origin) return null;
  if (!url.pathname.endsWith(`/${PAGE_FILE[kind]}`)) return null;
  if (kind === 'dashboard') return url;
  const q = url.searchParams;
  if (q.has('slug')) return null; // public view: never the owner's page
  const wantsTrip = /^\d+$/.test(q.get('tripId') ?? '');
  if (!wantsTrip && !(kind === 'editor' && q.get('new') === '1')) return null;
  return url;
}

/**
 * The editor URL a click on `link` would open in the same document, or null when the browser must handle it.
 * Pure: reads the event and the link, touches nothing.
 */
export function editorTarget(link: HTMLAnchorElement | null, ev: MouseEvent, here: URL): URL | null {
  return pageTarget('editor', link, ev, here);
}

/** Same for a click on a link to the owner's trip page (from the editor). */
export function tripTarget(link: HTMLAnchorElement | null, ev: MouseEvent, here: URL): URL | null {
  return pageTarget('trip', link, ev, here);
}

/** Same for a click on a link to the dashboard (from the trip page or the editor). */
export function dashboardTarget(link: HTMLAnchorElement | null, ev: MouseEvent, here: URL): URL | null {
  return pageTarget('dashboard', link, ev, here);
}

/** Which of the pages an address is, or null. */
export function pageKindOf(url: URL): PageKind | null {
  for (const kind of ['editor', 'trip', 'dashboard'] as const) {
    if (url.pathname.endsWith(`/${PAGE_FILE[kind]}`)) return kind;
  }
  return null;
}

/** The editor's shell (kept for the tests). */
export const parseEditorShell = (html: string, base: URL): Shell | null => parseShell(html, base, PAGE_MARKER.editor);

/** Parses a page's HTML into what the swap needs; null when it lacks the page's marker element. */
export function parseShell(html: string, base: URL, markerId: string): Shell | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (!doc.getElementById(markerId)) return null;
  const nodes = Array.from(doc.body.querySelectorAll<HTMLElement>(PAGE_OWNED)).map(
    (n) => document.importNode(n, true),
  );
  if (nodes.length === 0) return null;
  const titleEl = doc.querySelector('title');
  const desc = doc.querySelector('meta[name="description"]');
  return {
    nodes,
    title: { i18n: titleEl?.getAttribute('data-i18n') ?? null, text: titleEl?.textContent ?? '' },
    description: desc ? { content: desc.getAttribute('content') ?? '', i18n: desc.getAttribute('data-i18n-attr') } : null,
    stylesheets: Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).map(
      (l) => new URL(l.getAttribute('href') ?? '', base).href,
    ),
  };
}

async function fetchShellOf(kind: PageKind, url: URL): Promise<Shell | null> {
  // The page itself, without the query: the shell is the same for every trip and this is the copy the service worker holds.
  const shellUrl = new URL(url.href);
  shellUrl.search = '';
  shellUrl.hash = '';
  const res = await fetch(shellUrl.href, { credentials: 'same-origin', headers: { Accept: 'text/html' } });
  if (!res.ok) return null;
  return parseShell(await res.text(), shellUrl, PAGE_MARKER[kind]);
}

function sameHref(a: string, b: string): boolean {
  return new URL(a, document.baseURI).href === new URL(b, document.baseURI).href;
}

/**
 * Downloading the editor module makes the bundler add the editor's stylesheets to the page that is still the trip page.
 * They are kept off (media "not all") from the moment they appear, and turned on by swapStyles once the page swaps.
 * Returns the function that stops watching.
 */
function holdNewStyles(): () => void {
  const hold = (records: MutationRecord[]): void => {
    for (const r of records) {
      r.addedNodes.forEach((n) => {
        if (n instanceof HTMLLinkElement && n.rel === 'stylesheet' && n.dataset['handoffHeld'] === undefined) {
          n.dataset['handoffHeld'] = n.getAttribute('media') ?? '';
          n.media = 'not all';
        }
      });
    }
  };
  const observer = new MutationObserver(hold);
  observer.observe(document.head, { childList: true });
  return () => {
    hold(observer.takeRecords()); // links added in the last moments still count
    observer.disconnect();
  };
}

/** Puts a held stylesheet back as it was (its own media, or none). */
function release(link: HTMLLinkElement): void {
  const held = link.dataset['handoffHeld'];
  if (held === undefined) return;
  if (held) link.media = held;
  else link.removeAttribute('media');
  delete link.dataset['handoffHeld'];
}

/**
 * The stylesheets each page was using when it was left: its shell's and the ones it added later (a lazy map, a panel).
 * Some are shared (the map's, the sheet's), so a page that is entered again gets back everything it was using, not only
 * what its HTML lists.
 */
const needs: Record<PageKind, HTMLLinkElement[]> = { editor: [], trip: [], dashboard: [] };

/**
 * Leaving `from` for `to`: what `from` was using is remembered; the target's shell stylesheets, the ones it was using
 * when it was left before and the ones that came with its module stay on, every other one is disabled (the other page's
 * styles must not bleed into this one), and the missing ones are added.
 */
function swapStyles(from: PageKind, to: PageKind, wanted: readonly string[]): void {
  const links = Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'));
  needs[from] = links.filter((l) => !l.disabled && l.dataset['handoffHeld'] === undefined);
  for (const link of links) {
    const held = link.dataset['handoffHeld'] !== undefined; // came with the incoming module: its own
    if (held || wanted.some((w) => sameHref(w, link.href)) || needs[to].includes(link)) {
      link.disabled = false;
      release(link);
    } else {
      link.disabled = true;
    }
  }
  for (const href of wanted) {
    if (!links.some((l) => sameHref(l.href, href))) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      document.head.append(link);
    }
  }
}

/**
 * The top bar draws its links from the address when it is built (the active page, the city links of a trip), so it is
 * built again for the new address. A page that has destinations of its own sets them again when its trip loads.
 */
function refreshNavigation(): void {
  const nav = document.querySelector('travel-nav') as unknown as { setDestinations?(d: unknown[]): void } | null;
  nav?.setDestinations?.([]);
}

function swapHead(shell: Shell): void {
  const titleEl = document.querySelector('title');
  if (titleEl) {
    if (shell.title.i18n) titleEl.setAttribute('data-i18n', shell.title.i18n);
    else titleEl.removeAttribute('data-i18n');
    titleEl.textContent = shell.title.text;
  }
  document.title = shell.title.text;
  const meta = document.querySelector('meta[name="description"]');
  if (meta && shell.description) {
    meta.setAttribute('content', shell.description.content);
    if (shell.description.i18n) meta.setAttribute('data-i18n-attr', shell.description.i18n);
    else meta.removeAttribute('data-i18n-attr');
  }
}

function swapBody(shell: Shell): void {
  const old = Array.from(document.body.querySelectorAll<HTMLElement>(PAGE_OWNED));
  const anchor = old[0] ?? null;
  for (const node of shell.nodes) {
    if (anchor?.parentNode) anchor.parentNode.insertBefore(node, anchor);
    else document.body.append(node);
  }
  for (const n of old) n.remove();
}

/**
 * Installs the click handler and the Back/Forward handler. Returns the function that removes them. Nothing is
 * intercepted until the visitor clicks a link to the other page (or goes Back/Forward to it).
 */
/** How long a Back waits for the page being swapped in to start before the address is loaded normally. */
const STARTING_LIMIT_MS = 10_000;

export function installAppRouter(deps: RouterDeps): () => void {
  // One router per document: the trip page and the editor each ask for it, whichever the document started with.
  if (active) return active;
  const navigate = deps.navigate ?? ((url: string) => { window.location.assign(url); });
  const reload = deps.reload ?? (() => { window.location.reload(); });
  const fetchShell = deps.fetchShell ?? fetchShellOf;
  let busy = false;
  // The page the router started and that has not registered its view yet (the editor registers once its trip has loaded).
  let starting: PageKind | null = null;
  // A Back or Forward that came while a page was being swapped in or was still starting: handled once it has registered.
  let missedPop = false;
  const life = new AbortController();

  /** Hands off to the page of the address if a Back/Forward was missed and the page on screen is not that one. */
  const catchUp = (): void => {
    if (!missedPop || busy || starting) return;
    missedPop = false;
    const view = currentView();
    const url = new URL(window.location.href);
    const kind = pageKindOf(url);
    if (view && kind && kind !== view.name) void handoff(kind, url, false);
  };
  const stopWatching = onViewRegistered((view) => {
    if (view.name !== starting) return;
    starting = null;
    // After the page's own start (it may still write its hash), on the next turn.
    setTimeout(catchUp, 0);
  });
  life.signal.addEventListener('abort', stopWatching);

  /** `push`: a click (new history entry). Not push: Back/Forward, where the address already is the target's. */
  async function handoff(kind: PageKind, url: URL, push: boolean, skipSettle = false): Promise<void> {
    busy = true;
    const stopHolding = holdNewStyles();
    const fallback = (): void => { if (push) navigate(url.href); else reload(); };
    try {
      deferEntryStart();
      const [mod, shell] = await Promise.all([deps.load[kind](), fetchShell(kind, url)]);
      const view = currentView();
      if (!shell || life.signal.aborted || !view || view.name === kind) {
        console.warn('[handoff] normal navigation instead:', { shell: !!shell, view: view?.name ?? null, kind });
        return fallback();
      }
      // Anything unsynced, refused or offline stays with the normal navigation (the browser asks, as it always did).
      if (!skipSettle && view.settle && !(await view.settle())) {
        console.warn('[handoff] normal navigation instead: the page asked to finish first');
        return fallback();
      }
      if (currentView() !== view) return fallback(); // the page changed while it settled
      // Point of no return: this page is stopped, so from here a failure reloads the address.
      view.teardown();
      // Stylesheets that come with the incoming module are released by the swap; the ones the swap adds are not held.
      stopHolding();
      swapStyles(view.name, kind, shell.stylesheets);
      swapHead(shell);
      swapBody(shell);
      if (push) window.history.pushState({ handoff: kind }, '', url.href);
      refreshNavigation();
      window.scrollTo(0, 0);
      starting = kind;
      try {
        if (kind === 'editor') (mod as { initTripEdit(): void }).initTripEdit();
        else if (kind === 'trip') (mod as { mountTripPage(): void }).mountTripPage();
        else (mod as { mountDashboard(): void }).mountDashboard();
      } catch {
        starting = null;
        reload();
      }
      if (currentView()?.name === kind) starting = null; // a page that registers as it starts (the trip page)
    } catch (err) {
      // Said once in the console so a "why did that reload?" has an answer; the visitor just gets the normal navigation.
      console.warn('[handoff] normal navigation instead:', err);
      fallback();
    } finally {
      stopHolding();
      busy = false;
      catchUp();
    }
  }

  document.addEventListener(
    'click',
    (ev) => {
      if (busy) return;
      const view = currentView();
      if (!view) return;
      const link = ev.target instanceof Element ? ev.target.closest<HTMLAnchorElement>('a[href]') : null;
      const here = new URL(window.location.href);
      const kind = link ? pageKindOf(new URL(link.href, here)) : null;
      if (!kind || kind === view.name) return;
      const url = pageTarget(kind, link, ev, here);
      if (!url) return;
      ev.preventDefault();
      void handoff(kind, url, true);
    },
    { signal: life.signal },
  );

  // Back/Forward between the two pages swaps again; inside one page (hash, sheets) the page's own handler decides.
  window.addEventListener(
    'popstate',
    () => {
      // Mid-swap, or the page swapped in has not started yet (the view on record is the one that was torn down): the Back is
      // not lost, it is handled once that page has registered (second audit round, e2e-prodflags: with DPoP on the editor's
      // first load takes longer, and a Back in that time left the editor on screen at the trip page's address).
      if (busy || starting) {
        missedPop = true;
        // A page that never gets to register (its load failed and it shows the error): the address is loaded normally.
        const waitingFor = starting;
        setTimeout(() => { if (missedPop && starting !== null && starting === waitingFor) reload(); }, STARTING_LIMIT_MS);
        return;
      }
      const view = currentView();
      const url = new URL(window.location.href);
      const kind = pageKindOf(url);
      if (!view || !kind || kind === view.name) return;
      void handoff(kind, url, false);
    },
    { signal: life.signal },
  );

  // A page that navigates by itself (dashboard: the trip it just created) goes through here too.
  setDocumentHop((href, { skipSettle }) => {
    if (busy) return false;
    const view = currentView();
    const url = new URL(href, window.location.href);
    const kind = pageKindOf(url);
    if (!view || !kind || kind === view.name || url.origin !== window.location.origin) return false;
    void handoff(kind, url, true, skipSettle);
    return true;
  });

  const off = (): void => {
    life.abort();
    setDocumentHop(null);
    if (active === off) {
      active = null;
      delete document.documentElement.dataset['handoff'];
    }
  };
  active = off;
  // Says the router is listening (a click before this is the normal navigation); the e2e waits for it.
  document.documentElement.dataset['handoff'] = 'ready';
  return off;
}

let active: (() => void) | null = null;
