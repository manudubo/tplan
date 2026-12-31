import type * as L from 'leaflet';
import { BOX_SPACING_MIN, MARKER_SPACING } from './declutter';

/**
 * Marker size by zoom (docs/design/ux-redesign-v2/04-map.md). A dense city (Tokyo: about 40 squares in one
 * screen) is unreadable with 28 px squares at the city zoom, so the squares shrink when the map is far out and
 * reach full size at street level. The scale is a CSS custom property on the map container
 * (`--jp-marker-scale`, read by `.numbered-marker` and `.hotel-marker` in map.css): the Leaflet icon box, the
 * accessible name and the touch hit area do not change, only the painted square does.
 *
 * Floor 0.86: 28 px x 0.86 = 24 px, the WCAG 2.5.8 minimum target size (`--jp-target-min`).
 */
export const MARKER_SCALE_MIN = 0.86;

/** Deterministic: the same zoom always gives the same scale. */
export function markerScaleForZoom(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom >= 14) return 1;
  if (zoom >= 13) return 0.93;
  return MARKER_SCALE_MIN;
}

/**
 * Minimum centre-to-centre distance for the declutter pass at this zoom (smaller squares need less room), never below
 * BOX_SPACING_MIN: the painted square shrinks, the icon box that takes the tap does not.
 */
export function markerSpacingForZoom(zoom: number): number {
  return Math.max(BOX_SPACING_MIN, Math.round(MARKER_SPACING * markerScaleForZoom(zoom)));
}

/** Keep `--jp-marker-scale` on the map container in step with the zoom. Returns the stop function. */
export function installMarkerScale(map: L.Map): () => void {
  const apply = (): void => {
    map.getContainer().style.setProperty('--jp-marker-scale', String(markerScaleForZoom(map.getZoom())));
  };
  apply();
  map.on('zoomend', apply);
  return () => { map.off('zoomend', apply); };
}
