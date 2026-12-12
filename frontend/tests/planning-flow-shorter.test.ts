// Audit 2026-12-12 UX-03: planning "5 days in Kyoto, 3 places a day" cost about 37 taps. Two of the fixes live here (the
// destination-first create dialog is in create-trip-destination-first.test.ts):
// - a tap on a day with no places moves the focus to that day's place search (the phone keeps its keyboard; one tap less a day),
//   while a day with places, and a chip pressed from the keyboard, keep the focus where it was;
// - the date shortcuts have "5 days".
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { accessOf } from '@/modules/collaboration';
import { dateShortcuts } from '@/modules/dateShortcuts';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountCityView } from '@/pages/trip-edit/views/cityView';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

const trip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'Kyoto, March 2027', description: null, start_date: '2027-03-04', end_date: '2027-03-08',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [{ id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-04', end_date: '2027-03-08', lat: 35, lng: 135, zoom_level: 12, order_index: 0, days: [] }],
});

function setup(isPicking = false) {
  let n = 100;
  const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: n++ })) }) as unknown as EditorApi;
  const store = new EditorStore(trip(), api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  const ctx: ViewCtx = {
    store, go: vi.fn(),
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => isPicking, focusOnMap: vi.fn(), isNew: false,
    createTrip: vi.fn(async () => {}),
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true),
    highlight: vi.fn(),
    access: accessOf(null),
    confirmDeleteTrip: vi.fn(),
  };
  const dest = store.trip.destinations[0]!;
  return { store, ctx, dest };
}

const chip = (date: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`#day-chips [data-date="${date}"]`)!;
/** A tap or a mouse click (detail 1), or a chip pressed with Enter or Space (detail 0). */
const press = (el: HTMLElement, detail: number): void => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })); };

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { vi.restoreAllMocks(); });

describe('changing day in the city view (UX-03)', () => {
  it('a tap on an empty day puts the focus in that day\'s place search', () => {
    const { ctx, dest } = setup();
    const view = mountCityView(ctx, dest._key, '2027-03-04');
    document.body.append(view.el);
    chip('2027-03-04').focus();
    press(chip('2027-03-05'), 1);
    expect(chip('2027-03-05').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(document.getElementById('act-search'));
  });

  it('a day that has places is for looking: the focus stays on its chip', () => {
    const { store, ctx, dest } = setup();
    store.addActivity(dest._key, '2027-03-05', { name: 'Fushimi Inari', lat: 35, lng: 135 });
    const view = mountCityView(ctx, dest._key, '2027-03-04');
    document.body.append(view.el);
    chip('2027-03-05').focus();
    press(chip('2027-03-05'), 1);
    expect(document.activeElement).toBe(chip('2027-03-05'));
  });

  it('from the keyboard (Enter or Space on the tab) the focus stays on the tab', () => {
    const { ctx, dest } = setup();
    const view = mountCityView(ctx, dest._key, '2027-03-04');
    document.body.append(view.el);
    chip('2027-03-05').focus();
    press(chip('2027-03-05'), 0);
    expect(document.activeElement).toBe(chip('2027-03-05'));
  });

  it('not while a pin is being dropped on the map', () => {
    const { ctx, dest } = setup(true);
    const view = mountCityView(ctx, dest._key, '2027-03-04');
    document.body.append(view.el);
    chip('2027-03-05').focus();
    press(chip('2027-03-05'), 1);
    expect(document.activeElement).not.toBe(document.getElementById('act-search'));
  });
});

describe('date shortcuts (UX-03)', () => {
  it('offer 5 days, which fills a five-day range', () => {
    document.body.innerHTML = '<input id="s" type="date"><input id="e" type="date">';
    const start = document.getElementById('s') as HTMLInputElement;
    const end = document.getElementById('e') as HTMLInputElement;
    const root = dateShortcuts({ start, end, now: () => new Date(2027, 2, 4) });
    document.body.append(root);
    const labels = [...root.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).toEqual(expect.arrayContaining(['3 days', '5 days', '1 week', '2 weeks']));
    [...root.querySelectorAll('button')].find((b) => b.textContent === '5 days')!.click();
    expect([start.value, end.value]).toEqual(['2027-03-04', '2027-03-08']);
  });
});
