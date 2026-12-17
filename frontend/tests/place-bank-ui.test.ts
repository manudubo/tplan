// The place bank in the city view (docs/design/PLACE-BANK.md, VITE_FEATURE_PLACE_BANK, off by default): "Ideas (n)" before the
// day chips; while it is shown the add box saves ideas; each idea has "Pasar a un día..." (a group of day buttons, Escape
// closes it and gives the focus back) and "Quitar"; "Repartir en los días" spreads them all. Every step works from the keyboard.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

async function searchAndPick(query: string): Promise<void> {
  const input = $<HTMLInputElement>('#act-search')!;
  input.value = query;
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await vi.waitFor(() => expect(document.querySelectorAll('#act-search-list [role="option"]').length).toBeGreaterThan(0));
  ($('#act-search-list [role="option"]') as HTMLElement).click();
}

beforeEach(() => { document.body.innerHTML = ''; window.localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('with the switch off (the default)', () => {
  it('the city view has no bank: no toggle, and a place goes to the day as before', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    await mount(ctx);
    expect($('#place-bank-toggle')).toBeNull();
    expect($('#place-bank')).toBeNull();
    await searchAndPick('kinkaku');
    expect(store.trip.bank.map((b) => b.name)).toEqual(['Nanzen-ji']);
    expect(store.trip.destinations[0]!.days.flatMap((d) => d.activities).map((a) => a.name)).toEqual(['Kinkaku-ji']);
  });
});

describe('with VITE_FEATURE_PLACE_BANK on', () => {
  beforeEach(() => { vi.stubEnv('VITE_FEATURE_PLACE_BANK', 'true'); });

  it('a trip without places opens on the bank; the add box saves ideas, and says so', async () => {
    const { store, ctx } = setup();
    await mount(ctx);
    const toggle = $('#place-bank-toggle')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.textContent).toBe('Ideas (0)');
    await vi.waitFor(() => expect($('#place-bank')).not.toBeNull());
    expect($('#act-search')!.closest('.place-box, .te-composer')!.querySelector('label')!.textContent).toBe('Add to ideas');
    await searchAndPick('kinkaku');
    expect(store.trip.bank.map((b) => b.name)).toEqual(['Kinkaku-ji']);
    expect(store.trip.destinations[0]!.days).toEqual([]);
    expect(names()).toEqual(['Kinkaku-ji']);
    expect(toggle.textContent).toBe('Ideas (1)');
    expect(document.activeElement).toBe($('#act-search'));
  });

  it('keyboard: "Move to a day..." opens the days, Escape closes them and gives the focus back, a day moves the idea', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794), idea(31, 'Gion', 35.0037, 135.7788)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji', 'Gion']));
    const move = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('.te-bank-item [data-role="bank-move"]')!;
    move().focus();
    move().click();
    expect(move().getAttribute('aria-expanded')).toBe('true');
    const group = document.getElementById(move().getAttribute('aria-controls')!)!;
    expect(group.hidden).toBe(false);
    expect(group.getAttribute('role')).toBe('group');
    const days = Array.from(group.querySelectorAll<HTMLButtonElement>('button'));
    expect(days.map((b) => b.textContent)).toHaveLength(5);
    expect(document.activeElement).toBe(days[0]);

    days[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(group.hidden).toBe(true);
    expect(move().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(move());

    move().click();
    const third = document.getElementById(move().getAttribute('aria-controls')!)!.querySelectorAll<HTMLButtonElement>('button')[2]!;
    expect(third.getAttribute('aria-label')).toMatch(/^Move Nanzen-ji to /);
    third.click();
    expect(store.trip.bank.map((b) => b.name)).toEqual(['Gion']);
    expect(store.trip.destinations[0]!.days.map((d) => [d.date, d.activities.map((a) => a.name)])).toEqual([['2026-03-03', ['Nanzen-ji']]]);
    // The focus goes to the idea that took its place, so the next one is one key away.
    expect(document.activeElement).toBe(move());
    expect(move().closest('li')!.textContent).toContain('Gion');
    expect(document.querySelector('[role="status"], [aria-live]')).not.toBeNull();
  });

  it('"Remove" takes the idea out (Undo window as for a place); the last one sends the focus to the search', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    $<HTMLButtonElement>('[data-role="bank-remove"]')!.click();
    expect(store.trip.bank).toEqual([]);
    expect(names()).toEqual([]);
    expect($('#place-bank-empty')!.hidden).toBe(false);
    expect(document.activeElement).toBe($('#act-search'));
    expect(store.undoDelete()).toBe(true);
    expect(store.trip.bank.map((b) => b.name)).toEqual(['Nanzen-ji']);
  });

  it('"Spread over the days" puts 15 ideas on the 5 days, 3 a day, in one press', async () => {
    const ideas = Array.from({ length: 15 }, (_, i) => idea(40 + i, `Place ${i}`, 35 + i / 200, 135.7 + (i % 3) / 100));
    const { store, ctx } = setup(ideas);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toHaveLength(15));
    $<HTMLButtonElement>('#place-bank-spread')!.click();
    expect(store.trip.bank).toEqual([]);
    const days = store.trip.destinations[0]!.days;
    expect(days.map((d) => d.activities.length)).toEqual([3, 3, 3, 3, 3]);
    expect($('#place-bank-spread')!.hidden).toBe(true);
  });

  it('a day chip leaves the bank; the toggle brings it back; a trip with places opens on its day', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    store.addActivity(store.trip.destinations[0]!._key, '2026-03-01', { name: 'Kinkaku-ji' });
    await mount(ctx);
    const toggle = $('#place-bank-toggle')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect($('#day-chips .day-btn.active')).not.toBeNull();
    toggle.click();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect($('#day-chips .day-btn.active')).toBeNull();
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    $<HTMLElement>('#day-chips [data-date="2026-03-02"]')!.click();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect($('.te-bank-slot')!.hidden).toBe(true);
  });

  it('a Viewer reads the ideas but gets no button that changes them', async () => {
    const { ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    const view = await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    lockControls(view.el);
    expect($('#place-bank-toggle')!.hidden).toBe(false);
    for (const sel of ['[data-role="bank-move"]', '[data-role="bank-remove"]', '#place-bank-spread']) expect($(sel)!.hidden).toBe(true);
  });
});

describe('the switch is declared like the others (default off)', () => {
  const read = (p: string): string => readFileSync(resolve(__dirname, '../..', p), 'utf8');
  it('in the self-host build and its docs', () => {
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_FEATURE_PLACE_BANK=/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_PLACE_BANK=${VITE_FEATURE_PLACE_BANK}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_PLACE_BANK: ${FEATURE_PLACE_BANK:-false}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_PLACE_BANK=false$/m);
    expect(read('docs/SELF-HOSTING.md')).toContain('FEATURE_PLACE_BANK');
  });
});
