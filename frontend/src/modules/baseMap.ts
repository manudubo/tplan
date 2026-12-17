import { t } from '@/i18n';
import * as L from 'leaflet';
import { OSM_ATTRIBUTION, OSM_COPYRIGHT_LINK, TILE_PROVIDER } from '@/data/tiles';
import { getThemeConfig } from './theme';
import '@/styles/map.css';
import { installMarkerScale } from './markerScale';
import { getMapGestures, installMapGestures, zoomTitles } from './mapGestures';

/**
 * Shared Leaflet base map for the city pages, the trip page and the landing
 * overview: one place that sets the tile layer, the provider attribution the
 * licence requires, and the "tiles failed" fallback.
 */

export interface BaseMap {
  map: L.Map;
  tileLayer: L.TileLayer;
}

const NOTICE_CLASS = 'map-tile-notice';
const FAILED_CLASS = 'map-tiles-failed';

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * P-05: the tile credit in the app's language ("© OpenStreetMap contributors", "© colaboradores de OpenStreetMap").
 * The copyright sign and the link to openstreetmap.org/copyright stay exactly as the licence asks; only the words
 * around the link come from the catalog. A provider with a credit of its own keeps it as it is.
 */
export function tileAttribution(): string {
  if (TILE_PROVIDER.attribution !== OSM_ATTRIBUTION) return TILE_PROVIDER.attribution;
  const [before = '', after = ''] = t('map.osmCredit').split('{osm}');
  return `&copy; ${escapeHtml(before)}${OSM_COPYRIGHT_LINK}${escapeHtml(after)}`;
}

export function createTileLayer(): L.TileLayer {
  return L.tileLayer(getThemeConfig().tileUrl, {
    maxZoom: TILE_PROVIDER.maxZoom,
    attribution: tileAttribution(),
  });
}

/**
 * When the tile server is unreachable or blocked, the map would otherwise be a
 * silent empty box. Markers still work, so say that, once, politely; the first
 * tile that does load removes the notice.
 */
function watchTileFailures(container: HTMLElement, layer: L.TileLayer): void {
  let anyLoaded = false;
  layer.on('tileerror', () => {
    if (anyLoaded || container.querySelector(`.${NOTICE_CLASS}`)) return;
    container.classList.add(FAILED_CLASS);
    const notice = document.createElement('p');
    notice.className = NOTICE_CLASS;
    notice.setAttribute('role', 'status');
    notice.textContent = t('map.imageryFailed');
    container.appendChild(notice);
  });
  layer.on('tileload', () => {
    if (anyLoaded) return;
    anyLoaded = true;
    container.classList.remove(FAILED_CLASS);
    container.querySelector(`.${NOTICE_CLASS}`)?.remove();
  });
}

export interface BaseMapOptions {
  /**
   * false: no tile layer, so no request to the tile server and a plain background (the saved trip opened without a
   * connection, WP-10). The layer that is returned was never added to the map. The attribution stays visible.
   */
  tiles?: boolean;
}

export function createBaseMap(
  container: string | HTMLElement,
  center: L.LatLngExpression,
  zoom: number,
  options: L.MapOptions = {},
  base: BaseMapOptions = {},
): BaseMap {
  const map = L.map(container, {
    zoomControl: false,
    attributionControl: true,
    keyboard: true,
    // Touch: a pinch past the zoom limits must not bounce the whole view, and a tap that moves a few pixels is still a tap.
    bounceAtZoomLimits: false,
    tapTolerance: 20,
    ...options,
  }).setView(center, zoom);
  // Always-visible +/- buttons (localised titles): the single-pointer alternative to wheel/pinch.
  if (options.zoomControl !== false) L.control.zoom(zoomTitles()).addTo(map);
  // Page scroll wins; Ctrl/Cmd + wheel and two fingers drive the map (docs/design/MAP-INTERACTION.md).
  installMapGestures(map, { manageDragging: options.dragging === undefined });
  // Squares shrink when the map is far out (dense cities); the size is a CSS variable on the container.
  installMarkerScale(map);
  // Keep the Leaflet credit but drop its decorative flag SVG; the OSM credit comes from the layer.
  map.attributionControl?.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
  const tileLayer = createTileLayer();
  if (base.tiles === false) {
    map.getContainer().classList.add('map-no-tiles');
    map.attributionControl?.addAttribution(tileAttribution());
    return { map, tileLayer };
  }
  watchTileFailures(map.getContainer(), tileLayer);
  // V4-09 prototype, OFF by default. `import.meta.env.VITE_MAP_VECTOR` is a build constant (undefined unless the build
  // was made with VITE_MAP_VECTOR=1), so a default build drops this branch and the dynamic import with it: no
  // MapLibre chunk, no extra byte on any page. With the flag built in it still needs `?map=vector` in the URL.
  if (import.meta.env.VITE_MAP_VECTOR === '1' && new URLSearchParams(window.location.search).get('map') === 'vector') {
    map.getContainer().classList.add('map-vector');
    const raster = (): void => { map.getContainer().classList.remove('map-vector'); tileLayer.addTo(map); };
    void import('./vectorBasemap').then((m) => m.attachVectorBasemap(map, raster), raster);
    return { map, tileLayer };
  }
  tileLayer.addTo(map);
  return { map, tileLayer };
}

/**
 * Apply the current theme to an existing base map. Both themes share one tile
 * URL (dark is a CSS filter on the tile pane), so Leaflet's setUrl is a no-op
 * and no tiles are re-requested; a future per-theme URL would swap in place.
 */
export function switchBaseMapTheme(layer: L.TileLayer): L.TileLayer {
  layer.setUrl(getThemeConfig().tileUrl);
  return layer;
}

/**
 * Remove a map without leaving work behind for Leaflet to run on the destroyed instance.
 *
 * `map.remove()` stops pan and fly animations, but not the zoom animation of `setView`/`flyTo`: Leaflet
 * schedules `_onZoomTransitionEnd` with a 250 ms `setTimeout` (a WebKit workaround) and that callback only
 * checks the private `_animatingZoom` flag, so it runs `_move` on a map whose panes are gone and throws
 * "Cannot read properties of undefined (reading '_leaflet_pos')". Clearing the flag turns the late callback
 * into the no-op its own guard already makes it (BUG-LEAFLET-01). Leaflet has no public API for this.
 */
export function destroyMap(map: L.Map): void {
  // The pointer-type listener on matchMedia closes over the map: remove it or every rebuilt map stays reachable.
  getMapGestures(map)?.destroy();
  map.stop();
  (map as unknown as { _animatingZoom?: boolean })._animatingZoom = false;
  map.remove();
}
