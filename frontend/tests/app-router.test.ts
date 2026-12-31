// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editorTarget, tripTarget, dashboardTarget, pageKindOf, installAppRouter, parseEditorShell, parseShell, type Shell } from '@/modules/appRouter';
import { registerView, clearView, isEntryStartDeferred, goInDocument, type AppView } from '@/modules/appViews';
import { isInDocHandoffEnabled } from '@/modules/handoffFlag';

const root = resolve(__dirname, '..');
const editorHtml = readFileSync(resolve(root, 'trip-edit.html'), 'utf8');
const tripHtml = readFileSync(resolve(root, 'trip.html'), 'utf8');
const dashboardHtml = readFileSync(resolve(root, 'dashboard.html'), 'utf8');
const ORIGIN = window.location.origin;

function mountTripPage(): void {
  const doc = new DOMParser().parseFromString(tripHtml, 'text/html');
  document.head.innerHTML = '<title data-i18n="tripPage.title">Trip</title><meta name="description" content="trip" data-i18n-attr="content:tripPage.metaDescription"><link rel="stylesheet" href="/assets/trip.css"><link rel="stylesheet" href="/assets/core.css">';
  document.body.innerHTML = '<travel-nav></travel-nav>';
  for (const n of Array.from(doc.body.querySelectorAll(':scope > .container'))) document.body.append(document.importNode(n, true));
  document.body.classList.add('ready');
}

/**
 * Clicks and says whether the router handled it (defaultPrevented once the document's listeners ran). jsdom cannot
 * navigate, so a window listener, which runs after the router's, reads that answer and swallows the default action.
 */
function click(el: Element, init: MouseEventInit = {}): { defaultPrevented: boolean } {
  let decided = false;
  const spy = (e: Event): void => { decided = e.defaultPrevented; e.preventDefault(); };
  window.addEventListener('click', spy, { once: true });
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
  window.removeEventListener('click', spy);
  return { defaultPrevented: decided };
}

function addLink(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
  const a = document.createElement('a');
  a.setAttribute('href', href);
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
  document.getElementById('trip-card')!.append(a);
  return a;
}

/** A link inside the editor's shell (the trip page's card is gone by then). */
function addLink2(href: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.setAttribute('href', href);
  document.querySelector('.container')!.append(a);
  return a;
}

describe('isInDocHandoffEnabled', () => {
  it('is opt-in: only an explicit yes turns it on', () => {
    expect(isInDocHandoffEnabled(undefined)).toBe(false);
    expect(isInDocHandoffEnabled('')).toBe(false);
    expect(isInDocHandoffEnabled('false')).toBe(false);
    expect(isInDocHandoffEnabled('maybe')).toBe(false);
    for (const on of ['true', '1', 'ON', ' yes ']) expect(isInDocHandoffEnabled(on)).toBe(true);
  });
});

describe('editorTarget', () => {
  const here = new URL(`${ORIGIN}/trip.html?tripId=16`);
  const a = (href: string, attrs: Record<string, string> = {}) => {
    const el = document.createElement('a');
    el.setAttribute('href', href);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const ev = (init: MouseEventInit = {}) => new MouseEvent('click', { button: 0, cancelable: true, ...init });

  it('takes the editor of a trip, a new trip, and keeps the hash', () => {
    expect(editorTarget(a('trip-edit.html?tripId=16'), ev(), here)?.href).toBe(`${ORIGIN}/trip-edit.html?tripId=16`);
    expect(editorTarget(a('trip-edit.html?new=1'), ev(), here)?.search).toBe('?new=1');
    expect(editorTarget(a('trip-edit.html?tripId=16#route'), ev(), here)?.hash).toBe('#route');
  });

  it.each([
    ['another page', 'dashboard.html'],
    ['no trip', 'trip-edit.html'],
    ['a bad id', 'trip-edit.html?tripId=abc'],
    ['a public slug', 'trip-edit.html?slug=abc&tripId=1'],
    ['another origin', 'https://example.com/trip-edit.html?tripId=1'],
    ['a placeholder', '#'],
  ])('leaves %s to the browser', (_n, href) => {
    expect(editorTarget(a(href), ev(), here)).toBeNull();
  });

  it('leaves modified, non-primary, target, download and already handled clicks to the browser', () => {
    const href = 'trip-edit.html?tripId=16';
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      expect(editorTarget(a(href), ev(init), here)).toBeNull();
    }
    expect(editorTarget(a(href, { target: '_blank' }), ev(), here)).toBeNull();
    expect(editorTarget(a(href, { download: '' }), ev(), here)).toBeNull();
    const handled = ev();
    handled.preventDefault();
    expect(editorTarget(a(href), handled, here)).toBeNull();
    expect(editorTarget(null, ev(), here)).toBeNull();
  });
});

describe('tripTarget and pageKindOf', () => {
  const here = new URL(`${ORIGIN}/trip-edit.html?tripId=16`);
  const a = (href: string) => { const el = document.createElement('a'); el.setAttribute('href', href); return el; };
  const ev = () => new MouseEvent('click', { button: 0, cancelable: true });

  it('takes the owner trip page, never a public slug, a new trip or another page', () => {
    expect(tripTarget(a('trip.html?tripId=16'), ev(), here)?.search).toBe('?tripId=16');
    expect(tripTarget(a('trip.html?slug=abc'), ev(), here)).toBeNull();
    expect(tripTarget(a('trip.html?new=1'), ev(), here)).toBeNull();
    expect(tripTarget(a('dashboard.html'), ev(), here)).toBeNull();
    expect(dashboardTarget(a('dashboard.html'), ev(), here)?.pathname).toMatch(/dashboard\.html$/);
    expect(dashboardTarget(a('dashboard.html'), new MouseEvent('click', { button: 0, ctrlKey: true }), here)).toBeNull();
    expect(dashboardTarget(a('profile.html'), ev(), here)).toBeNull();
    expect(tripTarget(a('trip.html?tripId=16'), new MouseEvent('click', { button: 0, metaKey: true }), here)).toBeNull();
  });

  it('names the page an address is', () => {
    expect(pageKindOf(new URL(`${ORIGIN}/x/trip.html?tripId=1`))).toBe('trip');
    expect(pageKindOf(new URL(`${ORIGIN}/x/trip-edit.html`))).toBe('editor');
    expect(pageKindOf(new URL(`${ORIGIN}/x/dashboard.html`))).toBe('dashboard');
    expect(pageKindOf(new URL(`${ORIGIN}/x/profile.html`))).toBeNull();
  });
});

describe('parseEditorShell', () => {
  it('reads the editor shell, its title, description and stylesheets', () => {
    const html = editorHtml.replace('</head>', '<link rel="stylesheet" href="assets/te.css"></head>');
    const shell = parseEditorShell(html, new URL(`${ORIGIN}/trip-edit.html`))!;
    expect(shell.nodes.some((n) => n.querySelector('#te-workspace'))).toBe(true);
    expect(shell.nodes.some((n) => n.id === 'te-snackbar')).toBe(true);
    expect(shell.title.i18n).toBe('editor.title');
    expect(shell.description?.i18n).toContain('editor.metaDescription');
    expect(shell.stylesheets).toContain(`${ORIGIN}/assets/te.css`);
  });

  it('refuses a page that is not the editor (an error page, the trip page)', () => {
    expect(parseEditorShell('<html><body><h1>Offline</h1></body></html>', new URL(ORIGIN))).toBeNull();
    expect(parseEditorShell(tripHtml, new URL(ORIGIN))).toBeNull();
  });
});

describe('installAppRouter', () => {
  let order: string[];
  let teardown: ReturnType<typeof vi.fn>;
  let editorTeardown: ReturnType<typeof vi.fn>;
  let settle: ReturnType<typeof vi.fn>;
  let tripView: AppView;
  let editorView: AppView;
  let initEditor: ReturnType<typeof vi.fn>;
  let mountTrip: ReturnType<typeof vi.fn>;
  let navigate: ReturnType<typeof vi.fn>;
  let reload: ReturnType<typeof vi.fn>;
  let off: () => void;
  let editorShell: Shell | null;
  let tripShell: Shell | null;
  let dashboardShell: Shell | null;
  let dashboardView: AppView;
  let mountDashboard: ReturnType<typeof vi.fn>;
  let dashboardSettle: ReturnType<typeof vi.fn>;
  let setDestinations: ReturnType<typeof vi.fn>;
  let loadEditor: () => Promise<{ initTripEdit(): void }>;
  let loadTrip: () => Promise<{ mountTripPage(): void }>;

  const install = () => {
    off = installAppRouter({
      load: { editor: loadEditor, trip: loadTrip, dashboard: async () => ({ mountDashboard: mountDashboard as unknown as () => void }) },
      fetchShell: async (kind) => (kind === 'editor' ? editorShell : kind === 'trip' ? tripShell : dashboardShell),
      navigate: navigate as unknown as (u: string) => void,
      reload: reload as unknown as () => void,
    });
  };

  beforeEach(() => {
    window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
    window.history.replaceState(null, '', '/trip.html?tripId=16');
    mountTripPage();
    order = [];
    teardown = vi.fn(() => { order.push('teardown'); });
    editorTeardown = vi.fn(() => { order.push('editorTeardown'); });
    settle = vi.fn(async () => true);
    tripView = { name: 'trip', teardown: teardown as unknown as () => void };
    editorView = { name: 'editor', teardown: editorTeardown as unknown as () => void, settle: settle as unknown as () => Promise<boolean> };
    registerView(tripView);
    initEditor = vi.fn(() => { order.push('init'); registerView(editorView); });
    mountTrip = vi.fn(() => { order.push('mountTrip'); registerView(tripView); });
    navigate = vi.fn();
    reload = vi.fn();
    editorShell = parseEditorShell(
      editorHtml.replace('</head>', '<link rel="stylesheet" href="/assets/te.css"><link rel="stylesheet" href="/assets/core.css"></head>'),
      new URL(`${ORIGIN}/trip-edit.html`),
    );
    tripShell = parseShell(
      tripHtml.replace('</head>', '<link rel="stylesheet" href="/assets/trip.css"><link rel="stylesheet" href="/assets/core.css"></head>'),
      new URL(`${ORIGIN}/trip.html`),
      'trip-card',
    );
    dashboardSettle = vi.fn(async () => true);
    dashboardView = { name: 'dashboard', teardown: vi.fn(() => { order.push('dashboardTeardown'); }) as unknown as () => void, settle: dashboardSettle as unknown as () => Promise<boolean> };
    mountDashboard = vi.fn(() => { order.push('mountDashboard'); registerView(dashboardView); });
    dashboardShell = parseShell(dashboardHtml, new URL(`${ORIGIN}/dashboard.html`), 'trips-grid');
    setDestinations = vi.fn();
    const nav = document.createElement('travel-nav') as HTMLElement & { setDestinations?: unknown };
    nav.setDestinations = setDestinations;
    document.body.prepend(nav);
    loadEditor = async () => ({ initTripEdit: initEditor as unknown as () => void });
    loadTrip = async () => ({ mountTripPage: mountTrip as unknown as () => void });
    install();
  });

  afterEach(() => {
    off();
    clearView(tripView);
    clearView(editorView);
    clearView(dashboardView);
  });

  const flush = () => new Promise((r) => setTimeout(r, 0));
  const goEditor = async () => { click(addLink('trip-edit.html?tripId=16')); await flush(); };
  const popTo = async (url: string) => {
    window.history.replaceState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await flush();
  };

  it('swaps the page inside the document: teardown, then the editor shell, then the editor starts', async () => {
    const ev = click(addLink('trip-edit.html?tripId=16'));
    expect(ev.defaultPrevented).toBe(true);
    await flush();

    expect(isEntryStartDeferred()).toBe(true);
    expect(order).toEqual(['teardown', 'init']);
    expect(navigate).not.toHaveBeenCalled();
    expect(document.getElementById('trip-card')).toBeNull();
    expect(document.getElementById('te-workspace')).not.toBeNull();
    expect(document.getElementById('te-snackbar')).not.toBeNull();
    expect(document.querySelectorAll('.container')).toHaveLength(1);
    expect(document.querySelector('travel-nav')).not.toBeNull(); // the shared chrome stays
    expect(window.location.pathname + window.location.search).toBe('/trip-edit.html?tripId=16');
    expect(window.history.state).toEqual({ handoff: 'editor' });
    expect(document.title).toBe('Edit trip');
    expect(document.querySelector('title')!.getAttribute('data-i18n')).toBe('editor.title');
    expect(document.querySelector('meta[name="description"]')!.getAttribute('data-i18n-attr')).toContain('editor.metaDescription');
    expect(document.body.classList.contains('ready')).toBe(true);
  });

  it('turns the other page\'s stylesheets off and this one\'s on', async () => {
    await goEditor();
    const byHref = (h: string) => Array.from(document.head.querySelectorAll('link')).find((l) => l.href === `${ORIGIN}${h}`)!;
    expect(byHref('/assets/trip.css').disabled).toBe(true);
    expect(Boolean(byHref('/assets/core.css').disabled)).toBe(false);
    expect(Boolean(byHref('/assets/te.css').disabled)).toBe(false);
    // and back: the trip's come on again, the editor's go off
    click(addLink2('trip.html?tripId=16'));
    await flush();
    expect(Boolean(byHref('/assets/trip.css').disabled)).toBe(false);
    expect(byHref('/assets/te.css').disabled).toBe(true);
  });

  it('gives a page back the stylesheets it had added itself (a lazy map, shared with the other page)', async () => {
    const lazy = document.createElement('link');
    lazy.rel = 'stylesheet';
    lazy.href = '/assets/map-lazy.css'; // the trip page loaded it after its HTML; the editor's HTML does not list it
    document.head.append(lazy);
    await goEditor();
    expect(lazy.disabled).toBe(true); // the trip page's own styles must not bleed into the editor
    click(addLink2('trip.html?tripId=16'));
    await flush();
    expect(Boolean(lazy.disabled)).toBe(false); // but the trip page has them back
  });

  it('keeps stylesheets added while a module downloads off the screen until the swap', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    off();
    loadEditor = async () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/assets/te.css';
      document.head.append(link); // what the bundler's preload does
      await gate;
      return { initTripEdit: initEditor as unknown as () => void };
    };
    install();
    click(addLink('trip-edit.html?tripId=16'));
    await flush();
    const added = Array.from(document.head.querySelectorAll('link')).find((l) => l.href === `${ORIGIN}/assets/te.css`)!;
    expect(added.media).toBe('not all');
    expect(teardown).not.toHaveBeenCalled();
    release();
    await flush();
    expect(added.hasAttribute('media')).toBe(false);
    expect(Boolean(added.disabled)).toBe(false);
  });

  it('is the normal navigation when the shell cannot be used, and the trip page is untouched', async () => {
    editorShell = null;
    const ev = click(addLink('trip-edit.html?tripId=16'));
    expect(ev.defaultPrevented).toBe(true); // handled in code, then sent on
    await flush();
    expect(navigate).toHaveBeenCalledWith(`${ORIGIN}/trip-edit.html?tripId=16`);
    expect(teardown).not.toHaveBeenCalled();
    expect(initEditor).not.toHaveBeenCalled();
    expect(document.getElementById('trip-card')).not.toBeNull();
    expect(window.location.pathname).toBe('/trip.html');
  });

  it('is the normal navigation when the module download fails, and the trip page is untouched', async () => {
    off();
    loadEditor = () => Promise.reject(new Error('offline'));
    install();
    click(addLink('trip-edit.html?tripId=16'));
    await flush();
    expect(navigate).toHaveBeenCalledOnce();
    expect(teardown).not.toHaveBeenCalled();
    expect(document.getElementById('trip-card')).not.toBeNull();
  });

  it('reloads the address when the editor throws while it starts', async () => {
    initEditor.mockImplementation(() => { throw new Error('boom'); });
    click(addLink('trip-edit.html?tripId=16'));
    await flush();
    expect(reload).toHaveBeenCalledOnce();
    expect(window.location.pathname).toBe('/trip-edit.html');
  });

  it('does nothing for clicks the browser should handle', async () => {
    const link = addLink('trip-edit.html?tripId=16');
    for (const init2 of [{ metaKey: true }, { ctrlKey: true }, { button: 1 }]) expect(click(link, init2).defaultPrevented).toBe(false);
    expect(click(addLink('trip-edit.html?tripId=16', { target: '_blank' })).defaultPrevented).toBe(false);
    expect(click(addLink('trip-edit.html?slug=x&tripId=16')).defaultPrevented).toBe(false);
    expect(click(addLink('profile.html')).defaultPrevented).toBe(false);
    await flush();
    expect(teardown).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not intercept when no view owns the document', async () => {
    clearView(tripView);
    expect(click(addLink('trip-edit.html?tripId=16')).defaultPrevented).toBe(false);
  });

  it('handles one click at a time', async () => {
    const link = addLink('trip-edit.html?tripId=16');
    click(link);
    click(link);
    await flush();
    expect(teardown).toHaveBeenCalledOnce();
    expect(initEditor).toHaveBeenCalledOnce();
  });

  describe('coming back from the editor', () => {
    it('a click on the trip link settles the editor, tears it down and starts the trip page in the same document', async () => {
      await goEditor();
      order.length = 0;
      const ev = click(addLink2('trip.html?tripId=16'));
      expect(ev.defaultPrevented).toBe(true);
      await flush();
      expect(order).toEqual(['editorTeardown', 'mountTrip']);
      expect(settle).toHaveBeenCalledOnce();
      expect(navigate).not.toHaveBeenCalled();
      expect(document.getElementById('te-workspace')).toBeNull();
      expect(document.getElementById('trip-card')).not.toBeNull();
      expect(window.location.pathname + window.location.search).toBe('/trip.html?tripId=16');
      expect(document.title).toBe('Trip – Itinerary');
    });

    it('unsynced, refused or offline work (settle says no) is the normal navigation, the editor untouched', async () => {
      await goEditor();
      settle.mockResolvedValue(false);
      click(addLink2('trip.html?tripId=16'));
      await flush();
      expect(navigate).toHaveBeenCalledWith(`${ORIGIN}/trip.html?tripId=16`);
      expect(editorTeardown).not.toHaveBeenCalled();
      expect(mountTrip).not.toHaveBeenCalled();
      expect(document.getElementById('te-workspace')).not.toBeNull();
    });

    it('Back swaps the trip page in again without a reload', async () => {
      await goEditor();
      await popTo('/trip.html?tripId=16');
      expect(mountTrip).toHaveBeenCalledOnce();
      expect(editorTeardown).toHaveBeenCalledOnce();
      expect(reload).not.toHaveBeenCalled();
      expect(document.getElementById('trip-card')).not.toBeNull();
    });

    it('Back while the editor is still loading its trip (its view not registered yet) is not lost: the trip page comes back once it registers', async () => {
      // The editor registers its view only after GET /trips/:id answers (pages/trip-edit.ts openEditor); with DPoP on that
      // took long enough for a quick Back to land in between, and the editor stayed on screen at the trip page's address.
      let finishLoading!: () => void;
      initEditor.mockImplementation(() => { order.push('init'); finishLoading = () => registerView(editorView); });
      await goEditor();
      expect(document.getElementById('te-workspace')).not.toBeNull();
      await popTo('/trip.html?tripId=16');
      expect(mountTrip).not.toHaveBeenCalled(); // nothing to tear down yet: the editor has not started
      finishLoading();
      await flush();
      await flush();
      expect(editorTeardown).toHaveBeenCalledOnce();
      expect(mountTrip).toHaveBeenCalledOnce();
      expect(reload).not.toHaveBeenCalled();
      expect(document.getElementById('trip-card')).not.toBeNull();
    });

    it('a Back while the editor never starts (its load failed) loads the address normally after a while', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        initEditor.mockImplementation(() => { order.push('init'); });
        click(addLink('trip-edit.html?tripId=16'));
        await vi.advanceTimersByTimeAsync(0);
        window.history.replaceState(null, '', '/trip.html?tripId=16');
        window.dispatchEvent(new PopStateEvent('popstate'));
        await vi.advanceTimersByTimeAsync(9_000);
        expect(reload).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_500);
        expect(reload).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('Back with unsaved work reloads (the browser asks as it always did)', async () => {
      await goEditor();
      settle.mockResolvedValue(false);
      await popTo('/trip.html?tripId=16');
      expect(reload).toHaveBeenCalledOnce();
      expect(mountTrip).not.toHaveBeenCalled();
    });

    it('Forward swaps the editor in again', async () => {
      await goEditor();
      await popTo('/trip.html?tripId=16');
      await popTo('/trip-edit.html?tripId=16');
      expect(initEditor).toHaveBeenCalledTimes(2);
      expect(document.getElementById('te-workspace')).not.toBeNull();
    });

    it('a Back inside the editor (same page, other hash) is left to the editor', async () => {
      await goEditor();
      await popTo('/trip-edit.html?tripId=16#route');
      expect(reload).not.toHaveBeenCalled();
      expect(mountTrip).not.toHaveBeenCalled();
      expect(editorTeardown).not.toHaveBeenCalled();
    });
  });

  describe('the dashboard', () => {
    it('a link to the dashboard from the trip page swaps it in: its shell, its own body parts, the top bar drawn again', async () => {
      const ev = click(addLink('dashboard.html'));
      expect(ev.defaultPrevented).toBe(true);
      await flush();
      expect(order).toEqual(['teardown', 'mountDashboard']);
      expect(document.getElementById('trips-grid')).not.toBeNull();
      expect(document.getElementById('create-trip-content')).not.toBeNull(); // a body part of the dashboard, outside .container
      expect(document.getElementById('trip-card')).toBeNull();
      expect(window.location.pathname).toBe('/dashboard.html');
      expect(setDestinations).toHaveBeenCalledWith([]); // the active link and the city links follow the new address
    });

    it('going on to a trip and back to the dashboard leaves one copy of each body part', async () => {
      click(addLink('dashboard.html'));
      await flush();
      const card = document.createElement('a');
      card.setAttribute('href', 'trip.html?tripId=16&destIndex=1');
      document.querySelector('.container')!.append(card);
      click(card);
      await flush();
      expect(document.getElementById('trip-card')).not.toBeNull();
      expect(document.querySelectorAll('#create-trip-content')).toHaveLength(0);
      await popTo('/dashboard.html');
      expect(document.querySelectorAll('#create-trip-content')).toHaveLength(1);
      expect(document.querySelectorAll('.container')).toHaveLength(1);
    });

    it('a trip being created, a code being verified or a dialog open (settle says no) keeps the normal navigation', async () => {
      click(addLink('dashboard.html'));
      await flush();
      dashboardSettle.mockResolvedValue(false);
      const card = document.createElement('a');
      card.setAttribute('href', 'trip.html?tripId=16');
      document.querySelector('.container')!.append(card);
      click(card);
      await flush();
      expect(navigate).toHaveBeenCalledWith(`${ORIGIN}/trip.html?tripId=16`);
      expect(document.getElementById('trips-grid')).not.toBeNull();
    });

    describe('a page that navigates by itself (goInDocument)', () => {
      it('hands the document over without a click; the view\'s own "half done" check can be skipped when its work just finished', async () => {
        click(addLink('dashboard.html'));
        await flush();
        dashboardSettle.mockResolvedValue(false); // a dialog is open and a trip was being created
        expect(goInDocument('trip-edit.html?tripId=9', { skipSettle: true })).toBe(true);
        await flush();
        expect(navigate).not.toHaveBeenCalled();
        expect(document.getElementById('te-workspace')).not.toBeNull();
        expect(window.location.pathname + window.location.search).toBe('/trip-edit.html?tripId=9');
      });

      it('without skipSettle the view still decides: refused means the normal navigation', async () => {
        click(addLink('dashboard.html'));
        await flush();
        dashboardSettle.mockResolvedValue(false);
        expect(goInDocument('trip-edit.html?tripId=9')).toBe(true);
        await flush();
        expect(navigate).toHaveBeenCalledWith(`${ORIGIN}/trip-edit.html?tripId=9`);
      });

      it('says no (so the caller navigates itself) for the page it is on, another origin, or while busy; and after the router is removed', async () => {
        click(addLink('dashboard.html'));
        await flush();
        expect(goInDocument('dashboard.html')).toBe(false);
        expect(goInDocument('https://elsewhere.example/trip-edit.html?tripId=1')).toBe(false);
        expect(goInDocument('profile.html')).toBe(false);
        off();
        expect(goInDocument('trip-edit.html?tripId=9')).toBe(false);
      });
    });

    it('does not take links to other pages (profile, the landing)', async () => {
      expect(click(addLink('profile.html')).defaultPrevented).toBe(false);
      expect(click(addLink('index.html')).defaultPrevented).toBe(false);
    });
  });

  it('removes its listeners, and a second install in the same document is the same router', async () => {
    expect(installAppRouter({ load: { editor: loadEditor, trip: loadTrip, dashboard: async () => ({ mountDashboard: () => undefined }) } })).toBe(off);
    off();
    expect(click(addLink('trip-edit.html?tripId=16')).defaultPrevented).toBe(false);
    install(); // afterEach calls the new off
  });
});
