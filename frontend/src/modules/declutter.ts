import * as L from 'leaflet';

/**
 * Marker declutter (A11Y-04, WCAG 2.2 target-size 2.5.8).
 *
 * Numbered markers are 28x28 (hotel 32x32), but real itineraries put several stops a few
 * pixels apart, so the icons overlap and each is a "partially obscured" target. Instead of
 * clustering (which hides stops and breaks the numbered-order reading), overlapping markers
 * are nudged apart in screen space until their squares no longer overlap. Each displaced
 * marker keeps its true coordinates (popup, directions) and gets a thin leader line back to
 * the real spot. DOM order, tab order and keyboard focus are unchanged.
 */

/**
 * Minimum centre-to-centre distance (Chebyshev, px) at full marker size: hotel marker is 32px, so squares never overlap.
 *
 * WHY THESE NUMBERS (axe `target-size`, WCAG 2.5.8; docs/design/ux-redesign-v2/04-map.md): the hit box of a marker is
 * its 28 px Leaflet icon box (hotel 32), whatever the painted scale (`--jp-marker-scale`). axe passes a target when
 * a 24 px circle centred on its box touches no other target's box, so a neighbour's box must start at least 12 px
 * from the centre: spacing - half the neighbour's box >= 12, i.e. spacing >= 12 + 16 = 28 even against a hotel.
 * `markerSpacingForZoom` shrinks MARKER_SPACING with the scale (34 x 0.86 = 29 at the smallest) and must never go
 * below MARKER_SPACING_FLOOR (tests/declutter.test.ts). Neighbouring markers were never the failure seen on a
 * laptop, though: the nodes axe flagged were markers sitting under the attribution link, the expand button or the
 * zoom bar. Those are targets too and are drawn over the markers, so the same pass also keeps every marker box out
 * of them (`overlayKeepOuts`). Which control a marker meets depends on fonts and viewport, which is why a
 * self-hosted runner and a laptop disagreed.
 */
export const MARKER_SPACING = 34;

/** Lowest centre-to-centre distance that still leaves axe's 24 px circle clear of a neighbour (see above). */
export const MARKER_SPACING_FLOOR = 28;

/** Half of the largest icon box (the 32 px hotel marker): how far a marker box reaches from its centre. */
export const MARKER_REACH = 16;

/** Half of a numbered marker's icon box (28 px). */
export const STOP_REACH = 14;

/**
 * Lowest centre-to-centre distance at which no two icon boxes touch, even a stop next to the hotel: 14 + 16 = 30.
 * The boxes are what a tap or a click lands on; with 29 (34 x 0.86) the hotel's box and its nearest stop's box
 * overlapped by 1 px at the city zoom (audit 2026-12-31).
 */
export const BOX_SPACING_MIN = STOP_REACH + MARKER_REACH;

/** A screen rectangle (layer-point px) that marker boxes must stay out of, e.g. a map control. */
export interface KeepOut {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Pt {
  x: number;
  y: number;
}

/**
 * Pure relaxation: returns new positions where no two points are closer than `spacing`
 * (Chebyshev), moving each pair apart along the axis of least penetration. Deterministic,
 * does not mutate the input; points that are already apart do not move.
 */
export function spreadPoints(points: Pt[], spacing = MARKER_SPACING, maxIterations = 300, keepOut: KeepOut[] = []): Pt[] {
  const out = points.map((p) => ({ x: p.x, y: p.y }));
  // A marker box (centre +- MARKER_REACH) must not touch a keep-out rectangle: grow the rectangle by the reach
  // and keep the centre outside it.
  const zones = keepOut.map((k) => ({
    left: k.left - MARKER_REACH, top: k.top - MARKER_REACH, right: k.right + MARKER_REACH, bottom: k.bottom + MARKER_REACH,
  }));
  for (let iter = 0; iter < maxIterations; iter++) {
    let moved = false;
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        let dx = out[j].x - out[i].x;
        let dy = out[j].y - out[i].y;
        if (Math.abs(dx) >= spacing || Math.abs(dy) >= spacing) continue;
        if (dx === 0 && dy === 0) {
          // identical spot: fan out on a deterministic angle per pair
          const a = ((i * 7 + j * 13) % 360) * (Math.PI / 180);
          dx = Math.cos(a) * 0.01;
          dy = Math.sin(a) * 0.01;
        }
        const ox = spacing - Math.abs(dx);
        const oy = spacing - Math.abs(dy);
        // 0.01 slack so float rounding never leaves a pair at spacing - epsilon
        if (ox <= oy) {
          const push = (ox + 0.01) / 2;
          const s = dx >= 0 ? 1 : -1;
          out[i].x -= s * push;
          out[j].x += s * push;
        } else {
          const push = (oy + 0.01) / 2;
          const s = dy >= 0 ? 1 : -1;
          out[i].y -= s * push;
          out[j].y += s * push;
        }
        moved = true;
      }
    }
    // Controls win over neighbours (they sit on top and cannot move): leave by the nearest side, 0.01 px of slack.
    for (const p of out) {
      for (const z of zones) {
        if (p.x <= z.left || p.x >= z.right || p.y <= z.top || p.y >= z.bottom) continue;
        const exits = [
          { d: p.x - z.left, apply: () => { p.x = z.left - 0.01; } },
          { d: z.right - p.x, apply: () => { p.x = z.right + 0.01; } },
          { d: p.y - z.top, apply: () => { p.y = z.top - 0.01; } },
          { d: z.bottom - p.y, apply: () => { p.y = z.bottom + 0.01; } },
        ];
        exits.reduce((a, b) => (b.d < a.d ? b : a)).apply();
        moved = true;
      }
    }
    if (!moved) break;
  }
  return out;
}

/** A marker whose icon can be shifted a few pixels on screen without changing its latlng. */
export class DeclutteredMarker extends L.Marker {
  declutterOffset: L.Point = L.point(0, 0);

  // Leaflet positions the icon (and shadow) here on add, move and zoom; adding the offset
  // keeps it correct through every re-layout.
  _setPos(pos: L.Point): void {
    (L.Marker.prototype as unknown as { _setPos(p: L.Point): void })._setPos.call(this, pos.add(this.declutterOffset));
  }
}

/** What is drawn over the map and is a target itself: Leaflet's controls and our three buttons. */
const OVERLAY_TARGETS = '.leaflet-control, .map-expand-btn, .map-focus-reset, .hotel-btn';

/** The visible map overlays as rectangles in layer-point space. Nothing where nothing has a size (jsdom). */
export function overlayKeepOuts(map: L.Map): KeepOut[] {
  const container = map.getContainer();
  const base = container.getBoundingClientRect();
  const out: KeepOut[] = [];
  (container.parentElement ?? container).querySelectorAll<HTMLElement>(OVERLAY_TARGETS).forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    const tl = map.containerPointToLayerPoint(L.point(r.left - base.left, r.top - base.top));
    out.push({ left: tl.x, top: tl.y, right: tl.x + r.width, bottom: tl.y + r.height });
  });
  return out;
}

const leaderGroups =new WeakMap<L.Map, L.LayerGroup>();

/**
 * Spread the markers that are currently on the map; reset the ones that are not.
 * Returns the layer group holding the leader lines (re-created on every call).
 * Call after the markers are added, after the day filter changes and on `zoomend`.
 */
export function declutterMarkers(map: L.Map, markers: DeclutteredMarker[], spacing: number = MARKER_SPACING): L.LayerGroup {
  let group = leaderGroups.get(map);
  if (!group) {
    group = L.layerGroup().addTo(map);
    leaderGroups.set(map, group);
  }
  group.clearLayers();

  const visible = markers.filter((m) => map.hasLayer(m));
  markers.forEach((m) => {
    if (!visible.includes(m)) m.declutterOffset = L.point(0, 0);
  });

  const real = visible.map((m) => map.latLngToLayerPoint(m.getLatLng()));
  const spread = spreadPoints(real, spacing, 300, overlayKeepOuts(map));
  visible.forEach((m, i) => {
    m.declutterOffset = L.point(spread[i].x - real[i].x, spread[i].y - real[i].y);
    m.setLatLng(m.getLatLng()); // re-run layout so _setPos picks up the offset
    if (Math.abs(m.declutterOffset.x) > 0.5 || Math.abs(m.declutterOffset.y) > 0.5) {
      L.polyline([m.getLatLng(), map.layerPointToLatLng(L.point(spread[i].x, spread[i].y))], {
        weight: 1.5,
        color: '#6e6e73',
        opacity: 0.8,
        interactive: false,
        className: 'marker-leader',
      }).addTo(group!);
    }
  });
  return group;
}
