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
import { openSheet } from '@/modules/sheet';
import { accessOf } from '@/modules/collaboration';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountCityView } from '@/pages/trip-edit/views/cityView';
import { mountRouteView } from '@/pages/trip-edit/views/routeView';
import { makeSortable } from '@/pages/trip-edit/ui/sortable';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

const rec = vi.hoisted(() => ({
  day: [] as Array<{ person: boolean; order: readonly string[]; from: string | null; to: string | null }>,
  motion: [] as Array<{ kind: string; named: number }>,
}));
vi.mock('@/modules/motion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/motion')>();
  return {
    ...actual,
    dayTabTransition: (person: boolean, apply: () => void, order: readonly string[], from: string | null, to: string | null) => {
      rec.day.push({ person, order, from, to });
      apply();
    },
    runMotionTransition: (kind: string, update: () => void, opts: { named?: () => readonly HTMLElement[] } = {}) => {
      rec.motion.push({ kind, named: opts.named?.().length ?? 0 });
      update();
      return true;
    },
  };
});

const src = (rel: string): string => readFileSync(join(__dirname, '..', 'src', rel), 'utf8');

beforeEach(() => { rec.day.length = 0; rec.motion.length = 0; document.body.innerHTML = ''; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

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

const ptr = (type: string, y = 0): Event =>
  Object.assign(new MouseEvent(type, { bubbles: true, clientX: 5, clientY: y, button: 0 }), { pointerId: 1, pointerType: 'touch' });
const rect = (top: number): DOMRect => ({ top, bottom: top + 40, height: 40, left: 0, right: 300, width: 300, x: 0, y: top, toJSON: () => ({}) } as DOMRect);
const rowsAt = (rows: Element[]): void => rows.forEach((li, i) => { vi.spyOn(li, 'getBoundingClientRect').mockReturnValue(rect(i * 50)); });

describe('a stop moved in the editor route', () => {
  it('the sortable hands a released drag to onDrop, and a key press never goes through it', () => {
    const ul = document.body.appendChild(document.createElement('ul'));
    for (let i = 0; i < 3; i++) {
      const li = ul.appendChild(document.createElement('li'));
      li.dataset['key'] = `k${i}`;
      li.appendChild(document.createElement('button')).className = 'grip';
    }
    rowsAt([...ul.children]);
    const onMove = vi.fn();
    const onDrop = vi.fn((commit: () => void) => commit());
    makeSortable(ul, { handle: '.grip', onMove, onDrop });
    const grip = ul.children[0]!.querySelector<HTMLElement>('.grip')!;
    grip.dispatchEvent(ptr('pointerdown', 20));
    grip.dispatchEvent(ptr('pointermove', 140));
    grip.dispatchEvent(ptr('pointerup', 140));
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith(0, 2);
    grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(onMove).toHaveBeenCalledTimes(2);
    expect(onDrop).toHaveBeenCalledTimes(1);
  });

  it("dropping a stop runs the move inside runMotionTransition('reorder') with every row named; the buttons stay instant", () => {
    const dest = (id: string, name: string, i: number) => ({ id, trip_id: '1', city_name: name, country: 'Japan', start_date: null, end_date: null, lat: 35, lng: 135, zoom_level: 12, order_index: i, days: [] });
    const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: 9 })) }) as unknown as EditorApi;
    const tripWith: ApiTrip = { id: '1', user_id: '1', name: 'Japan', description: null, start_date: null, end_date: null, cover_image_url: null, is_public: false, public_slug: null,
      destinations: [dest('1', 'Tokyo', 0), dest('2', 'Kyoto', 1), dest('3', 'Osaka', 2)] } as unknown as ApiTrip;
    const store = new EditorStore(tripWith, api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 5 });
    const ctx = { store, go: vi.fn(), access: accessOf(null), createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
      pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew: false, createTrip: vi.fn(async () => {}),
      tripPageUrl: (id: string) => `https://x/${id}`, publicPageUrl: (s: string) => `https://x/${s}`, copyText: vi.fn(async () => true),
      highlight: vi.fn(), confirmDeleteTrip: vi.fn() } as unknown as ViewCtx;
    const view = mountRouteView(ctx);
    document.body.append(view.el);
    store.subscribe(() => view.update({ kind: 'structure' }));
    const rows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-key]')].filter((r) => r.querySelector('[data-role="grip"]'));
    expect(rows()).toHaveLength(3);
    rowsAt(rows());
    const grip = rows()[0]!.querySelector<HTMLElement>('[data-role="grip"]')!;
    grip.dispatchEvent(ptr('pointerdown', 20));
    grip.dispatchEvent(ptr('pointermove', 140));
    grip.dispatchEvent(ptr('pointerup', 140));
    expect(rec.motion).toEqual([{ kind: 'reorder', named: 3 }]);
    expect(store.trip.destinations.map((d) => d.city_name)).toEqual(['Kyoto', 'Osaka', 'Tokyo']);
    rows()[0]!.querySelector<HTMLElement>('[data-role="down"]')!.click();
    expect(rec.motion).toHaveLength(1);
    expect(store.trip.destinations.map((d) => d.city_name)).toEqual(['Osaka', 'Kyoto', 'Tokyo']);
  });
});

describe('a sheet or dialog the person closes', () => {
  it("with the switch on, the close button goes through runMotionTransition('sheet'); close() from code does not", async () => {
    const off = openSheet({ title: 'Off', body: document.createElement('div') });
    off.element.querySelector<HTMLButtonElement>('.jp-sheet__close')!.click();
    expect(off.element.isConnected).toBe(false); // switch off: closed at once, nothing recorded
    expect(rec.motion).toEqual([]);
    vi.stubEnv('VITE_FEATURE_MOTION_V2', 'true');
    const a = openSheet({ title: 'A', body: document.createElement('div') });
    a.element.querySelector<HTMLButtonElement>('.jp-sheet__close')!.click();
    await vi.waitFor(() => expect(rec.motion).toEqual([{ kind: 'sheet', named: 0 }]));
    expect(a.element.isConnected).toBe(false);
    const b = openSheet({ title: 'B', body: document.createElement('div') });
    b.close();
    expect(rec.motion).toHaveLength(1);
    expect(b.element.isConnected).toBe(false);
  });
});
