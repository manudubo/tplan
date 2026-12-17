// The map as a canvas (docs/design/MAP-CANVAS.md, VITE_FEATURE_MAP_CANVAS): the gestures that open "add here" on an empty point
// of the editor's map (long press on touch, right click, the context-menu key), the reverse geocoder that names the point, and
// the switch, declared like the others and off by default.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { installMapPress, LONG_PRESS_MS, type PressPoint } from '@/pages/trip-edit/ui/mapPress';
import { createReverseGeocoder, roundPoint } from '@/modules/reverseGeocode';
import { isMapCanvasEnabled } from '@/modules/mapCanvasFlag';

function pointer(type: string, init: { id?: number; x?: number; y?: number; kind?: string; primary?: boolean; target?: Element }): void {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: init.x ?? 100, clientY: init.y ?? 80 });
  Object.assign(e, { pointerId: init.id ?? 1, pointerType: init.kind ?? 'touch', isPrimary: init.primary ?? true });
  (init.target ?? map).dispatchEvent(e);
}
function context(button: number, at: { x: number; y: number } = { x: 0, y: 0 }, target: Element = map): MouseEvent {
  const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button, clientX: at.x, clientY: at.y });
  target.dispatchEvent(e);
  return e;
}

let map: HTMLElement;
let marker: HTMLElement;
let presses: PressPoint[];
let enabled: boolean;
let remove: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="map" class="leaflet-container" tabindex="0"><div class="leaflet-pane"><div id="tile"></div></div><div class="leaflet-marker-icon" tabindex="0" id="mk"></div></div>';
  map = document.getElementById('map')!;
  marker = document.getElementById('mk')!;
  map.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({}) });
  presses = [];
  enabled = true;
  remove = installMapPress(map, { enabled: () => enabled, onPress: (p) => presses.push(p) });
});
afterEach(() => { remove(); vi.useRealTimers(); document.body.innerHTML = ''; });

describe('long press on touch', () => {
  it('a finger held still opens "add here" at the finger, once', () => {
    pointer('pointerdown', { x: 120, y: 90, target: document.getElementById('tile')! });
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(presses).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(presses).toEqual([{ x: 120, y: 90, via: 'touch' }]);
    pointer('pointerup', {});
    // The click the browser sends after the press is swallowed (Leaflet and the pin mode never see it).
    const leaflet = vi.fn();
    map.addEventListener('click', leaflet);
    map.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(leaflet).not.toHaveBeenCalled();
    // Android also sends its own contextmenu: the same press, not a second one.
    expect(context(0).defaultPrevented).toBe(true);
    expect(presses).toHaveLength(1);
  });

  it('lifting the finger early, moving it (a pan or a scroll) or a second finger (a pinch) cancels it', () => {
    pointer('pointerdown', {});
    vi.advanceTimersByTime(300);
    pointer('pointerup', {});
    vi.advanceTimersByTime(LONG_PRESS_MS);
    pointer('pointerdown', { x: 100, y: 80 });
    pointer('pointermove', { x: 100, y: 95 });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    pointer('pointerup', {});
    pointer('pointerdown', { id: 3 });
    pointer('pointerdown', { id: 4, primary: false });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    pointer('pointercancel', { id: 3 });
    pointer('pointercancel', { id: 4 });
    expect(presses).toEqual([]);
  });

  it('a small wobble under the tolerance still counts', () => {
    pointer('pointerdown', { x: 100, y: 80 });
    pointer('pointermove', { x: 104, y: 86 });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(presses).toEqual([{ x: 100, y: 80, via: 'touch' }]);
  });

  it('a press on a marker, a popup or a control keeps its own meaning', () => {
    pointer('pointerdown', { target: marker });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(presses).toEqual([]);
    expect(context(2, { x: 5, y: 5 }, marker).defaultPrevented).toBe(false);
  });

  it('nothing in pin mode, for a Viewer or on the route (enabled() false): the browser keeps its own menu', () => {
    enabled = false;
    pointer('pointerdown', {});
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(context(2, { x: 50, y: 60 }).defaultPrevented).toBe(false);
    expect(presses).toEqual([]);
  });

  it('a mouse never starts the touch timer', () => {
    pointer('pointerdown', { kind: 'mouse' });
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    expect(presses).toEqual([]);
  });
});

describe('right click and the keyboard', () => {
  it('a right click opens "add here" where the pointer is, without the browser menu', () => {
    const e = context(2, { x: 210, y: 140 });
    expect(e.defaultPrevented).toBe(true);
    expect(presses).toEqual([{ x: 210, y: 140, via: 'mouse' }]);
  });

  it('the context-menu key or Shift+F10 on the focused map opens it at the centre of the map', () => {
    map.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }));
    expect(presses).toEqual([{ x: 200, y: 150, via: 'keyboard' }]);
    // The browser's contextmenu that follows the key is the same press.
    expect(context(0).defaultPrevented).toBe(true);
    expect(presses).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    map.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    expect(presses).toHaveLength(2);
  });

  it('the key on a focused marker is left to the marker', () => {
    marker.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }));
    expect(presses).toEqual([]);
  });

  it('removing it leaves no listener and no timer', () => {
    pointer('pointerdown', {});
    remove();
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(context(2, { x: 1, y: 1 }).defaultPrevented).toBe(false);
    expect(presses).toEqual([]);
  });
});

describe('the reverse geocoder', () => {
  it('rounds the point to 4 decimals, answers a nearby press from memory and shares one request between two asks', async () => {
    const get = vi.fn(async (_path: string) => ({ success: true, data: { name: 'Yasaka Shrine', display_name: 'Yasaka Shrine, Gion, Kyoto' } }));
    const reverse = createReverseGeocoder({ get, language: () => 'es' });
    const [a, b] = await Promise.all([reverse(35.003712, 135.778512), reverse(35.003689, 135.778491)]);
    expect(a).toEqual({ name: 'Yasaka Shrine', label: 'Yasaka Shrine, Gion, Kyoto' });
    expect(b).toEqual(a);
    expect(await reverse(35.00371, 135.77849)).toEqual(a);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]![0]).toBe('/geocode/reverse?lat=35.0037&lon=135.7785');
    expect(roundPoint(-33.123456, -70.000049)).toEqual({ lat: -33.1235, lng: -70 });
  });

  it('a point with no address answers null (kept); a failure is not kept, so the next press asks again', async () => {
    let fail = true;
    const get = vi.fn(async (path: string) => {
      if (path.includes('lat=1&')) return { success: true, data: null };
      if (fail) throw new Error('502');
      return { success: true, data: { name: 'Gion', display_name: 'Gion, Kyoto' } };
    });
    const reverse = createReverseGeocoder({ get, language: () => 'en' });
    expect(await reverse(1, 1)).toBeNull();
    expect(await reverse(1, 1)).toBeNull();
    await expect(reverse(2, 2)).rejects.toThrow();
    fail = false;
    expect(await reverse(2, 2)).toEqual({ name: 'Gion', label: 'Gion, Kyoto' });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('the language is part of the key: a switch of language asks again', async () => {
    let lang = 'en';
    const get = vi.fn(async () => ({ success: true, data: { name: 'X', display_name: 'X' } }));
    const reverse = createReverseGeocoder({ get, language: () => lang });
    await reverse(3, 3);
    lang = 'es';
    await reverse(3, 3);
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('the switch VITE_FEATURE_MAP_CANVAS', () => {
  it.each([[undefined, false], ['', false], ['false', false], ['0', false], ['anything', false], ['true', true], ['1', true], [' ON ', true], ['yes', true]])('%j -> %s', (flag, on) => {
    expect(isMapCanvasEnabled(flag)).toBe(on);
  });

  it('is declared like the others, appended at the end of each list, default off', () => {
    const read = (p: string): string => readFileSync(resolve(__dirname, '../..', p), 'utf8');
    expect(read('frontend/build/optionalEnv.ts')).toMatch(/'VITE_FEATURE_MAP_CANVAS',\n\] as const;/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_FEATURE_MAP_CANVAS=/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_MAP_CANVAS=${VITE_FEATURE_MAP_CANVAS}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_MAP_CANVAS: ${FEATURE_MAP_CANVAS:-false}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_MAP_CANVAS=false$/m);
    expect(read('docs/SELF-HOSTING.md')).toContain('FEATURE_MAP_CANVAS');
  });
});
