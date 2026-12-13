// FEWER-DOCUMENTS-SESSION-CHECKS.md, phase 1: the editor can be unmounted inside a document that goes on living.
// The real mountEditor on the real trip-edit.html body; every listener it (or a module it loads) puts on window,
// document or a MediaQueryList must be gone after dispose(), and a second mount must not double anything.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { mountEditor, type EditorDeps } from '@/pages/trip-edit/app';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import type { ApiTrip } from '@/types';
import { trackPageListeners, type PageListener, type PageListenerTracker } from './helpers/pageListeners';

const BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'trip-edit.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

const trip: ApiTrip = {
  id: '1', user_id: '1', name: 'Japan', description: null, start_date: '2026-02-22', end_date: '2026-03-24',
  cover_image_url: null, is_public: false, public_slug: null, destinations: [], transits: [],
};

function deps(): EditorDeps {
  const noop = vi.fn(async () => ({}));
  return {
    api: new Proxy({}, { get: () => noop }) as unknown as EditorDeps['api'],
    fetchTrip: vi.fn(async () => trip),
    makeTrip: vi.fn(async () => trip),
    createSearch: () => new PlaceSearch({ search: async () => [] }),
  };
}

let tracker: PageListenerTracker;
const live = (): PageListener[] => tracker.live();

beforeEach(() => {
  document.body.innerHTML = BODY;
  window.history.replaceState(null, '', '/tplan/trip-edit.html?tripId=1#route');
  tracker = trackPageListeners();
});

afterEach(() => {
  tracker.stop();
  document.body.innerHTML = '';
});

describe('mountEditor().dispose()', () => {
  it('leaves no window, document or media-query listener behind', () => {
    const app = mountEditor({ trip }, deps());
    expect(live().length).toBeGreaterThan(0); // the editor did register page-level listeners
    app.dispose();
    expect(live().map((r) => r.type)).toEqual([]);
  });

  it('is idempotent', () => {
    const app = mountEditor({ trip }, deps());
    app.dispose();
    expect(() => app.dispose()).not.toThrow();
    expect(live()).toEqual([]);
  });

  it('a second mount after dispose registers the same amount, not more (no accumulation)', () => {
    // A warm-up mount first: the bottom bar is a custom element that the first mount in a document may define lazily, and its
    // listeners must not count as "more" for the mount that comes after it.
    mountEditor({ trip }, deps()).dispose();
    document.body.innerHTML = BODY;
    const first = mountEditor({ trip }, deps());
    const n = live().length;
    first.dispose();
    document.body.innerHTML = BODY;
    const second = mountEditor({ trip }, deps());
    expect(live().length).toBe(n);
    second.dispose();
    document.body.innerHTML = ''; // the bottom bar is page chrome: it lets go of its listeners when its element leaves the document
    expect(live()).toEqual([]);
  });

  it('stops reacting to popstate after dispose (the trip page owns history again)', () => {
    const app = mountEditor({ trip }, deps());
    const go = vi.spyOn(app, 'go');
    app.dispose();
    window.history.replaceState(null, '', '/tplan/trip-edit.html?tripId=1#share');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(go).not.toHaveBeenCalled();
  });
});
