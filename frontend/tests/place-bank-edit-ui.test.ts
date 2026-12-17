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

const trip = (bank: unknown[] = [], osaka = false): ApiTrip => ({
  id: '1', user_id: '1', name: 'Kyoto', description: null, start_date: '2026-03-01', end_date: '2026-03-05',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [
    { id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-03-01', end_date: '2026-03-05', lat: 35.01, lng: 135.77, zoom_level: 12, order_index: 0, days: [] },
    ...(osaka ? [{ id: '6', trip_id: '1', city_name: 'Osaka', country: 'Japan', start_date: '2026-03-06', end_date: '2026-03-07', lat: 34.69, lng: 135.5, zoom_level: 12, order_index: 1, days: [] }] : []),
  ],
  bank,
} as unknown as ApiTrip);

function setup(bank: unknown[] = [], osaka = false) {
  let n = 100;
  const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: n++, version: 1 })) }) as unknown as EditorApi;
  const queue = new SaveQueue({ retryDelaysMs: [], isOnline: () => false });
  const store = new EditorStore(trip(bank, osaka), api, queue, { debounceMs: 10, undoMs: 50 });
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

describe('the city of an idea (0043)', () => {
  const withCity = (id: number, name: string, dest: number | null) => ({ ...idea(id, name, 35, 135), destination_id: dest });

  it('a city lists its own ideas and those of the whole trip; the toggle counts those', async () => {
    const { ctx } = setup([withCity(30, 'Nanzen-ji', null), withCity(31, 'Fushimi Inari', 5), withCity(32, 'Dotonbori', 6)], true);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji', 'Fushimi Inari']));
    expect($('#place-bank-toggle')!.textContent).toContain('2');
    expect(Array.from(document.querySelectorAll('.te-bank-note')).map((e) => e.textContent)).toEqual(['For Kyoto']);
  });

  it('the edit form offers the city when the trip has two or more; moving an idea away takes it off this list and keeps the focus in it', async () => {
    const { store, ctx } = setup([withCity(31, 'Fushimi Inari', 5), withCity(33, 'Kiyomizu-dera', 5)], true);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Fushimi Inari', 'Kiyomizu-dera']));
    $<HTMLButtonElement>('[data-role="bank-edit"]')!.click();
    const city = $<HTMLSelectElement>('[data-role="bank-city"]')!;
    expect(Array.from(city.options).map((o) => o.textContent)).toEqual(['The whole trip (shown in every city)', 'Kyoto', 'Osaka']);
    expect(city.value).toBe(store.trip.destinations[0]!._key);
    city.value = store.trip.destinations[1]!._key;
    city.dispatchEvent(new Event('change', { bubbles: true }));
    $<HTMLButtonElement>('[data-role="bank-save"]')!.click();
    expect(names()).toEqual(['Kiyomizu-dera']);
    expect(store.trip.bank[0]!._dest).toBe(store.trip.destinations[1]!._key);
    expect(document.activeElement).toBe($('[data-role="bank-move"]'));
  });

  it('with one city there is no city field, and an idea added there is of the whole trip', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    $<HTMLButtonElement>('[data-role="bank-edit"]')!.click();
    expect($('[data-role="bank-city"]')).toBeNull();
    expect(store.trip.bank[0]!._dest ?? null).toBeNull();
  });
});

describe('a place of a day back to the ideas', () => {
  it('each place has "Back to ideas" named with it; it leaves the day, the undo bar says so and the focus goes to the next place', async () => {
    const { store, ctx } = setup([]);
    const kyoto = store.trip.destinations[0]!._key;
    store.addActivity(kyoto, '2026-03-01', { name: 'Kinkaku-ji' });
    store.addActivity(kyoto, '2026-03-01', { name: 'Ryoan-ji' });
    const undo: unknown[] = [];
    store.onUndo((u) => undo.push(u));
    await mount(ctx, '2026-03-01');
    const back = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-role="to-bank"]'));
    expect(back.map((b) => b.getAttribute('aria-label'))).toEqual(['Move Kinkaku-ji back to ideas', 'Move Ryoan-ji back to ideas']);
    back[0]!.click();
    expect(store.trip.destinations[0]!.days[0]!.activities.map((a) => a.name)).toEqual(['Ryoan-ji']);
    expect(store.trip.bank.map((i) => i.name)).toEqual(['Kinkaku-ji']);
    expect(undo.at(-1)).toEqual({ label: 'Kinkaku-ji', verb: 'toBank' });
    expect((document.activeElement as HTMLInputElement).value).toBe('Ryoan-ji');
    expect($('#place-bank-toggle')!.textContent).toContain('1');
  });

  it('a Viewer gets no "Back to ideas"; with the switch off there is none', async () => {
    const { store, ctx } = setup([]);
    store.addActivity(store.trip.destinations[0]!._key, '2026-03-01', { name: 'Kinkaku-ji' });
    const view = await mount(ctx, '2026-03-01');
    lockControls(view.el);
    expect($('[data-role="to-bank"]')!.hidden).toBe(true);
    document.body.innerHTML = '';
    vi.stubEnv('VITE_FEATURE_PLACE_BANK', 'false');
    await mount(ctx, '2026-03-01');
    expect($('[data-role="to-bank"]')).toBeNull();
  });
});

describe('the undo of "Spread over the days"', () => {
  it('the spread offers one Undo for all the ideas; Undo shows them in the bank again', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794), idea(31, 'Fushimi Inari', 34.967, 135.773), idea(32, 'Ginkaku-ji', 35.027, 135.798)]);
    const undo: unknown[] = [];
    store.onUndo((u) => undo.push(u));
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji', 'Fushimi Inari', 'Ginkaku-ji']));
    $<HTMLButtonElement>('#place-bank-spread')!.click();
    expect(store.trip.bank).toEqual([]);
    expect(undo.at(-1)).toEqual({ label: '3 places', verb: 'spread' });
    expect(store.undoDelete()).toBe(true);
    expect(store.trip.bank.map((i) => i.name)).toEqual(['Nanzen-ji', 'Fushimi Inari', 'Ginkaku-ji']);
    expect(store.trip.destinations[0]!.days.flatMap((d) => d.activities)).toEqual([]);
  });
});

describe('dragging an idea onto a day (pointer and touch)', () => {
  const ptr = (type: string, x: number, y: number, pointerType = 'touch'): Event =>
    Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }), { pointerId: 7, pointerType });
  const under = (el: Element | null): void => {
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => el;
  };
  const grip = (): HTMLButtonElement => $<HTMLButtonElement>('[data-role="bank-grip"]')!;

  it('each idea has a handle named with it, out of the tab order and tied to the hint that names the way without a drag', async () => {
    const { ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    expect(grip().getAttribute('aria-label')).toBe('Drag Nanzen-ji to a day');
    expect(grip().getAttribute('tabindex')).toBe('-1');
    const hint = document.getElementById(grip().getAttribute('aria-describedby')!)!;
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toBe('Drag an idea onto a day tab, or use "Move to a day...".');
  });

  it('a touch drag over a day tab marks it, a ghost with the name follows, and the release puts the idea on that day', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794), idea(31, 'Ginkaku-ji', 35.027, 135.798)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji', 'Ginkaku-ji']));
    const tab = $<HTMLElement>('#day-chips [data-date="2026-03-03"]')!;
    const row = grip().closest('li')!;
    grip().dispatchEvent(ptr('pointerdown', 10, 300));
    under(tab);
    grip().dispatchEvent(ptr('pointermove', 60, 40));
    expect(tab.classList.contains('is-drop-target')).toBe(true);
    expect(row.classList.contains('is-dragging')).toBe(true);
    const ghost = $('.te-drag-ghost')!;
    expect(ghost.textContent).toBe('Nanzen-ji');
    expect(ghost.getAttribute('aria-hidden')).toBe('true');
    expect(ghost.style.transform).toBe('translate(60px, 40px)');
    grip().dispatchEvent(ptr('pointerup', 60, 40));
    expect(store.trip.destinations[0]!.days.map((d) => [d.date, d.activities.map((a) => a.name)])).toEqual([['2026-03-03', ['Nanzen-ji']]]);
    expect(names()).toEqual(['Ginkaku-ji']);
    expect($('.te-drag-ghost')).toBeNull();
    expect(tab.classList.contains('is-drop-target')).toBe(false);
    expect(document.activeElement).toBe($('[data-role="bank-move"]'));
  });

  it('with a mouse too; released anywhere else, cancelled, or put back with Escape, nothing moves and no list opens', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    const tab = $<HTMLElement>('#day-chips [data-date="2026-03-02"]')!;
    grip().dispatchEvent(ptr('pointerdown', 10, 300, 'mouse'));
    under(document.body);
    grip().dispatchEvent(ptr('pointermove', 200, 200, 'mouse'));
    grip().dispatchEvent(ptr('pointerup', 200, 200, 'mouse'));
    grip().click(); // the click a released drag leaves behind is swallowed
    expect($('[data-role="bank-days"]')!.hidden).toBe(true);

    grip().dispatchEvent(ptr('pointerdown', 10, 300));
    under(tab);
    grip().dispatchEvent(ptr('pointermove', 60, 40));
    grip().dispatchEvent(ptr('pointercancel', 60, 40));
    expect(tab.classList.contains('is-drop-target')).toBe(false);

    grip().dispatchEvent(ptr('pointerdown', 10, 300));
    grip().dispatchEvent(ptr('pointermove', 60, 40));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect($('.te-drag-ghost')).toBeNull();
    grip().dispatchEvent(ptr('pointerup', 60, 40));
    expect(store.trip.bank.map((i) => i.name)).toEqual(['Nanzen-ji']);
    expect(store.trip.destinations[0]!.days).toEqual([]);
  });

  it('a press that does not travel is a tap: it opens "Move to a day..." (the keyboard way stays that button)', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    under($('#day-chips [data-date="2026-03-02"]'));
    grip().dispatchEvent(ptr('pointerdown', 10, 300));
    grip().dispatchEvent(ptr('pointermove', 12, 302));
    grip().dispatchEvent(ptr('pointerup', 12, 302));
    expect(store.trip.bank).toHaveLength(1);
    grip().click();
    const picker = $('[data-role="bank-days"]')!;
    expect(picker.hidden).toBe(false);
    picker.querySelector<HTMLButtonElement>('[data-date="2026-03-04"]')!.click();
    expect(store.trip.destinations[0]!.days.map((d) => d.date)).toEqual(['2026-03-04']);
  });

  it('a drag can also end on a day of an open "Move to a day..." list', async () => {
    const { store, ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794), idea(31, 'Ginkaku-ji', 35.027, 135.798)]);
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji', 'Ginkaku-ji']));
    $<HTMLButtonElement>('[data-role="bank-move"]')!.click();
    const day = $<HTMLElement>('[data-role="bank-days"] [data-date="2026-03-05"]')!;
    const second = document.querySelectorAll<HTMLButtonElement>('[data-role="bank-grip"]')[1]!;
    second.dispatchEvent(ptr('pointerdown', 10, 300));
    under(day);
    second.dispatchEvent(ptr('pointermove', 30, 100));
    second.dispatchEvent(ptr('pointerup', 30, 100));
    expect(store.trip.destinations[0]!.days.map((d) => [d.date, d.activities.map((a) => a.name)])).toEqual([['2026-03-05', ['Ginkaku-ji']]]);
  });

  it('a Viewer gets no handle and no hint', async () => {
    const { ctx } = setup([idea(30, 'Nanzen-ji', 35.011, 135.794)]);
    ctx.access = accessOf({ role: 'viewer' });
    await mount(ctx);
    await vi.waitFor(() => expect(names()).toEqual(['Nanzen-ji']));
    expect($('[data-role="bank-grip"]')).toBeNull();
    expect($('#place-bank-drag-hint')!.hidden).toBe(true);
  });
});
