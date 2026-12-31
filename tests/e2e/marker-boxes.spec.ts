import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { japanTrip, routeOwnerTrip } from './fixtures/mockTripView';

/**
 * The icon box of a marker takes the tap and the click (WCAG 2.5.8 measures it), so no two boxes may overlap. Audit
 * 2026-12-31: on a city of a saved trip, the 32 px hotel box and the 28 px box of a stop at the hotel itself overlapped by
 * 1 px, because the declutter spacing at the city zoom was 29 (34 x 0.86) and the two boxes need 14 + 16 = 30
 * (modules/declutter.ts BOX_SPACING_MIN). japanTrip's Tokyo has exactly that: "Check-in Via Inn Akasaka" on the hotel.
 * Hermetic (mocked Keycloak, API and tiles).
 */
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

async function boxes(page: Page) {
  const markers = page.locator('#map .leaflet-marker-icon');
  return markers.evaluateAll((els) => els.map((e) => {
    const r = e.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, hotel: !!e.querySelector('.hotel-marker') };
  }));
}

for (const width of [375, 1280]) {
  test(`trip page, a city with a stop on its hotel: no two marker boxes overlap at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await mockKeycloakLoggedIn(page);
    await mockApi(page);
    await stubMapThirdParty(page);
    await routeOwnerTrip(page, japanTrip());
    await page.goto('trip.html?tripId=11');
    await page.locator('#overview-cities .city-card').first().click();
    await expect(page.locator('#trip-title')).toHaveText('Tokyo');
    // The precondition: the hotel and the stop on it are both on the map (ui-layout-review rule 9: the fixture says it).
    await expect.poll(async () => (await boxes(page)).filter((b) => b.hotel).length).toBe(1);
    await expect.poll(async () => (await boxes(page)).length).toBeGreaterThanOrEqual(3);
    // Out to the city zoom where the squares are smallest (below 13, scale 0.86, modules/markerScale.ts): there the spacing
    // the declutter pass keeps is the lowest, and the overlap was. The squares shrink, the boxes keep their size.
    const scale = () => page.locator('#map').evaluate((m) => getComputedStyle(m).getPropertyValue('--jp-marker-scale').trim());
    for (let i = 0; i < 4 && (await scale()) !== '0.86'; i++) {
      // Where the markers sit: a zoom step moves every marker but one exactly at the centre.
      const placed = () => page.locator('#map').evaluate((m) => [...m.querySelectorAll<HTMLElement>('.leaflet-marker-icon')].map((e) => e.style.transform).join('|'));
      const before = await placed();
      await page.locator('#map .leaflet-control-zoom-out').click();
      // The zoom animation, then the declutter pass on zoomend: wait for the markers to move and the animation class to go.
      await expect.poll(placed).not.toBe(before);
      await expect(page.locator('#map .leaflet-map-pane')).not.toHaveClass(/leaflet-zoom-anim/);
    }
    expect(await scale()).toBe('0.86');
    await expect.poll(async () => (await boxes(page)).filter((b) => b.hotel).length).toBe(1);
    const rects = await boxes(page);
    for (const r of rects) {
      expect(r.w).toBeGreaterThanOrEqual(24);
      expect(r.h).toBeGreaterThanOrEqual(24);
    }
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!;
        const b = rects[j]!;
        const ow = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oh = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        expect(ow > 0.01 && oh > 0.01, `marker boxes ${i}${a.hotel ? ' (hotel)' : ''} and ${j}${b.hotel ? ' (hotel)' : ''} overlap by ${ow.toFixed(2)} x ${oh.toFixed(2)} px`).toBe(false);
      }
    }
  });
}
