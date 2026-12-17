// The map as a canvas (docs/design/MAP-CANVAS.md, VITE_FEATURE_MAP_CANVAS, off by default). First block: the lazy chunk
// (ui/mapCanvas.ts) on a real Leaflet map with a fake host: the day chips, the add sheet a press opens, the hollow idea
// markers, the search results and the focus kept clear of the chips (WCAG 2.4.11). Second block: the real editor on the
// real trip-edit.html body, with the switch on and off: the chips follow the city view's day and the other way round, and a
// place added from the map goes out through the editor's outbox (Idempotency-Key; If-Match on an idea given a day).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import * as L from 'leaflet';
import { mountMapCanvas, type CanvasCity, type CanvasHost, type MapCanvas } from '@/pages/trip-edit/ui/mapCanvas';
import { mountEditor, type EditorDeps } from '@/pages/trip-edit/app';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { createMemoryOutboxPort } from '@/pages/trip-edit/outbox';
import type { ReverseGeocoder } from '@/modules/reverseGeocode';
import type { ApiTrip } from '@/types';

// ---- the chunk -----------------------------------------------------------------------------------------------------------

function city(over: Partial<CanvasCity> = {}): CanvasCity {
  return {
    days: [
      { date: '2027-03-04', label: 'Wed 4 Mar', color: '#ff3b30' },
      { date: '2027-03-05', label: 'Thu 5 Mar', color: '#007aff' },
    ],
    shown: null,
    addDay: { date: '2027-03-04', label: 'Wed 4 Mar' },
    canEdit: true,
    bank: false,
    ideas: [],
    results: [],
    ...over,
  };
}

interface Rig { canvas: MapCanvas; host: CanvasHost; map: L.Map; wrap: HTMLElement; cards: HTMLElement; reverse: ReverseGeocoder }

function rig(over: Partial<CanvasHost> = {}): Rig {
  const wrap = document.createElement('div');
  wrap.className = 'te-map-wrap';
  const el = document.createElement('div');
  el.style.width = '400px';
  el.style.height = '300px';
  wrap.append(el);
  const cards = document.createElement('div');
  document.body.append(wrap, cards);
  const map = L.map(el, { center: [35, 135], zoom: 12 });
  const reverse = vi.fn<ReverseGeocoder>(async () => ({ name: 'Yasaka Shrine', label: 'Yasaka Shrine, Gion, Kyoto' }));
  const host: CanvasHost = {
    map, wrap, cards,
    selectDate: vi.fn(),
    add: vi.fn(() => true),
    schedule: vi.fn(() => true),
    isPicking: () => false,
    reverse,
    ...over,
  };
  return { canvas: mountMapCanvas(host), host, map, wrap, cards, reverse: host.reverse! };
}

const chipEls = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('#te-map-days .te-map-day')];
const pressed = (): string[] => chipEls().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset['day']!);
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function rightClick(el: Element, x = 200, y = 150): MouseEvent {
  const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y });
  el.dispatchEvent(e);
  return e;
}

afterEach(() => { document.body.innerHTML = ''; vi.unstubAllEnvs(); });

describe('mountMapCanvas: the day chips over the map', () => {
  it('draws "All" and one chip per day as a toolbar, the shown day pressed, and hides the row under the map', () => {
    const { canvas, cards } = rig();
    canvas.update(city());
    const bar = document.getElementById('te-map-days')!;
    expect(bar.getAttribute('role')).toBe('toolbar');
    expect(bar.hidden).toBe(false);
    expect(chipEls().map((b) => b.dataset['day'])).toEqual(['*', '2027-03-04', '2027-03-05']);
    expect(pressed()).toEqual(['*']);
    expect(cards.classList.contains('te-cards--days-on-map')).toBe(true);
    canvas.update(city({ shown: '2027-03-05' }));
    expect(pressed()).toEqual(['2027-03-05']);
    // One tab stop: the pressed chip.
    expect(chipEls().filter((b) => b.tabIndex === 0).map((b) => b.dataset['day'])).toEqual(['2027-03-05']);
  });

  it('a chip calls the same selectDate as the day row (null for All)', () => {
    const { canvas, host } = rig();
    canvas.update(city());
    chipEls()[2]!.click();
    expect(host.selectDate).toHaveBeenLastCalledWith('2027-03-05');
    chipEls()[0]!.click();
    expect(host.selectDate).toHaveBeenLastCalledWith(null);
  });

  it('the arrows, Home and End move the focus between chips (roving tab stop)', () => {
    const { canvas } = rig();
    canvas.update(city());
    chipEls()[0]!.focus();
    chipEls()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement).toBe(chipEls()[1]);
    expect(chipEls()[1]!.tabIndex).toBe(0);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(document.activeElement).toBe(chipEls()[2]);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(document.activeElement).toBe(chipEls()[0]);
  });

  it('a redraw keeps the focus on the chip that had it', () => {
    const { canvas } = rig();
    canvas.update(city());
    chipEls()[1]!.focus();
    canvas.update(city({ shown: '2027-03-04' }));
    expect((document.activeElement as HTMLElement).dataset['day']).toBe('2027-03-04');
  });

  it('a city without dated days shows no chips and leaves the row under the map alone', () => {
    const { canvas, cards } = rig();
    canvas.update(city({ days: [{ date: '', label: 'Day 1', color: '#000' }] }));
    expect(document.getElementById('te-map-days')!.hidden).toBe(true);
    expect(cards.classList.contains('te-cards--days-on-map')).toBe(false);
  });

  it('no city (the Route): the chips hide; destroy removes everything it added', () => {
    const { canvas, cards, map } = rig();
    canvas.update(city());
    canvas.update(null);
    expect(document.getElementById('te-map-days')!.hidden).toBe(true);
    expect(cards.classList.contains('te-cards--days-on-map')).toBe(false);
    canvas.update(city());
    canvas.destroy();
    expect(document.getElementById('te-map-days')).toBeNull();
    expect(document.getElementById('te-map-canvas-help')).toBeNull();
    expect(map.getContainer().classList.contains('te-map-canvas')).toBe(false);
    expect(cards.classList.contains('te-cards--days-on-map')).toBe(false);
    const e = rightClick(map.getContainer());
    expect(e.defaultPrevented).toBe(false);
  });

  it('the map says how to add from it while it can be edited (aria-describedby), and keeps its own description', () => {
    const { canvas, map } = rig();
    map.getContainer().setAttribute('aria-describedby', 'te-map-help');
    canvas.update(city());
    expect(map.getContainer().getAttribute('aria-describedby')).toBe('te-map-help te-map-canvas-help');
    canvas.update(city({ canEdit: false }));
    expect(map.getContainer().getAttribute('aria-describedby')).toBe('te-map-help');
  });
});

describe('mountMapCanvas: add from the map', () => {
  it('a right click opens the sheet with the reverse-geocoded name; "Add to <day>" adds there with that name', async () => {
    const { canvas, map, host, reverse } = rig();
    canvas.update(city());
    const e = rightClick(map.getContainer());
    expect(e.defaultPrevented).toBe(true);
    const sheet = document.querySelector('.te-add-sheet')!;
    expect(sheet).not.toBeNull();
    expect(document.querySelector('.te-press-marker')).not.toBeNull();
    const day = document.getElementById('te-add-day')!;
    expect(day.textContent).toBe('Add to Wed 4 Mar');
    expect(document.getElementById('te-add-idea')).toBeNull(); // the bank is off
    expect(reverse).toHaveBeenCalledTimes(1);
    await flush();
    expect(sheet.querySelector('.jp-sheet__title')!.textContent).toBe('Yasaka Shrine');
    expect(document.getElementById('te-add-status')!.textContent).toBe('Name found: Yasaka Shrine.');
    day.click();
    expect(host.add).toHaveBeenCalledTimes(1);
    const [place, to, from] = (host.add as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(to).toBe('day');
    expect(from).toBe('press');
    expect(place.name).toBe('Yasaka Shrine');
    expect(Number.isFinite(place.lat) && Number.isFinite(place.lng)).toBe(true);
    // Six decimals at most, as the editor stores a dropped pin.
    expect(String(place.lat).split('.')[1]?.length ?? 0).toBeLessThanOrEqual(6);
    expect(document.querySelector('.te-add-sheet')).toBeNull();
    expect(document.querySelector('.te-press-marker')).toBeNull();
  });

  it('no name found: the place goes in with the pinned-place name and the sheet says so', async () => {
    const reverse = vi.fn<ReverseGeocoder>(async () => null);
    const { canvas, map, host } = rig({ reverse });
    canvas.update(city());
    rightClick(map.getContainer());
    await flush();
    expect(document.getElementById('te-add-status')!.textContent).toMatch(/^No name found here/);
    document.getElementById('te-add-day')!.click();
    expect((host.add as ReturnType<typeof vi.fn>).mock.calls[0]![0].name).toBe('Pinned place');
  });

  it('with the bank on the sheet also offers "Save as idea"', () => {
    const { canvas, map, host } = rig();
    canvas.update(city({ bank: true }));
    rightClick(map.getContainer());
    const idea = document.getElementById('te-add-idea')!;
    expect(idea.textContent).toBe('Save as idea');
    idea.click();
    expect((host.add as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toBe('idea');
  });

  it('a city with no days: only the ideas, and a line that says where to set the dates', () => {
    const { canvas, map } = rig();
    canvas.update(city({ addDay: null, bank: true }));
    rightClick(map.getContainer());
    expect(document.getElementById('te-add-day')).toBeNull();
    expect(document.getElementById('te-add-idea')).not.toBeNull();
    expect(document.querySelector('.te-add-nodays')!.textContent).toMatch(/City details/);
  });

  it('nothing to add to (no day, no bank), a viewer, or a pin being dropped: the press does nothing and the browser menu stays', () => {
    let picking = false;
    const { canvas, map } = rig({ isPicking: () => picking });
    canvas.update(city({ addDay: null, bank: false }));
    expect(rightClick(map.getContainer()).defaultPrevented).toBe(false);
    canvas.update(city({ canEdit: false }));
    expect(rightClick(map.getContainer()).defaultPrevented).toBe(false);
    canvas.update(city());
    picking = true;
    expect(rightClick(map.getContainer()).defaultPrevented).toBe(false);
    expect(document.querySelector('.te-add-sheet')).toBeNull();
  });

  it('the context-menu key on the focused map opens the sheet for the centre of the map', () => {
    const { canvas, map } = rig();
    canvas.update(city());
    const el = map.getContainer();
    el.tabIndex = 0;
    el.focus();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }));
    expect(document.querySelector('.te-add-sheet')).not.toBeNull();
  });

  it('closing the sheet stops the lookup and removes the ghost marker', async () => {
    let seen: AbortSignal | undefined;
    const reverse = vi.fn<ReverseGeocoder>((_lat, _lng, signal) => { seen = signal; return new Promise<null>(() => {}); });
    const { canvas, map } = rig({ reverse });
    canvas.update(city());
    rightClick(map.getContainer());
    expect(document.getElementById('te-add-status')!.textContent).toBe('Looking up the name of this place...');
    canvas.update(null);
    expect(seen?.aborted).toBe(true);
    expect(document.querySelector('.te-press-marker')).toBeNull();
  });
});

describe('mountMapCanvas: ideas and search results on the map', () => {
  const ideas = [{ key: 'b1', name: 'Nishiki Market', lat: 35.005, lng: 135.765 }];

  it('with the bank on, the ideas are hollow markers, never numbered, distinct from the day markers', () => {
    const { canvas } = rig();
    canvas.update(city({ bank: true, ideas }));
    const icon = document.querySelector<HTMLElement>('.leaflet-marker-icon.te-idea-icon')!;
    expect(icon).not.toBeNull();
    expect(icon.getAttribute('aria-label')).toBe('Idea: Nishiki Market');
    const face = icon.querySelector('.te-idea-marker')!;
    expect(face.textContent).toBe('');
    expect(face.classList.contains('numbered-marker')).toBe(true);
  });

  it('with the bank off, no idea is drawn even when some are given', () => {
    const { canvas } = rig();
    canvas.update(city({ bank: false, ideas }));
    expect(document.querySelector('.te-idea-icon')).toBeNull();
  });

  it('an idea\'s popup gives it the city view\'s day through host.schedule', () => {
    const { canvas, host } = rig();
    canvas.update(city({ bank: true, ideas }));
    (document.querySelector('.te-idea-icon') as HTMLElement).click();
    const add = document.querySelector<HTMLButtonElement>('.te-idea-add')!;
    expect(add.textContent).toBe('Add to Wed 4 Mar');
    add.click();
    expect(host.schedule).toHaveBeenCalledWith('b1');
  });

  it('a search result drawn on the map opens the same sheet with its name, no lookup, and adds "from result"', () => {
    const { canvas, host, reverse } = rig();
    canvas.update(city({ results: [{ name: 'Kiyomizu-dera', label: 'Kiyomizu-dera, Kyoto', lat: 34.995, lng: 135.785 }] }));
    const icon = document.querySelector<HTMLElement>('.te-result-icon')!;
    expect(icon.getAttribute('aria-label')).toBe('Search result: Kiyomizu-dera');
    icon.click();
    expect(document.querySelector('.te-add-sheet .jp-sheet__title')!.textContent).toBe('Kiyomizu-dera');
    expect(reverse).not.toHaveBeenCalled();
    document.getElementById('te-add-day')!.click();
    expect(host.add).toHaveBeenCalledWith({ name: 'Kiyomizu-dera', lat: 34.995, lng: 135.785 }, 'day', 'result');
  });

  it('a popup that opens under the chips is panned clear of them (WCAG 2.4.11)', () => {
    const { canvas, map } = rig();
    canvas.update(city({ bank: true, ideas }));
    const bar = document.getElementById('te-map-days')!;
    bar.getBoundingClientRect = () => ({ top: 12, bottom: 56, left: 56, right: 388, width: 332, height: 44, x: 56, y: 12, toJSON: () => ({}) });
    const panBy = vi.spyOn(map, 'panBy');
    (document.querySelector('.te-idea-icon') as HTMLElement).click();
    const popup = document.querySelector<HTMLElement>('.leaflet-popup');
    expect(popup).not.toBeNull();
    // jsdom has no layout: put the popup under the chips and fire the event again.
    popup!.getBoundingClientRect = () => ({ top: 20, bottom: 120, left: 100, right: 300, width: 200, height: 100, x: 100, y: 20, toJSON: () => ({}) });
    map.fire('popupopen', { popup: { getElement: () => popup } } as unknown as L.PopupEvent);
    expect(panBy).toHaveBeenCalledWith([0, -(56 - 20 + 8)], expect.anything());
  });
});

// ---- the editor ----------------------------------------------------------------------------------------------------------

const BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'trip-edit.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

const trip = (): ApiTrip => ({
  id: '7', user_id: '1', name: 'Japan', description: null, start_date: '2027-03-04', end_date: '2027-03-05',
  cover_image_url: null, is_public: false, public_slug: null, version: 1, transits: [],
  destinations: [{
    id: '12', trip_id: '7', city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-04', end_date: '2027-03-05', lat: 35, lng: 135,
    zoom_level: 12, order_index: 0, version: 1, hotel: null,
    days: [
      { id: '31', destination_id: '12', date: '2027-03-04', label: null, color_hex: null, order_index: 0, version: 1, activities: [] },
      { id: '32', destination_id: '12', date: '2027-03-05', label: null, color_hex: null, order_index: 1, version: 1, activities: [] },
    ],
  }],
  bank: [{ id: '90', trip_id: '7', name: 'Nishiki Market', lat: 35.005, lng: 135.765, notes: null, maps_url: null, version: 4 }],
} as unknown as ApiTrip);

function deps(api: Record<string, unknown>, port = createMemoryOutboxPort()): EditorDeps {
  const noop = vi.fn(async () => ({}));
  return {
    api: new Proxy(api, { get: (t, k) => (t as Record<string | symbol, unknown>)[k] ?? noop }) as unknown as EditorDeps['api'],
    fetchTrip: vi.fn(async () => trip()),
    makeTrip: vi.fn(async () => trip()),
    createSearch: () => new PlaceSearch({ search: async () => [] }),
    outboxPort: () => port,
    account: () => 'sub-1',
  };
}

const wait = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

function openCity(app: ReturnType<typeof mountEditor>, date: string | null = '2027-03-04'): void {
  app.go({ step: 'city', destKey: app.store.trip.destinations[0]!._key, date });
}

beforeEach(() => {
  document.body.innerHTML = BODY;
  window.history.replaceState(null, '', '/tplan/trip-edit.html?tripId=7#route');
});

describe('the editor with VITE_FEATURE_MAP_CANVAS off (the default)', () => {
  it('changes nothing: no chips on the map, the day row under the map stays, a right click is the browser\'s', async () => {
    vi.stubEnv('VITE_FEATURE_PLACE_BANK', 'true');
    const app = mountEditor({ trip: trip() }, deps({}));
    openCity(app);
    await vi.waitFor(() => expect(document.getElementById('te-preview-days')).not.toBeNull());
    await wait(60);
    expect(document.getElementById('te-map-days')).toBeNull();
    expect(document.getElementById('te-cards')!.classList.contains('te-cards--days-on-map')).toBe(false);
    expect(rightClick(document.getElementById('map')!).defaultPrevented).toBe(false);
    expect(document.querySelector('.te-idea-icon')).toBeNull();
    app.dispose();
  });
});

describe('the editor with VITE_FEATURE_MAP_CANVAS on', () => {
  beforeEach(() => { vi.stubEnv('VITE_FEATURE_MAP_CANVAS', 'true'); });

  it('the chips follow the city view\'s day, and a chip changes the city view\'s day tab', async () => {
    const app = mountEditor({ trip: trip() }, deps({}));
    openCity(app);
    await vi.waitFor(() => expect(chipEls().length).toBe(3));
    expect(pressed()).toEqual(['2027-03-04']);
    expect(document.getElementById('te-cards')!.classList.contains('te-cards--days-on-map')).toBe(true);
    // The list's day tab moves the chips.
    const tab = document.querySelector<HTMLElement>('#day-chips [data-date="2027-03-05"]')
      ?? [...document.querySelectorAll<HTMLElement>('#day-chips [role="tab"]')][1]!;
    tab.click();
    await vi.waitFor(() => expect(pressed()).toEqual(['2027-03-05']));
    // A chip moves the list's day tab.
    chipEls().find((b) => b.dataset['day'] === '2027-03-04')!.click();
    await vi.waitFor(() => expect(pressed()).toEqual(['2027-03-04']));
    const selected = [...document.querySelectorAll<HTMLElement>('#day-chips [role="tab"]')].filter((t) => t.getAttribute('aria-selected') === 'true');
    expect(selected).toHaveLength(1);
    expect(selected[0]!.textContent).toMatch(/4/);
    expect(location.hash).toContain('2027-03-04');
    app.dispose();
    expect(document.getElementById('te-map-days')).toBeNull();
  });

  it('"Add to <day>" from a right click goes out through the outbox with its Idempotency-Key', async () => {
    const port = createMemoryOutboxPort();
    const createActivity = vi.fn(async () => ({ id: 501, order_index: 0, version: 1 }));
    const app = mountEditor({ trip: trip() }, deps({ createActivity }, port));
    openCity(app);
    await vi.waitFor(() => expect(chipEls().length).toBe(3));
    window.dispatchEvent(new Event('offline'));
    rightClick(document.getElementById('map')!);
    const add = document.getElementById('te-add-day')!;
    expect(add.textContent).toBe('Add to ' + chipEls().find((b) => b.dataset['day'] === '2027-03-04')!.textContent);
    add.click();
    const day = app.store.trip.destinations[0]!.days.find((d) => d.date === '2027-03-04')!;
    expect(day.activities).toHaveLength(1);
    expect(day.activities[0]!.maps_url).toMatch(/^https:\/\/www\.google\.com\/maps/);
    await vi.waitFor(() => expect([...port.rows.values()].some((r) => (r.intent as { kind: string }).kind === 'act.create')).toBe(true));
    const row = [...port.rows.values()].find((r) => (r.intent as { kind: string }).kind === 'act.create')!;
    const idem = (row.intent as { idem: string }).idem;
    expect(idem).toMatch(/\S{8,}/);
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(createActivity).toHaveBeenCalled());
    const call = createActivity.mock.calls[0] as unknown[];
    expect(call.slice(0, 3)).toEqual(['7', '12', '31']);
    expect(call[4]).toEqual({ idempotencyKey: idem });
    app.dispose();
  });

  it('with the place bank on too: the ideas are hollow markers, and "Add to <day>" sends If-Match and an Idempotency-Key', async () => {
    vi.stubEnv('VITE_FEATURE_PLACE_BANK', 'true');
    const scheduleBankPlace = vi.fn(async () => ({ id: 77, order_index: 0, version: 1 }));
    const app = mountEditor({ trip: trip() }, deps({ scheduleBankPlace }));
    openCity(app);
    await vi.waitFor(() => expect(document.querySelector('.te-idea-icon')).not.toBeNull());
    expect(document.querySelectorAll('.te-idea-icon')).toHaveLength(1);
    (document.querySelector('.te-idea-icon') as HTMLElement).click();
    document.querySelector<HTMLButtonElement>('.te-idea-add')!.click();
    await vi.waitFor(() => expect(scheduleBankPlace).toHaveBeenCalled());
    const [tripId, ideaId, dayId, opts] = scheduleBankPlace.mock.calls[0] as unknown as [string, string, number, { version?: number; idempotencyKey: string }];
    expect([tripId, ideaId, dayId]).toEqual(['7', '90', 31]);
    expect(opts.version).toBe(4);
    expect(opts.idempotencyKey).toMatch(/\S{8,}/);
    expect(app.store.trip.bank).toHaveLength(0);
    await vi.waitFor(() => expect(document.querySelector('.te-idea-icon')).toBeNull());
    app.dispose();
  });

  it('with the place bank on too: "Save as idea" from the map adds to the bank, not to a day', async () => {
    vi.stubEnv('VITE_FEATURE_PLACE_BANK', 'true');
    const createBankPlace = vi.fn(async () => ({ id: 91, version: 1 }));
    const app = mountEditor({ trip: trip() }, deps({ createBankPlace }));
    openCity(app);
    await vi.waitFor(() => expect(chipEls().length).toBe(3));
    rightClick(document.getElementById('map')!);
    document.getElementById('te-add-idea')!.click();
    expect(app.store.trip.bank).toHaveLength(2);
    expect(app.store.trip.destinations[0]!.days.every((d) => d.activities.length === 0)).toBe(true);
    await vi.waitFor(() => expect(createBankPlace).toHaveBeenCalled());
    app.dispose();
  });

  it('a Viewer gets the chips but no add sheet', async () => {
    const t = { ...trip(), role: 'viewer' } as unknown as ApiTrip;
    const app = mountEditor({ trip: t }, { ...deps({}), fetchTrip: vi.fn(async () => t) });
    openCity(app);
    await vi.waitFor(() => expect(chipEls().length).toBe(3));
    expect(rightClick(document.getElementById('map')!).defaultPrevented).toBe(false);
    expect(document.querySelector('.te-add-sheet')).toBeNull();
    app.dispose();
  });

  it('the Route has no chips', async () => {
    const app = mountEditor({ trip: trip() }, deps({}));
    openCity(app);
    await vi.waitFor(() => expect(chipEls().length).toBe(3));
    app.go({ step: 'route' });
    await vi.waitFor(() => expect(document.getElementById('te-map-days')!.hidden).toBe(true));
    app.dispose();
  });
});
