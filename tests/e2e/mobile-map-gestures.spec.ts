import { test, expect, type Page } from '@playwright/test';
import { MAP_SCREENS, CITY_SCREENS, mapEl, zoomOf, centerOf, hintOf } from './fixtures/mapScreens';
import { phoneViewport, MIN_TARGET } from './fixtures/mobile';

/**
 * Cooperative map gestures on a phone (docs/design/MAP-INTERACTION.md): one finger scrolls the
 * page and leaves the map alone, two fingers pan/zoom it, the +/- buttons are finger-sized.
 * Synthesised gestures need the Chromium DevTools protocol; the rest runs on WebKit too.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-map-gestures --project=mobile --project=mobile-android --project=mobile-webkit
 */

test.use({ storageState: { cookies: [], origins: [] } });
test.beforeEach(async ({ page }) => {
  await page.setViewportSize(phoneViewport(390));
});

const settled = (page: Page) => expect(mapEl(page).locator('.leaflet-map-pane.leaflet-zoom-anim')).toHaveCount(0);

/** A synthetic one- or two-finger touchmove: works on every engine, unlike CDP input. */
async function touchMove(page: Page, fingers: number): Promise<void> {
  await mapEl(page).evaluate((el, n) => {
    const ev = new Event('touchmove', { bubbles: true }) as Event & { touches: unknown[] };
    ev.touches = Array.from({ length: n }, () => ({}));
    el.dispatchEvent(ev);
  }, fingers);
}

for (const screen of MAP_SCREENS) {
  test.describe(screen.name, () => {
    test.beforeEach(async ({ page }) => {
      await screen.open(page);
      await settled(page);
    });

    test('the browser owns one-finger scrolling, Leaflet owns the pinch', async ({ page }) => {
      const state = await mapEl(page).evaluate((e) => ({
        touchAction: getComputedStyle(e).touchAction,
        drag: e.classList.contains('leaflet-touch-drag'),
        pinch: e.classList.contains('leaflet-touch-zoom'),
      }));
      expect(state.touchAction).toContain('pan-y');
      expect(state.drag).toBe(false);
      expect(state.pinch).toBe(true);
    });

    test('a one-finger drag shows the "two fingers" hint, two fingers do not', async ({ page }) => {
      await touchMove(page, 2);
      await expect(hintOf(page)).toHaveCount(0);
      await touchMove(page, 1);
      await expect(hintOf(page)).toHaveText('Use two fingers to move the map');
      await expect(hintOf(page)).toHaveCount(0, { timeout: 4000 });
    });

    test('the +/- buttons are visible, at least 44px, and tapping them zooms', async ({ page }) => {
      const plus = mapEl(page).getByRole('button', { name: 'Zoom in' });
      const minus = mapEl(page).getByRole('button', { name: 'Zoom out' });
      for (const b of [plus, minus]) {
        await expect(b).toBeVisible();
        const box = (await b.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(MIN_TARGET);
        expect(box.height).toBeGreaterThanOrEqual(MIN_TARGET);
      }
      const zoom = await zoomOf(page);
      await plus.tap();
      await expect.poll(() => zoomOf(page)).toBe(zoom + 1);
      await settled(page);
      await minus.tap();
      await expect.poll(() => zoomOf(page)).toBe(zoom);
    });

    test('a hint cannot shift the layout', async ({ page }) => {
      // The hermetic screens do not answer their own API, so the offline banner ("server unreachable", 147 px) appears a few
      // hundred ms after load, at a time that varies between engines: out of the page it is not the hint's doing (seen on WebKit).
      await page.addStyleTag({ content: '#offline-banner { display: none !important; }' });
      const before = await page.evaluate(() => document.documentElement.scrollHeight);
      await touchMove(page, 1);
      await expect(hintOf(page)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(before);
    });

    test('a one-finger drag is left to the browser: the map does not move and the touch is not claimed', async ({ page, browserName }) => {
      test.fixme(browserName !== 'chromium', 'raw touch events need the Chromium DevTools protocol');
      // Headless Chromium does not turn synthesised swipes into page scrolls, so assert what the
      // browser acts on: the map neither pans nor zooms and never cancels the touch (a cancelled
      // touchmove is what would stop the page from scrolling).
      await page.evaluate(() => {
        const w = window as unknown as { __claimed: number };
        w.__claimed = 0;
        document.addEventListener('touchmove', (e) => { if (e.defaultPrevented) w.__claimed += 1; }, { passive: true });
      });
      // Wait out the initial fit/resize so "unchanged" means unchanged by the finger.
      let last = '';
      await expect.poll(async () => { const now = JSON.stringify(await centerOf(page)); const same = now === last; last = now; return same; }, { intervals: [300] }).toBe(true);
      const c = await centerOf(page);
      const z = await zoomOf(page);
      const box = (await mapEl(page).boundingBox())!;
      const x = box.x + box.width / 2;
      const y = Math.min(box.y + box.height / 2, page.viewportSize()!.height - 60);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
      for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - i * 12, y: y - i * 8, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(hintOf(page)).toBeVisible();
      expect(await centerOf(page)).toEqual(c);
      expect(await zoomOf(page)).toBe(z);
      expect(await page.evaluate(() => (window as unknown as { __claimed: number }).__claimed)).toBe(0);
    });

    test('pinching with two fingers zooms the map', async ({ page, browserName }) => {
      test.fixme(browserName !== 'chromium', 'synthesised touch gestures need the Chromium DevTools protocol');
      const zoom = await zoomOf(page);
      const box = (await mapEl(page).boundingBox())!;
      const vp = page.viewportSize()!;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.synthesizePinchGesture', {
        x: Math.round(box.x + box.width / 2),
        y: Math.round(Math.min(box.y + box.height / 2, vp.height - 120)),
        scaleFactor: 2.5,
        gestureSourceType: 'touch',
      });
      await expect.poll(() => zoomOf(page)).toBeGreaterThan(zoom);
    });
  });
}

test.describe('every city page', () => {
  for (const screen of CITY_SCREENS) {
    test(`${screen.name}: one finger is the page's, +/- are finger-sized`, async ({ page }) => {
      await screen.open(page);
      const state = await mapEl(page).evaluate((e) => ({
        touchAction: getComputedStyle(e).touchAction,
        drag: e.classList.contains('leaflet-touch-drag'),
      }));
      expect(state.touchAction).toContain('pan-y');
      expect(state.drag).toBe(false);
      const box = (await mapEl(page).getByRole('button', { name: 'Zoom in' }).boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(MIN_TARGET);
      await touchMove(page, 1);
      await expect(hintOf(page)).toBeVisible();
    });
  }
});
