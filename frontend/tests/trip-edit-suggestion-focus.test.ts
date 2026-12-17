// E-02 (docs/design/ux-ronda-4/heuristica-wcag22.md): "+ Add" on a suggestion card must not send the focus to the search
// box (a phone opens its keyboard over the suggestions that are left). After a suggestion the focus goes to the next card's
// add button; after a search it still goes back to the box.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { accessOf } from '@/modules/collaboration';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

vi.mock('@/modules/suggestions', async (orig) => {
  const real = await orig<typeof import('@/modules/suggestions')>();
  return {
    ...real,
    fetchSuggestionCandidates: vi.fn(async () => [
      { name: 'Kinkaku-ji', lat: 35.0394, lng: 135.7292 },
      { name: 'Ginkaku-ji', lat: 35.0270, lng: 135.7982 },
      { name: 'Nijo Castle', lat: 35.0142, lng: 135.7482 },
      { name: 'Tofuku-ji', lat: 34.9769, lng: 135.7737 },
    ]),
  };
});

const trip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'T', description: null, start_date: '2026-02-22', end_date: '2026-02-24',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [{ id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24', lat: 35, lng: 135.75, zoom_level: 12, order_index: 0, days: [] }],
});

function setup() {
  let n = 100;
  const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: n++ })) }) as unknown as EditorApi;
  const store = new EditorStore(trip(), api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  const ctx: ViewCtx = {
    store, go: vi.fn(),
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew: false,
    createTrip: vi.fn(async () => {}),
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true),
    highlight: vi.fn(),
    access: accessOf(null),
    confirmDeleteTrip: vi.fn(),
  };
  return { store, ctx };
}

const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { vi.restoreAllMocks(); });

describe('suggestion "+ Add" keeps the keyboard closed (E-02)', () => {
  it('moves the focus to the next suggestion, not to the search box', async () => {
    const { mountCityView } = await import('@/pages/trip-edit/views/cityView');
    const { store, ctx } = setup();
    const dest = store.trip.destinations[0]!;
    const view = mountCityView(ctx, dest._key, '2026-02-22');
    document.body.append(view.el);
    await vi.waitFor(() => expect(document.querySelectorAll('.te-suggestion-add').length).toBeGreaterThan(0));

    const first = document.querySelector<HTMLButtonElement>('.te-suggestion-add')!;
    first.focus();
    first.click();
    view.update({ kind: 'structure' });
    await frame();

    expect(dest.days.find((d) => d.date === '2026-02-22')!.activities.map((a) => a.name)).toEqual(['Kinkaku-ji']);
    const active = document.activeElement as HTMLElement;
    expect(active.tagName).toBe('BUTTON');
    expect(active.classList.contains('te-suggestion-add')).toBe(true);
    expect(active.getAttribute('aria-label')).not.toContain('Kinkaku-ji');
    expect(document.querySelector('.te-suggestions')!.contains(active)).toBe(true);
    view.destroy();
  });
});
