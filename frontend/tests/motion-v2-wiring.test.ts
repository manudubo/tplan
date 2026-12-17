// Motion v2 wiring (docs/design/MOTION-SYSTEM.md): the day tabs of the city pages, the trip page and the editor, a stop dropped
// in the editor's route and a sheet the person closes go through the motion helpers. Here the helpers record the call and
// apply the change at once, so these tests check WHAT is wrapped and with which arguments; motion-v2.test.ts checks the helpers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import '@/i18n/areas/mapText';
import '@/i18n/areas/site';
import { ITINERARY } from '@/data/itinerary';
import { renderCityShell } from '@/modules/cityPage';
import { accessOf } from '@/modules/collaboration';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountCityView } from '@/pages/trip-edit/views/cityView';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

const rec = vi.hoisted(() => ({ day: [] as Array<{ person: boolean; order: readonly string[]; from: string | null; to: string | null }> }));
vi.mock('@/modules/motion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/motion')>();
  return {
    ...actual,
    dayTabTransition: (person: boolean, apply: () => void, order: readonly string[], from: string | null, to: string | null) => {
      rec.day.push({ person, order, from, to });
      apply();
    },
  };
});

const src = (rel: string): string => readFileSync(join(__dirname, '..', 'src', rel), 'utf8');

beforeEach(() => { rec.day.length = 0; document.body.innerHTML = ''; });
afterEach(() => { vi.restoreAllMocks(); });

describe('day tab on the demo city pages', () => {
  it('goes through dayTabTransition with the tab order and both days; a scripted click is marked as not the person', () => {
    document.body.innerHTML = '<div class="legend"><div id="legend-grid"></div><div id="hotel-info"></div></div><div id="day-selector"></div>';
    renderCityShell('kyoto');
    const days = Object.keys(ITINERARY['kyoto']!.days);
    document.querySelector<HTMLElement>(`.day-btn[data-day="${days[1]}"]`)!.click();
    expect(rec.day).toEqual([{ person: false, order: days, from: null, to: days[1] }]);
    const shown = [...document.querySelectorAll<HTMLElement>('.day-group')].filter((g) => g.style.display !== 'none');
    expect(shown.map((g) => g.dataset['day'])).toEqual([days[1]]);
    document.querySelector<HTMLElement>(`.day-btn[data-day="${days[0]}"]`)!.click();
    expect(rec.day[1]).toMatchObject({ from: days[1], to: days[0] });
  });
});

describe('day tab on the trip page', () => {
  it("wraps only the list change, and passes the event's own trust", () => {
    const s = src('pages/tripDetail.ts');
    expect(s).toContain('dayTabTransition(e.isTrusted, apply, Object.keys(data.days), activeDay, to)');
    expect(s).toMatch(/showGroups\(\(\) => groups\(\)\.forEach\(\(g\) => \{ g\.hidden = false; \}\), null\)/);
    expect(s).toMatch(/showGroups\(\(\) => groups\(\)\.forEach\(\(g\) => \{ g\.hidden = g\.dataset\['day'\] !== selectedDay; \}\), selectedDay\)/);
  });
});

describe('day tab in the editor', () => {
  const trip = (): ApiTrip => ({
    id: '1', user_id: '1', name: 'Kyoto', description: null, start_date: '2027-03-04', end_date: '2027-03-06',
    cover_image_url: null, is_public: false, public_slug: null,
    destinations: [{ id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-04', end_date: '2027-03-06', lat: 35, lng: 135, zoom_level: 12, order_index: 0, days: [] }],
  });
  function mount() {
    const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: 7 })) }) as unknown as EditorApi;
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
    const view = mountCityView(ctx, store.trip.destinations[0]!._key, '2027-03-04');
    document.body.append(view.el);
    return { ctx };
  }
  const chip = (date: string): HTMLElement => document.querySelector<HTMLElement>(`#day-chips [data-date="${date}"]`)!;

  it('a tap on a tab and the arrow keys go through dayTabTransition; the tab is selected and the address follows', () => {
    const { ctx } = mount();
    chip('2027-03-06').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(rec.day).toEqual([{ person: false, order: ['2027-03-04', '2027-03-05', '2027-03-06'], from: '2027-03-04', to: '2027-03-06' }]);
    expect(chip('2027-03-06').getAttribute('aria-selected')).toBe('true');
    expect(ctx.go).toHaveBeenLastCalledWith(expect.objectContaining({ date: '2027-03-06' }));
    chip('2027-03-06').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(rec.day[1]).toMatchObject({ from: '2027-03-06', to: '2027-03-05' });
    expect(chip('2027-03-05').getAttribute('aria-selected')).toBe('true');
  });
});
