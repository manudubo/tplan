// Round 5 of the place bank in the city view (docs/design/PLACE-BANK.md, VITE_FEATURE_PLACE_BANK): edit an idea, its city,
// a place back to ideas, the Undo of "Spread over the days", and dragging an idea onto a day (pointer and touch), with
// "Move to a day..." staying the way without a drag (WCAG 2.2, 2.5.7).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { accessOf } from '@/modules/collaboration';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountCityView } from '@/pages/trip-edit/views/cityView';
import { lockControls } from '@/pages/trip-edit/ui/readOnly';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

const trip = (bank: unknown[] = []): ApiTrip => ({
  id: '1', user_id: '1', name: 'Kyoto', description: null, start_date: '2026-03-01', end_date: '2026-03-05',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [
    { id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-03-01', end_date: '2026-03-05', lat: 35.01, lng: 135.77, zoom_level: 12, order_index: 0, days: [] },
  ],
  bank,
} as unknown as ApiTrip);

function setup(bank: unknown[] = []) {
  let n = 100;
  const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: n++, version: 1 })) }) as unknown as EditorApi;
  const queue = new SaveQueue({ retryDelaysMs: [], isOnline: () => false });
  const store = new EditorStore(trip(bank), api, queue, { debounceMs: 10, undoMs: 50 });
  const ctx: ViewCtx = {
    store, go: vi.fn(),
    createSearch: () => new PlaceSearch({ search: async () => [{ lat: '35.0394', lon: '135.7292', display_name: 'Kinkaku-ji, Kyoto, Japan' }], mode: 'direct' }),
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

const idea = (id: number, name: string, lat: number, lng: number) => ({ id, version: 1, name, lat: String(lat), lng: String(lng), notes: null, maps_url: null });
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const names = (): string[] => Array.from(document.querySelectorAll('.te-bank-name')).map((e) => e.textContent ?? '');

async function mount(ctx: ViewCtx, date: string | null = null) {
  const view = mountCityView(ctx, ctx.store.trip.destinations[0]!._key, date);
  document.body.append(view.el);
  ctx.store.subscribe((e) => view.update(e)); // as the editor shell does (app.ts)
  return view;
}


beforeEach(() => { document.body.innerHTML = ''; window.localStorage.clear(); vi.stubEnv('VITE_FEATURE_PLACE_BANK', 'true'); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('editing an idea', () => {
  it('"Edit" opens the form with the name and notes; Escape closes it and gives the focus back; Save keeps the change', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    const edit = (): HTMLButtonElement => $<HTMLButtonElement>('[data-role="bank-edit"]')!;
    expect(edit().getAttribute('aria-label')).toBe('Edit Nanzen-ji');
    edit().click();
    const form = document.getElementById(edit().getAttribute('aria-controls')!)!;
    expect(form.hidden).toBe(false);
    expect(edit().getAttribute('aria-expanded')).toBe('true');
    const name = form.querySelector<HTMLInputElement>('[data-role="bank-name"]')!;
    expect(document.activeElement).toBe(name);
    expect(name.value).toBe('Nanzen-ji');
    expect(form.querySelector('label[for="' + name.id + '"]')!.textContent).toBe('Name');

    name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(form.hidden).toBe(true);
    expect(document.activeElement).toBe(edit());

    edit().click();
    const f2 = document.getElementById(edit().getAttribute('aria-controls')!)!;
    f2.querySelector<HTMLInputElement>('[data-role="bank-name"]')!.value = '  Nanzen-ji temple ';
    f2.querySelector<HTMLTextAreaElement>('[data-role="bank-notes"]')!.value = 'Aqueduct';
    f2.querySelector<HTMLButtonElement>('[data-role="bank-save"]')!.click();
    expect(store.trip.bank[0]).toMatchObject({ name: 'Nanzen-ji temple', notes: 'Aqueduct' });
    expect(names()).toEqual(['Nanzen-ji temple']);
    expect($('.te-bank-note')!.textContent).toBe('Aqueduct');
    expect(document.activeElement).toBe(edit());
  });

  it('an empty name is refused in place, with the reason, and nothing is saved', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    $<HTMLButtonElement>('[data-role="bank-edit"]')!.click();
    const name = $<HTMLInputElement>('[data-role="bank-name"]')!;
    name.value = '   ';
    $<HTMLButtonElement>('[data-role="bank-save"]')!.click();
    expect(store.trip.bank[0]!.name).toBe('Nanzen-ji');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect($('[data-role="bank-name-error"]')!.textContent).toBe('Type a name.');
  });

  it('a Viewer gets no "Edit"', async () => {
    const { ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    const view = await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    lockControls(view.el);
    expect($('[data-role="bank-edit"]')!.hidden).toBe(true);
  });
});
