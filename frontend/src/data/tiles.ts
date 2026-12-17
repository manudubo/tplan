/**
 * Base-map raster tile provider: the single source of truth for every Leaflet
 * map (city pages, trip page, landing overview), the CSP img-src
 * (build/cspPlugin.ts imports this file) and the tile guard tests.
 *
 * Must stay free of path aliases and DOM/Leaflet imports: the CSP plugin loads
 * it in Node while Vite's config is being resolved.
 *
 * Why OpenStreetMap: CartoDB basemaps (`*.basemaps.cartocdn.com`) began
 * answering every tile with HTTP 200 and an "API KEY REQUIRED" placeholder
 * image, so all maps showed that text instead of a map. The OSM Foundation
 * tile server needs no key and allows light use from a web app that shows
 * attribution, sends a normal browser Referer/User-Agent and does not bulk
 * prefetch (https://operations.osmfoundation.org/policies/tiles/). There is no
 * keyless dark tile set with a comparable policy, so dark mode applies a CSS
 * filter to the tile pane instead (see `.leaflet-tile-pane` in main.css).
 */

export interface TileProvider {
  /** Leaflet URL template. */
  url: string;
  /** HTML for Leaflet's attribution control (required by the provider's licence). */
  attribution: string;
  maxZoom: number;
  /** Every host the URL template can expand to; the CSP img-src is derived from it. */
  hosts: readonly string[];
}

/** The link the OSM licence asks for; the words around it are localised by modules/baseMap.ts (P-05). */
export const OSM_COPYRIGHT_LINK = '<a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
/** English credit: the CSP plugin and any caller without i18n. */
export const OSM_ATTRIBUTION = `&copy; ${OSM_COPYRIGHT_LINK} contributors`;

const OSM_PROVIDER: TileProvider = {
  url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  attribution: OSM_ATTRIBUTION,
  maxZoom: 19,
  hosts: ['tile.openstreetmap.org'],
};

/**
 * Provider ids a build can select with `VITE_TILE_PROVIDER` (docs/design/ux-redesign-v4/06-resilience.md):
 *  - `osm` (default): the OSM Foundation server, light use only.
 *  - `selfhost`: a raster Z/X/Y server the owner runs (`VITE_TILE_URL`, https or a root-relative path such as
 *    `/tiles/{z}/{x}/{y}.png`). Same attribution (the data is still OpenStreetMap's).
 * There is no second public provider on purpose: no keyless public raster server other than OSM's has a policy that
 * allows an app like this, and a silent fallback chain to OSM would only move the load there.
 */
export const TILE_PROVIDER_IDS = ['osm', 'selfhost'] as const;
export type TileProviderId = (typeof TILE_PROVIDER_IDS)[number];

export class TileConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TileConfigError';
  }
}

/**
 * Tile hosts known to need an API key (or to answer with a placeholder image
 * without one). The guard test fails if any configured tile URL points at them.
 */
export const KEY_REQUIRED_TILE_HOSTS: readonly string[] = [
  'basemaps.cartocdn.com',
  'cartodb-basemaps-a.global.ssl.fastly.net',
  'tiles.stadiamaps.com',
  'tile.thunderforest.com',
  'api.maptiler.com',
  'api.mapbox.com',
];

const KEY_PARAM_RE = /key|token|access|apikey/i;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * Pure and strict: the same function feeds the browser bundle and the CSP plugin, and a bad value throws
 * `TileConfigError` (the build fails) instead of producing a provider the policy does not match.
 */
export function resolveTileProvider(id: string | undefined, url?: string | undefined): TileProvider {
  const wanted = (id ?? '').trim() || 'osm';
  if (wanted === 'osm') return OSM_PROVIDER;
  if (wanted !== 'selfhost') throw new TileConfigError(`VITE_TILE_PROVIDER must be one of ${TILE_PROVIDER_IDS.join(', ')} (got '${wanted}')`);
  const template = (url ?? '').trim();
  for (const p of ['{z}', '{x}', '{y}']) if (!template.includes(p)) throw new TileConfigError(`VITE_TILE_URL must contain ${p}`);
  if (template.includes('{s}')) throw new TileConfigError('VITE_TILE_URL must not use {s} (subdomain rotation is not allowed)');
  if (KEY_PARAM_RE.test(template.replace(/\{[a-z]\}/g, ''))) throw new TileConfigError('VITE_TILE_URL must not carry a key or token (it is public in the bundle)');
  let hosts: string[] = [];
  if (template.startsWith('/') && !template.startsWith('//')) {
    // Same origin: 'self' in img-src already covers it.
  } else {
    let parsed: URL;
    try {
      parsed = new URL(template.replace(/\{[a-z]\}/g, '0'));
    } catch {
      throw new TileConfigError('VITE_TILE_URL must be an https URL or a root-relative path');
    }
    if (parsed.protocol !== 'https:') throw new TileConfigError('VITE_TILE_URL must use https');
    if (parsed.username || parsed.password || !HOST_LABEL_RE.test(parsed.hostname)) throw new TileConfigError('VITE_TILE_URL has an invalid host');
    const host = parsed.hostname;
    if (KEY_REQUIRED_TILE_HOSTS.some((banned) => host === banned || host.endsWith(`.${banned}`))) {
      throw new TileConfigError(`VITE_TILE_URL points at ${host}, which needs an API key`);
    }
    hosts = [parsed.port ? `${host}:${parsed.port}` : host];
  }
  return { url: template, attribution: OSM_PROVIDER.attribution, maxZoom: OSM_PROVIDER.maxZoom, hosts };
}

/** Build-time selection, read in the dot form so the bundler inlines it; Node (the CSP plugin) has no import.meta.env. */
function activeProvider(): TileProvider {
  try {
    return resolveTileProvider(import.meta.env.VITE_TILE_PROVIDER, import.meta.env.VITE_TILE_URL);
  } catch {
    // A bad value already failed the build (cspPlugin); never leave the running app without a map.
    return OSM_PROVIDER;
  }
}

export const TILE_PROVIDER: TileProvider = activeProvider();

/** CSP host-sources for the tiles, e.g. `https://tile.openstreetmap.org`. */
export function tileCspSources(provider: TileProvider = TILE_PROVIDER): string[] {
  return provider.hosts.map((host) => `https://${host}`);
}

/**
 * V4-09 prototype (docs/design/ux-redesign-v4/V4-09-map.md): OpenFreeMap vector tiles for the optional MapLibre
 * basemap. Keyless and free, run by a third party "as is". NOT part of the default policy: the CSP only gets these
 * origins in a build made with `VITE_MAP_VECTOR=1` (build/cspPlugin.ts) and the code is only reachable with
 * `?map=vector` on such a build. Fetched with `fetch` from the MapLibre worker, so they belong in `connect-src`,
 * not `img-src`. Never cached by the service worker (public/sw.js NETWORK_ONLY_DOMAINS).
 */
export interface VectorTileProvider {
  /** TileJSON that points at the current dated tile set. */
  tilejson: string;
  /** Glyph (SDF font) URL template; OpenFreeMap serves Noto Sans, CJK ranges included. */
  glyphs: string;
  /** Font stack id the glyph server knows (a provider identifier, not text shown to a user). */
  fontStack: readonly string[];
  attribution: string;
  /** Every host the TileJSON, tiles and glyphs resolve to. */
  hosts: readonly string[];
}

export const VECTOR_TILE_PROVIDER: VectorTileProvider = {
  tilejson: 'https://tiles.openfreemap.org/planet',
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  fontStack: ['Noto Sans Regular'],
  attribution:
    '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> ' +
    '&copy; <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> ' +
    // Same notice as the raster provider: the untranslated "Data from" stood alone in a Spanish map (DS-13).
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  hosts: ['tiles.openfreemap.org'],
};

/** CSP connect-src host-sources of the vector provider; only used when the vector build flag is on. */
export function vectorTileCspSources(provider: VectorTileProvider = VECTOR_TILE_PROVIDER): string[] {
  return provider.hosts.map((host) => `https://${host}`);
}
