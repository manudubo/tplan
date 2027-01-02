import type { Page, Route } from '@playwright/test';
import * as path from 'path';

const LEAFLET_DIST = path.join(__dirname, '../../../node_modules/leaflet/dist');

// 1x1 transparent PNG
const BLANK_TILE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** Host of the map tile provider (frontend/src/data/tiles.ts). */
export const TILE_HOST = 'tile.openstreetmap.org';
/** Matches every tile request of the configured provider. */
export const TILE_ROUTE = `https://${TILE_HOST}/**`;

/**
 * Make map pages hermetic: tiles come from the OpenStreetMap tile server (older
 * builds pulled Leaflet from unpkg). Serving them locally keeps layout identical
 * to production (tiles are positioned by leaflet.css) without depending on the
 * network or loading the volunteer-run OSM servers from CI.
 */
export async function stubMapThirdParty(page: Page): Promise<void> {
  await page.route(TILE_ROUTE, (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: BLANK_TILE }),
  );
  await page.route('https://unpkg.com/leaflet@*/dist/leaflet.css', (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', path: path.join(LEAFLET_DIST, 'leaflet.css') }),
  );
  await page.route('https://unpkg.com/leaflet@*/dist/leaflet.js', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', path: path.join(LEAFLET_DIST, 'leaflet.js') }),
  );
  await page.route('https://fonts.googleapis.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '' }),
  );
}

const RSS = `<?xml version="1.0"?><rss><channel>
<item><title>Mock headline - Mock Source</title><link>https://example.com/news/1</link><pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate><source>Mock Source</source></item>
</channel></rss>`;

/**
 * Answer the weather (Open-Meteo) and news (the backend's GET /api/public/city-feed in a build with an API, P-03;
 * the allorigins / corsproxy RSS proxies in a demo-only build) widget requests with valid payloads, so specs can
 * assert the widgets render.
 * Routing happens at the network layer, after the page's CSP has allowed the
 * request, so the CSP stays enforced.
 */
export async function stubWidgetApis(page: Page): Promise<void> {
  const days = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'];
  const cors = { 'access-control-allow-origin': '*' };
  await page.route('https://api.open-meteo.com/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({
        current: { temperature_2m: 12.4, weather_code: 1 },
        daily: {
          time: days,
          weather_code: days.map(() => 1),
          temperature_2m_max: days.map(() => 15),
          temperature_2m_min: days.map(() => 5),
        },
      }),
    }),
  );
  await page.route('https://api.allorigins.win/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ contents: RSS }) }),
  );
  await page.route('https://corsproxy.io/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/xml', headers: cors, body: RSS }),
  );
  // The feed is a GET to the API origin with no Authorization header, which the service worker answers with its own
  // fetch once it claims the page (frontend/public/sw.js, cache-first branch). page.route never sees a request the
  // worker makes, so the stub is registered on the context too (Chromium routes worker requests there). The page
  // route stays: it runs before the context route and before mockApi's catch-all for a request the page makes.
  const feed = (route: Route): Promise<void> =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({ success: true, data: { kind: 'news', items: [{ title: 'Mock headline', url: 'https://example.com/news/1', source: 'Mock Source', publishedAt: '2026-01-01T00:00:00.000Z' }] } }),
    });
  await page.route('**/api/public/city-feed?**', feed);
  await page.context().route('**/api/public/city-feed?**', feed);
}
