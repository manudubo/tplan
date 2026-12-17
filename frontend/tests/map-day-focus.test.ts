import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as L from 'leaflet';
import { ALL_DAYS_CLASS, createDayFocus } from '../src/modules/dayFocus';

// Its own file, imported by dayFocus.ts, so the editor's preview map (which loads map.css) does not pay for it.
const css = readFileSync(resolve(__dirname, '../src/styles/map-focus.css'), 'utf8');
const mapCss = readFileSync(resolve(__dirname, '../src/styles/map.css'), 'utf8');

const DAYS: Record<string, Array<[number, number]>> = {
  d1: [[35.68, 139.76], [35.69, 139.77]],
  d2: [[35.7, 139.7], [35.71, 139.71], [35.72, 139.72]],
  d3: [[35.65, 139.8]],
};

let el: HTMLElement;
let map: L.Map;
let markersByDay: Record<string, L.Marker[]>;

function mount(onReset = (): void => undefined, onChange?: () => void) {
  return createDayFocus(L, map, markersByDay, { center: [35.68, 139.76], zoom: 12, onReset, ...(onChange ? { onChange } : {}) });
}

const icon = (m: L.Marker): HTMLElement => m.getElement()!;
const resetButton = (): HTMLButtonElement => el.querySelector<HTMLButtonElement>('.map-focus-reset')!;

beforeEach(() => {
  // jsdom has no SVGRect, so Leaflet finds no vector renderer for the route (same as declutter.test); it can build SVG.
  (L.Browser as { svg: boolean }).svg = true;
  el = document.createElement('div');
  el.style.width = '400px';
  el.style.height = '300px';
  document.body.appendChild(el);
  map = L.map(el).setView([35.68, 139.76], 12);
  markersByDay = {};
  Object.entries(DAYS).forEach(([key, pts]) => {
    markersByDay[key] = pts.map((p, i) => L.marker(p, { alt: `${key} stop ${i + 1}` }).addTo(map));
  });
});

afterEach(() => {
  map.remove();
  el.remove();
  vi.restoreAllMocks();
});

describe('day focus on the map', () => {
  it('dims the other days and brings the picked day forward', () => {
    const focus = mount();
    focus.focus('d2');
    markersByDay['d1']!.concat(markersByDay['d3']!).forEach((m) => {
      expect(icon(m).classList.contains('is-dimmed')).toBe(true);
      expect(icon(m).classList.contains('is-day-focus')).toBe(false);
    });
    markersByDay['d2']!.forEach((m) => {
      expect(icon(m).classList.contains('is-dimmed')).toBe(false);
      expect(icon(m).classList.contains('is-day-focus')).toBe(true);
    });
  });

  it('keeps every marker on the map, in the tab order and named', () => {
    mount().focus('d1');
    Object.values(markersByDay).flat().forEach((m) => {
      expect(map.hasLayer(m)).toBe(true);
      expect(icon(m).getAttribute('tabindex')).not.toBe('-1');
      expect(icon(m).getAttribute('alt')).toMatch(/stop \d/);
      expect(icon(m).getAttribute('aria-hidden')).toBeNull();
    });
  });

  it('draws the route of the picked day only, and removes it on reset', () => {
    const focus = mount();
    focus.focus('d2');
    expect(el.querySelectorAll('path.day-focus-route')).toHaveLength(1);
    focus.focus('d3');
    expect(el.querySelectorAll('path.day-focus-route')).toHaveLength(0); // a single stop has no route
    focus.focus('d1');
    expect(el.querySelectorAll('path.day-focus-route')).toHaveLength(1);
    focus.focus(null);
    expect(el.querySelectorAll('path.day-focus-route')).toHaveLength(0);
  });

  it('fits the picked day, animated unless the person asked for reduced motion', () => {
    const fit = vi.spyOn(map, 'fitBounds');
    const focus = mount();
    focus.focus('d2');
    expect(fit).toHaveBeenCalledTimes(1);
    const bounds = fit.mock.calls[0]![0] as L.LatLngBounds;
    expect(bounds.contains([35.71, 139.71])).toBe(true);
    expect(bounds.contains([35.65, 139.8])).toBe(false);
    expect(fit.mock.calls[0]![1]).toMatchObject({ animate: true });

    window.matchMedia = ((q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    focus.focus('d1');
    expect(fit.mock.calls[1]![1]).toMatchObject({ animate: false });
  });

  it('resets: classes cleared, button hidden, view back to the city', () => {
    const setView = vi.spyOn(map, 'setView');
    const focus = mount();
    focus.focus('d2');
    expect(resetButton().hidden).toBe(false);
    focus.focus(null);
    expect(resetButton().hidden).toBe(true);
    Object.values(markersByDay).flat().forEach((m) => {
      expect(icon(m).classList.contains('is-dimmed')).toBe(false);
      expect(icon(m).classList.contains('is-day-focus')).toBe(false);
    });
    expect(setView).toHaveBeenLastCalledWith([35.68, 139.76], 12, expect.anything());
  });

  it('shows a text button that calls onReset, and tells the declutter pass about each change', () => {
    const onReset = vi.fn();
    const onChange = vi.fn();
    const focus = mount(onReset, onChange);
    focus.focus('d1');
    const btn = resetButton();
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.type).toBe('button');
    expect(btn.textContent?.trim()).toBe('All days');
    btn.click();
    expect(onReset).toHaveBeenCalledTimes(1);
    focus.focus(null);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('destroy removes the button and the route', () => {
    const focus = mount();
    focus.focus('d2');
    focus.destroy();
    expect(el.querySelector('.map-focus-reset')).toBeNull();
    expect(el.querySelectorAll('path.day-focus-route')).toHaveLength(0);
  });
});

// P-04: with every day showing, the repeated "1", "2", "3" of each day overlapped; numbers now show only inside a day.
describe('all days at once (P-04)', () => {
  it('several days and none picked: the map shows the unnumbered overview; picking a day leaves it; reset returns', () => {
    const focus = mount();
    expect(el.classList.contains(ALL_DAYS_CLASS)).toBe(true);
    focus.focus('d2');
    expect(el.classList.contains(ALL_DAYS_CLASS)).toBe(false);
    focus.focus(null);
    expect(el.classList.contains(ALL_DAYS_CLASS)).toBe(true);
    focus.destroy();
    expect(el.classList.contains(ALL_DAYS_CLASS)).toBe(false);
  });

  it('a map with one day keeps its numbers (nothing repeats there)', () => {
    markersByDay = { d1: markersByDay['d1']!, d2: [] };
    mount();
    expect(el.classList.contains(ALL_DAYS_CLASS)).toBe(false);
  });

  it('CSS: overview and dimmed markers are 16px squares centred in the unchanged 28px box, number hidden, not on focus', () => {
    const rule = /\.leaflet-container\.map-all-days \.leaflet-marker-icon:not\(\.is-highlighted\):not\(:focus-visible\) \.numbered-marker,\s*\.leaflet-marker-icon\.is-dimmed:not\(\.is-highlighted\):not\(:focus-visible\) \.numbered-marker\s*\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    const body = rule![1]!;
    expect(body).toMatch(/width: 16px;/);
    expect(body).toMatch(/height: 16px;/);
    expect(body).toMatch(/margin: 6px;/); // (28 - 16) / 2: same centre, so the anchor and the leader lines stay right
    expect(body).toMatch(/color: transparent !important;/); // the fg colour is inline (markerColors.ts)
    expect(body).toMatch(/transform: none;/);
    expect(body).not.toMatch(/transition|animation/); // nothing moves: reduced motion needs no extra rule
  });
});

describe('map.css day focus rules', () => {
  it('dims without a pointer, restores strength on keyboard focus', () => {
    expect(css).toMatch(/\.is-dimmed\s*\{\s*opacity: 0\.3;\s*pointer-events: none;/);
    expect(css).toMatch(/\.is-dimmed:focus-visible\s*\{\s*opacity: 1;/);
  });
  it('puts the picked day in front with the existing front token, no new z-index literal', () => {
    expect(css).toMatch(/\.is-day-focus\s*\{\s*z-index: var\(--map-marker-front\) !important/);
  });
  it('reuses the front token that map.css defines', () => {
    expect(mapCss).toMatch(/--map-marker-front: \d+/);
  });
  it('animates the fade only without reduced motion', () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{[^@]*\.is-dimmed[^{]*\{\s*transition: opacity/);
  });
  it('gives the reset button a 44px target and a token border, square', () => {
    expect(css).toMatch(/\.map-focus-reset\s*\{[^}]*min-height: var\(--jp-target\)/);
    expect(css).toMatch(/\.map-focus-reset\s*\{[^}]*border: 1px solid var\(--jp-border-strong\)/);
  });
});
