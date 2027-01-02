// A11Y-04: WCAG 2.2 target-size (2.5.8). Markers that overlap on screen were flagged as
// "partially obscured" targets. The map now nudges overlapping markers apart in pixel space.
import { describe, it, expect, beforeEach } from 'vitest';
import * as L from 'leaflet';
import {
  spreadPoints, MARKER_SPACING, MARKER_SPACING_FLOOR, MARKER_REACH, STOP_REACH, BOX_SPACING_MIN, DeclutteredMarker, declutterMarkers, overlayKeepOuts,
  type KeepOut,
} from '@/modules/declutter';
import { markerSpacingForZoom } from '@/modules/markerScale';

const chebyshev = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

function minPairDistance(pts: { x: number; y: number }[]): number {
  let min = Infinity;
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) min = Math.min(min, chebyshev(pts[i], pts[j]));
  return min;
}

describe('spreadPoints', () => {
  it('leaves already separated points untouched', () => {
    const pts = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 100 }];
    expect(spreadPoints(pts)).toEqual(pts);
  });

  it('separates overlapping points so no two squares of MARKER_SPACING overlap', () => {
    const pts = [{ x: 100, y: 100 }, { x: 110, y: 104 }, { x: 95, y: 112 }, { x: 105, y: 99 }, { x: 118, y: 118 }];
    const out = spreadPoints(pts);
    expect(minPairDistance(out)).toBeGreaterThanOrEqual(MARKER_SPACING - 0.01);
  });

  it('separates identical coordinates (several activities at one place)', () => {
    const pts = Array.from({ length: 6 }, () => ({ x: 50, y: 50 }));
    const out = spreadPoints(pts);
    expect(minPairDistance(out)).toBeGreaterThanOrEqual(MARKER_SPACING - 0.01);
  });

  it('separates a dense Tokyo-like cluster (15 points in 80x80 px)', () => {
    const pts = Array.from({ length: 15 }, (_, i) => ({ x: 200 + ((i * 37) % 80), y: 200 + ((i * 53) % 80) }));
    const out = spreadPoints(pts);
    expect(minPairDistance(out)).toBeGreaterThanOrEqual(MARKER_SPACING - 0.01);
  });

  it('keeps displacement modest and does not mutate the input', () => {
    const pts = [{ x: 100, y: 100 }, { x: 108, y: 100 }];
    const copy = JSON.parse(JSON.stringify(pts));
    const out = spreadPoints(pts);
    expect(pts).toEqual(copy);
    // two points 8px apart need ~24px of extra separation, shared by both
    out.forEach((p, i) => expect(Math.hypot(p.x - pts[i].x, p.y - pts[i].y)).toBeLessThanOrEqual(MARKER_SPACING));
  });

  it('is deterministic', () => {
    const pts = [{ x: 1, y: 1 }, { x: 5, y: 2 }, { x: 3, y: 9 }];
    expect(spreadPoints(pts)).toEqual(spreadPoints(pts));
  });

  it('handles empty and single inputs', () => {
    expect(spreadPoints([])).toEqual([]);
    expect(spreadPoints([{ x: 3, y: 4 }])).toEqual([{ x: 3, y: 4 }]);
  });
});

describe('declutterMarkers on a Leaflet map', () => {
  let map: L.Map;
  beforeEach(() => {
    // jsdom lacks SVGRect, so Leaflet finds no vector renderer for the leader lines (same as overview-map.test)
    (L.Browser as { svg: boolean }).svg = true;
    document.body.innerHTML = '<div id="m" style="width:400px;height:400px"></div>';
    map = L.map('m', { center: [35.68, 139.76], zoom: 12 });
  });

  it('offsets only the markers that overlap and draws a leader line for each', () => {
    const near1 = new DeclutteredMarker([35.68, 139.76]).addTo(map);
    const near2 = new DeclutteredMarker([35.6801, 139.7601]).addTo(map);
    const far = new DeclutteredMarker([35.9, 139.2]).addTo(map);
    const lines = declutterMarkers(map, [near1, near2, far]);
    expect(near1.declutterOffset.distanceTo([0, 0])).toBeGreaterThan(0);
    expect(near2.declutterOffset.distanceTo([0, 0])).toBeGreaterThan(0);
    expect(far.declutterOffset.x).toBe(0);
    expect(far.declutterOffset.y).toBe(0);
    expect(lines.getLayers()).toHaveLength(2);
    // the true coordinates (popups, directions, route) are unchanged
    expect(near1.getLatLng().lat).toBeCloseTo(35.68, 6);
  });

  it('ignores markers that are not on the map (day filter) and clears stale offsets', () => {
    const a = new DeclutteredMarker([35.68, 139.76]).addTo(map);
    const b = new DeclutteredMarker([35.6801, 139.7601]).addTo(map);
    declutterMarkers(map, [a, b]);
    expect(a.declutterOffset.x !== 0 || a.declutterOffset.y !== 0).toBe(true);
    map.removeLayer(b);
    const lines = declutterMarkers(map, [a, b]);
    expect(a.declutterOffset.x).toBe(0);
    expect(a.declutterOffset.y).toBe(0);
    expect(lines.getLayers()).toHaveLength(0);
  });

  it('applies the offset to the rendered icon position', () => {
    const a = new DeclutteredMarker([35.68, 139.76]).addTo(map);
    const b = new DeclutteredMarker([35.68, 139.76]).addTo(map);
    declutterMarkers(map, [a, b]);
    const pos = (m: L.Marker) => { const st = (m.getElement() as HTMLElement).style; return `${st.transform}|${st.left}|${st.top}`; };
    const ta = pos(a);
    const tb = pos(b);
    expect(ta).not.toBe(tb);
  });
});

// axe `target-size` (WCAG 2.5.8) geometry, see the comment on MARKER_SPACING. A marker passes when a 24 px circle
// centred on its 28 px box (hotel 32) touches no other target: neighbouring markers and the map controls drawn over
// the map (zoom bar, expand button, attribution link, hotel button). The laptop failure that started this was a
// marker under the attribution link, not two markers too close.
describe('target-size guarantee', () => {
  const CIRCLE_R = 12;
  const boxesTouch = (p: { x: number; y: number }, half: number, k: KeepOut) =>
    p.x + half > k.left && p.x - half < k.right && p.y + half > k.top && p.y - half < k.bottom;

  it('spacing at every zoom keeps the icon boxes apart, even a 28 px stop next to the 32 px hotel', () => {
    expect(BOX_SPACING_MIN).toBe(STOP_REACH + MARKER_REACH);
    for (const zoom of [5, 10, 12, 12.9, 13, 13.5, 14, 18]) {
      expect(markerSpacingForZoom(zoom), `zoom ${zoom}`).toBeGreaterThanOrEqual(STOP_REACH + MARKER_REACH);
    }
    // A stop and the hotel on the same spot: after the pass their boxes do not overlap.
    const [hotel, stop] = spreadPoints([{ x: 100, y: 100 }, { x: 101, y: 100 }], markerSpacingForZoom(12));
    const gapX = Math.abs(stop!.x - hotel!.x) - (STOP_REACH + MARKER_REACH);
    const gapY = Math.abs(stop!.y - hotel!.y) - (STOP_REACH + MARKER_REACH);
    expect(Math.max(gapX, gapY)).toBeGreaterThanOrEqual(0);
  });

  it('spacing at every zoom keeps a neighbour (even the 32 px hotel box) outside the 24 px circle', () => {
    for (let zoom = 0; zoom <= 20; zoom++) {
      const spacing = markerSpacingForZoom(zoom);
      expect(spacing, `zoom ${zoom}`).toBeGreaterThanOrEqual(MARKER_SPACING_FLOOR);
      expect(spacing - MARKER_REACH, `zoom ${zoom}`).toBeGreaterThanOrEqual(CIRCLE_R);
    }
    expect(MARKER_SPACING_FLOOR).toBe(CIRCLE_R + MARKER_REACH);
  });

  it('a marker under a control leaves it, and its box ends up clear of the control', () => {
    const attribution: KeepOut = { left: 200, top: 400, right: 330, bottom: 424 };
    const out = spreadPoints([{ x: 250, y: 415 }], MARKER_SPACING, 300, [attribution]);
    expect(boxesTouch(out[0], 14, attribution)).toBe(false);
    expect(boxesTouch(out[0], MARKER_REACH, attribution)).toBe(false);
    // it leaves by the nearest side (the top here), not across the whole control
    expect(Math.hypot(out[0].x - 250, out[0].y - 415)).toBeLessThan(40);
  });

  it('markers away from every control do not move', () => {
    const pts = [{ x: 50, y: 50 }, { x: 150, y: 90 }];
    expect(spreadPoints(pts, MARKER_SPACING, 300, [{ left: 200, top: 400, right: 330, bottom: 424 }])).toEqual(pts);
  });

  it('a dense cluster squeezed against two controls ends with every pair and every control clear', () => {
    const controls: KeepOut[] = [{ left: 0, top: 380, right: 400, bottom: 404 }, { left: 340, top: 0, right: 400, bottom: 380 }];
    const pts = Array.from({ length: 24 }, (_, i) => ({ x: 280 + ((i * 29) % 90), y: 330 + ((i * 41) % 90) }));
    for (const spacing of [29, 32, 34]) {
      const out = spreadPoints(pts, spacing, 300, controls);
      expect(minPairDistance(out)).toBeGreaterThanOrEqual(spacing - 0.01);
      for (const p of out) for (const k of controls) expect(boxesTouch(p, MARKER_REACH, k)).toBe(false);
    }
  });

  it('is deterministic with controls', () => {
    const pts = [{ x: 10, y: 10 }, { x: 14, y: 12 }, { x: 60, y: 30 }];
    const k: KeepOut[] = [{ left: 0, top: 0, right: 48, bottom: 32 }];
    expect(spreadPoints(pts, 29, 300, k)).toEqual(spreadPoints(pts, 29, 300, k));
  });

  it('measures the controls that have a size and ignores the rest (jsdom has none)', () => {
    document.body.innerHTML = '<div class="map-container"><div id="m2" style="width:400px;height:400px"></div></div>';
    const m = L.map('m2', { center: [35.68, 139.76], zoom: 12 });
    expect(overlayKeepOuts(m)).toEqual([]);
    const btn = document.createElement('button');
    btn.className = 'map-expand-btn';
    btn.getBoundingClientRect = () => ({ left: 300, top: 10, width: 80, height: 40, right: 380, bottom: 50, x: 300, y: 10, toJSON() { return {}; } }) as DOMRect;
    document.querySelector('.map-container')!.appendChild(btn);
    const zones = overlayKeepOuts(m);
    expect(zones).toHaveLength(1);
    expect(zones[0].right - zones[0].left).toBe(80);
  });
});
