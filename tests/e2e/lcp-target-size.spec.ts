import { test, expect } from '@playwright/test';

/**
 * @qa-noauth — A11Y-04 (target-size) and A11Y-05 (landing LCP). Run against a production build
 * (npm run build && npm run preview); Keycloak and external hosts are blocked.
 */
test.describe('@qa-noauth LCP and target size', () => {
  test.beforeEach(async ({ page }) => {
    await page.route(/:8080\//, (r) => r.abort());
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
  });

  test('landing paints immediately: body not hidden, AVIF hero fetched, Leaflet not loaded', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (r) => requests.push(new URL(r.url()).pathname));
    await page.setViewportSize({ width: 375, height: 700 });
    await page.goto('index.html', { waitUntil: 'domcontentloaded' });
    const opacity = await page.evaluate(() => getComputedStyle(document.body).opacity);
    expect(opacity).toBe('1');
    await expect(page.locator('#landing-hero h1')).toBeVisible();
    await page.waitForLoadState('load');
    expect(requests.some((p) => /\/landing-photo-v4-\d+\.avif$/.test(p))).toBe(true);
    expect(requests.some((p) => p.endsWith('/landing-photo-v4.jpg'))).toBe(false);
    // the lazy overview map (below the fold) must not pull Leaflet in during the first load
    expect(requests.filter((p) => /\/assets\/leaflet-/.test(p))).toEqual([]);
  });

  for (const width of [375, 1280]) {
    test(`tokyo markers do not overlap and are >= 24px at ${width}px, keyboard focus works`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('tokyo.html');
      const markers = page.locator('.leaflet-marker-icon.custom-marker');
      await expect(markers.first()).toBeVisible();
      const n = await markers.count();
      expect(n).toBeGreaterThanOrEqual(10);
      // WCAG 2.5.8 measures the target: the marker's icon box, which takes the tap and the keyboard focus. P-04
      // (aae9c44b) paints a 16 px square with no number inside that unchanged 28 px box when no day is picked, so the
      // painted mark no longer says how big the target is: the size is checked on the box. Overlap stays checked on
      // what is painted (a person must tell two markers apart); the boxes of the hotel and its nearest stop already
      // touched by 1 px before P-04 (measured on a78b64f), which the painted check never covered either.
      const rects = await markers.evaluateAll((els) => els.map((e) => {
        const box = e.getBoundingClientRect();
        const mark = (e.querySelector('.numbered-marker, .hotel-marker') as HTMLElement).getBoundingClientRect();
        return { w: box.width, h: box.height, bx: box.x, by: box.y, x: mark.x, y: mark.y, markW: mark.width, markH: mark.height };
      }));
      for (const r of rects) {
        expect(r.w).toBeGreaterThanOrEqual(24);
        expect(r.h).toBeGreaterThanOrEqual(24);
        expect(r.markW).toBeGreaterThan(0);
        expect(r.markH).toBeGreaterThan(0);
      }
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          const overlap = a.x < b.x + b.markW && b.x < a.x + a.markW && a.y < b.y + b.markH && b.y < a.y + a.markH;
          expect(overlap, `markers ${i} and ${j} overlap`).toBe(false);
        }
      }
      // The boxes take the tap and the click, so no two may overlap either: the hotel's and its nearest stop's used to,
      // by 1 px at the city zoom (declutter spacing 29 < 14 + 16). Edges may touch.
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          const overlapW = Math.min(a.bx + a.w, b.bx + b.w) - Math.max(a.bx, b.bx);
          const overlapH = Math.min(a.by + a.h, b.by + b.h) - Math.max(a.by, b.by);
          expect(overlapW > 0 && overlapH > 0, `marker boxes ${i} and ${j} overlap by ${overlapW.toFixed(1)} x ${overlapH.toFixed(1)} px`).toBe(false);
        }
      }
      // keyboard: markers stay focusable and show a focus ring
      await markers.first().focus();
      await expect(markers.first()).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('.leaflet-popup')).toBeVisible();
    });
  }
});
