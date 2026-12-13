import { test, expect, type Page, type CDPSession, type Locator } from '@playwright/test';
import { mobileTrip } from './fixtures/mobileScreens';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore } from './fixtures/mockTripStore';
import { KEYBOARD_INIT, setKeyboard, layoutQuiet, frames, MIN_TARGET } from './fixtures/mobile';

/**
 * WP-15, the anchored day list over the map, opt-in `?layout=sheet` (docs/design/mobile-ux-v2/WP-15-anchored-sheet.md):
 *   - OFF unless the address says so: no parameter means the Plan | Map tabs, untouched; `layout=tabs` turns it off again
 *   - phone portrait only: a tablet or a short landscape phone never gets the sheet
 *   - three positions (closed, half, full), a 44 px handle, Up and Down buttons, arrows and Escape
 *   - browser Back steps one position down and only then leaves; opening and closing by the UI does not grow the history
 *   - the gate's mechanics under real CDP touches: a vertical swipe on the list does not move the page or the sheet, a swipe on the
 *     map pans it, a drag on the handle snaps and does not pan, a pinch on the map zooms, +/- stay tappable at every position
 *   - Drop a pin lowers the sheet and restores it; a tapped marker raises it; Reorder and the add-place row work inside it
 *   - the keyboard keeps the field above it; 390, 320 and 195 px reflow; dark; reduced motion
 *
 * Real devices are the gate and cannot be proven here (iPhone Safari, Android Chrome, Samsung Internet):
 * docs/design/mobile-ux-v2/DEVICE-CHECKLIST.md, row "Hoja anclable". The raw-touch tests run on Chromium only (CDP).
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-map-sheet --project=mobile --project=mobile-android
 */

test.use({ storageState: { cookies: [], origins: [] } });

type Pos = 'closed' | 'half' | 'full';
interface MapWindow { currentMap?: { getZoom(): number; getCenter(): { lat: number; lng: number }; whenReady(f: () => void): void } }

const BOOT = 15_000;

async function open(page: Page, o: { query?: string; hash?: string; width?: number; height?: number; keyboard?: boolean; wait?: boolean } = {}): Promise<void> {
  const query = o.query ?? '&layout=sheet';
  await page.setViewportSize({ width: o.width ?? 390, height: o.height ?? 800 });
  if (o.keyboard) await page.addInitScript(KEYBOARD_INIT);
  await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)(?!tile\.openstreetmap\.org)/, (r) => (/fonts\.(googleapis|gstatic)\.com/.test(r.request().url()) ? r.abort() : r.fallback()));
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  await mockTripStore(page, { trips: [mobileTrip()] });
  await page.goto(`trip-edit.html?tripId=1${query}${o.hash ?? '#city/11'}`);
  // The editor's boot is the one wait that scales with CPU, so it gets the 15 s the other mobile specs give it (not a sleep: it ends
  // when ready). It is NOT `toBeVisible()` on #te-workspace: once the sheet mounts, #te-view moves into the sheet and the workspace
  // is an empty 0 px box, so Playwright calls it hidden for good. Whether the poll saw it in the short window before the sheet
  // chunk mounted was a race (it lost about 1 run in 12 on a loaded machine). The attribute `hidden` is what boot removes.
  await expect(page.locator('#te-workspace')).not.toHaveAttribute('hidden', /.*/, { timeout: BOOT });
  await expect(page.locator('#te-view')).not.toBeEmpty({ timeout: BOOT });
  if (o.wait !== false) {
    await expect(page.locator('#te-sheet')).toBeAttached({ timeout: BOOT });
    await expect(page.locator('#map')).toHaveAttribute('data-ready', 'true', { timeout: BOOT });
    await layoutQuiet(page, 300);
  }
}

const sheet = (page: Page): Locator => page.locator('#te-sheet');
const handle = (page: Page): Locator => page.locator('#te-sheet-handle');
const pos = (page: Page): Promise<string | undefined> => sheet(page).evaluate((e) => (e as HTMLElement).dataset['pos']);
const expectPos = (page: Page, p: Pos): Promise<void> => expect(sheet(page)).toHaveAttribute('data-pos', p);
const boxOf = async (loc: Locator) => (await loc.boundingBox())!;
const zoom = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as MapWindow).currentMap!.getZoom());
const centre = (page: Page): Promise<{ lat: number; lng: number }> => page.evaluate(() => { const c = (window as unknown as MapWindow).currentMap!.getCenter(); return { lat: c.lat, lng: c.lng }; });
const scrollY = (page: Page): Promise<number> => page.evaluate(() => window.scrollY);
const settledMap = (page: Page) => expect(page.locator('#map .leaflet-map-pane.leaflet-zoom-anim')).toHaveCount(0);

async function toPos(page: Page, p: Pos): Promise<void> {
  for (let i = 0; i < 2 && (await pos(page)) !== p; i++) {
    const order: Pos[] = ['closed', 'half', 'full'];
    const now = order.indexOf((await pos(page)) as Pos);
    await page.locator(order.indexOf(p) > now ? '#te-sheet-up' : '#te-sheet-down').click();
    await expect.poll(() => pos(page)).toBe(order[now + (order.indexOf(p) > now ? 1 : -1)]);
  }
  await expectPos(page, p);
  await frames(page, 30); // the snap is a short slide: measure after it
}

const touch = (cdp: CDPSession, type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
  cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] });

async function swipe(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await touch(cdp, 'touchStart', from.x, from.y);
  const steps = 10;
  for (let i = 1; i <= steps; i++) await touch(cdp, 'touchMove', from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
  await touch(cdp, 'touchEnd', to.x, to.y);
}

test.describe('the opt-in', () => {
  test('without the parameter the editor is the Plan | Map tabs, untouched', async ({ page }) => {
    await open(page, { query: '', wait: false });
    await expect(page.locator('#te-tab-plan')).toBeVisible();
    await expect(page.locator('#te-sheet')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/te-sheet-on/);
    expect(await page.evaluate(() => sessionStorage.getItem('travelmap.editor.layout'))).toBeNull();
  });

  test('the Plan | Map tabs (the fallback) are two 44 px buttons, mark the chosen one, and keep the map view', async ({ page }) => {
    await open(page, { query: '', wait: false });
    await expect(page.locator('.te-act').first()).toBeVisible();
    for (const id of ['#te-tab-plan', '#te-tab-preview']) {
      const b = await boxOf(page.locator(id));
      expect(b.height).toBeGreaterThanOrEqual(MIN_TARGET);
      expect(b.width).toBeGreaterThanOrEqual(MIN_TARGET);
    }
    await expect(page.locator('#te-tab-plan')).toHaveAttribute('aria-selected', 'true');
    await page.locator('#te-tab-preview').click();
    await expect(page.locator('#te-tab-preview')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#te-tab-plan')).toHaveAttribute('aria-selected', 'false');
    await expect(page.locator('#map')).toHaveAttribute('data-ready', 'true'); // drawn when the tab opens
    const view = { c: await centre(page), z: await zoom(page) };
    await page.locator('#te-tab-plan').click();
    await expect(page.locator('#te-tab-plan')).toHaveAttribute('aria-selected', 'true');
    await page.locator('#te-tab-preview').click();
    expect(await zoom(page)).toBe(view.z);
    const c = await centre(page);
    expect(c.lat).toBeCloseTo(view.c.lat, 3);
    expect(c.lng).toBeCloseTo(view.c.lng, 3);
  });

  test('layout=sheet is kept for the session; layout=tabs clears it', async ({ page }) => {
    await open(page);
    await expect(page.locator('html')).toHaveClass(/te-sheet-on/);
    await expect(page.locator('#te-tab-plan')).toBeHidden();
    // moving inside the editor without the parameter keeps the layout
    await page.goto('trip-edit.html?tripId=1#route');
    await page.goto('trip-edit.html?tripId=1#city/11');
    await expect(page.locator('#te-sheet')).toBeAttached();
    await page.goto('trip-edit.html?tripId=1&layout=tabs#city/11');
    await expect(page.locator('#te-tab-plan')).toBeVisible();
    await expect(page.locator('#te-sheet')).toHaveCount(0);
    await page.goto('trip-edit.html?tripId=1#city/11');
    await expect(page.locator('#te-view')).not.toBeEmpty();
    await expect(page.locator('#te-sheet')).toHaveCount(0);
  });

  test('a tablet and a short landscape phone never get the sheet, even with the parameter', async ({ page }) => {
    await open(page, { width: 768, height: 1024, wait: false });
    await expect(page.locator('.te-act').first()).toBeVisible();
    await expect(page.locator('#te-sheet')).toHaveCount(0);
    await page.setViewportSize({ width: 600, height: 360 });
    await expect(page.locator('#te-sheet')).toHaveCount(0);
    await expect(page.locator('#te-tab-plan')).toBeVisible();
  });

  test('only the city view has a sheet: another step gives the page back', async ({ page }) => {
    await open(page);
    await page.locator('#te-tool-share').click(); // Share is a header button now (the numbered steps are gone)
    await expect(page.locator('#te-sheet')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/te-sheet-on/);
    // V4-04: Share has no map, so it has no Plan | Map switch either.
    await expect(page.locator('.te-tabs')).toBeHidden();
  });
});

test.describe('the three positions', () => {
  test('opens at half: the map above, the day list below, handle and buttons of 44 px', async ({ page }) => {
    await open(page);
    await expectPos(page, 'half');
    const stage = await boxOf(page.locator('.te-preview'));
    const sh = await boxOf(sheet(page));
    expect(Math.abs(sh.height - stage.height / 2)).toBeLessThanOrEqual(2);
    expect(Math.round(sh.y + sh.height)).toBe(Math.round(stage.y + stage.height));
    // the stage sits between the pinned header (the sheet's anchor: .te-bar) and the bottom bar
    const steps = await boxOf(page.locator('.te-bar'));
    const nav = await boxOf(page.locator('bottom-nav'));
    expect(stage.y).toBeGreaterThanOrEqual(Math.floor(steps.y + steps.height) - 1);
    expect(Math.round(stage.y + stage.height)).toBeLessThanOrEqual(Math.round(nav.y) + 1);
    for (const loc of [handle(page), page.locator('#te-sheet-up'), page.locator('#te-sheet-down')]) {
      const b = await boxOf(loc);
      expect(b.height).toBeGreaterThanOrEqual(MIN_TARGET);
      expect(b.width).toBeGreaterThanOrEqual(MIN_TARGET);
    }
    await expect(handle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(handle(page)).toHaveAccessibleName(/^Day 2 · 3 places, day list, half open$/);
    await expect(page.locator('#te-sheet-body')).toHaveAttribute('role', 'region');
    await expect(page.locator('#map .leaflet-control-zoom-in')).toBeVisible();
  });

  test('closed shows only the handle row; full stops under the zoom buttons', async ({ page }) => {
    await open(page);
    await toPos(page, 'closed');
    const head = await boxOf(page.locator('.te-sheet-head'));
    await expect.poll(async () => (await boxOf(sheet(page))).height).toBeLessThanOrEqual(head.height + 2);
    await expect(handle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#te-sheet-body')).toHaveJSProperty('inert', true);
    await toPos(page, 'full');
    const zoomBox = await boxOf(page.locator('#map .leaflet-control-zoom'));
    await expect.poll(async () => (await boxOf(sheet(page))).y).toBeGreaterThanOrEqual(Math.floor(zoomBox.y + zoomBox.height));
    await expect(page.locator('#te-sheet-up')).toHaveAttribute('aria-disabled', 'true');
  });

  test('the handle tap opens and closes; the buttons step; the words follow', async ({ page }) => {
    await open(page);
    await handle(page).click();
    await expectPos(page, 'closed');
    await handle(page).click();
    await expectPos(page, 'half');
    await page.locator('#te-sheet-up').click();
    await expectPos(page, 'full');
    await expect(handle(page)).toHaveAccessibleName(/fully open$/);
    await page.locator('#te-sheet-down').click();
    await expectPos(page, 'half');
  });

  test('keyboard: arrows step, Escape lowers one step, the handle is focusable', async ({ page }) => {
    await open(page);
    await handle(page).focus();
    await page.keyboard.press('ArrowUp');
    await expectPos(page, 'full');
    await page.keyboard.press('ArrowDown');
    await expectPos(page, 'half');
    await page.keyboard.press('Escape');
    await expectPos(page, 'closed');
    await page.keyboard.press('ArrowDown');
    await expectPos(page, 'closed');
  });

  test('an empty day says so in words and keeps the one primary action', async ({ page }) => {
    await open(page);
    await page.locator('#day-chips [data-date="2026-02-22"]').click();
    await expect(handle(page)).toContainText('no places yet');
    await expect(page.locator('#activities-empty')).toBeVisible();
    await toPos(page, 'full');
    await expect(page.locator('#act-search')).toBeVisible();
  });
});

test.describe('browser Back', () => {
  test('steps down one position at a time and only then leaves the page', async ({ page }) => {
    await page.goto('privacy.html');
    await open(page);
    await expectPos(page, 'half');
    await page.locator('#te-sheet-up').click();
    await expectPos(page, 'full');
    await page.goBack();
    await expectPos(page, 'half');
    await page.goBack();
    await expectPos(page, 'closed');
    await expect(page).toHaveURL(/trip-edit\.html/);
    await page.goBack();
    await expect(page).toHaveURL(/privacy\.html/);
  });

  test('closing by the UI pops its entries: opening and closing many times does not make Back harder', async ({ page }) => {
    test.slow(); // WebKit takes a moment per history.go()
    await page.goto('privacy.html');
    await open(page);
    for (let i = 0; i < 4; i++) {
      await toPos(page, 'full');
      await toPos(page, 'closed');
      await toPos(page, 'half');
      await handle(page).click();
      await expectPos(page, 'closed');
    }
    await expectPos(page, 'closed');
    await page.goBack();
    await expect(page).toHaveURL(/privacy\.html/);
  });

  test('Forward after Back restores the position', async ({ page }) => {
    await open(page);
    await page.goBack().catch(() => undefined);
    await expectPos(page, 'closed');
    await page.goForward();
    await expectPos(page, 'half');
  });
});

test.describe('gestures (the gate, as far as CDP touches can show it)', () => {
  test.beforeEach(async ({ browserName }) => {
    test.fixme(browserName !== 'chromium', 'raw touch events need the Chromium DevTools protocol; real iOS is the device gate');
  });

  test('a vertical swipe on the list at half moves neither the page nor the sheet nor the list', async ({ page }) => {
    await open(page);
    await expectPos(page, 'half');
    const before = await boxOf(sheet(page));
    const body = await boxOf(page.locator('#te-sheet-body'));
    const x = body.x + body.width / 2;
    await swipe(page, { x, y: body.y + body.height - 20 }, { x, y: body.y + 30 });
    await swipe(page, { x, y: body.y + 30 }, { x, y: body.y + body.height - 20 });
    expect(await scrollY(page)).toBe(0);
    expect(await page.locator('#te-sheet-body').evaluate((e) => e.scrollTop)).toBe(0);
    const after = await boxOf(sheet(page));
    expect(after.y).toBe(before.y);
    expect(after.height).toBe(before.height);
    await expectPos(page, 'half');
  });

  test('at full the list scrolls inside the sheet and the page stays put', async ({ page }) => {
    await open(page);
    await toPos(page, 'full');
    const body = await boxOf(page.locator('#te-sheet-body'));
    const x = body.x + body.width / 2;
    await swipe(page, { x, y: body.y + body.height - 20 }, { x, y: body.y + 40 });
    await expect.poll(() => page.locator('#te-sheet-body').evaluate((e) => e.scrollTop)).toBeGreaterThan(20);
    expect(await scrollY(page)).toBe(0);
    await expectPos(page, 'full');
  });

  test('one finger on the map pans it and the sheet stays where it is', async ({ page }) => {
    await open(page);
    await toPos(page, 'closed');
    const c0 = await centre(page);
    const map = await boxOf(page.locator('#map'));
    const y = map.y + map.height / 2;
    const before = await boxOf(sheet(page));
    await swipe(page, { x: map.x + map.width * 0.7, y }, { x: map.x + map.width * 0.3, y });
    await expect.poll(async () => Math.abs((await centre(page)).lng - c0.lng)).toBeGreaterThan(0.001);
    expect(await scrollY(page)).toBe(0);
    expect((await boxOf(sheet(page))).y).toBe(before.y);
    await expect(page.locator('#map .map-gesture-hint')).toHaveCount(0);
  });

  test('a drag on the handle snaps the sheet and never pans the map', async ({ page }) => {
    await open(page);
    await expectPos(page, 'half');
    const c0 = await centre(page);
    const stage = await boxOf(page.locator('.te-preview'));
    const hb = await boxOf(page.locator('.te-sheet-label'));
    const x = hb.x + 40;
    const y = hb.y + hb.height / 2;
    await swipe(page, { x, y }, { x, y: stage.y + 60 });
    await expectPos(page, 'full');
    const h2 = await boxOf(page.locator('.te-sheet-label'));
    await swipe(page, { x: h2.x + 40, y: h2.y + h2.height / 2 }, { x: h2.x + 40, y: stage.y + stage.height - 10 });
    await expectPos(page, 'closed');
    const c1 = await centre(page);
    expect(c1.lat).toBeCloseTo(c0.lat, 6);
    expect(c1.lng).toBeCloseTo(c0.lng, 6);
    expect(await scrollY(page)).toBe(0);
  });

  test('a drag released near its start goes back to where it was', async ({ page }) => {
    await open(page);
    const hb = await boxOf(page.locator('.te-sheet-label'));
    await swipe(page, { x: hb.x + 40, y: hb.y + 10 }, { x: hb.x + 40, y: hb.y - 30 });
    await expectPos(page, 'half');
  });

  test('a pinch on the map zooms it', async ({ page }) => {
    await open(page);
    await toPos(page, 'closed');
    await settledMap(page);
    const z0 = await zoom(page);
    const map = await boxOf(page.locator('#map'));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.synthesizePinchGesture', { x: Math.round(map.x + map.width / 2), y: Math.round(map.y + map.height / 2.5), scaleFactor: 2.5, gestureSourceType: 'touch' });
    await expect.poll(() => zoom(page)).toBeGreaterThan(z0);
  });

  for (const p of ['closed', 'half', 'full'] as const) {
    test(`the + and - buttons are reachable and tappable at ${p}`, async ({ page }) => {
      await open(page);
      await toPos(page, p);
      await settledMap(page);
      const plus = page.locator('#map .leaflet-control-zoom-in');
      const minus = page.locator('#map .leaflet-control-zoom-out');
      for (const b of [plus, minus]) {
        const box = await boxOf(b);
        expect(box.width).toBeGreaterThanOrEqual(MIN_TARGET);
        const top = await b.evaluate((e) => { const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return hit === e || e.contains(hit); });
        expect(top, 'nothing covers the button').toBe(true);
      }
      const z0 = await zoom(page);
      await plus.tap();
      await expect.poll(() => zoom(page)).toBe(z0 + 1);
      await settledMap(page);
      await minus.tap();
      await expect.poll(() => zoom(page)).toBe(z0);
    });
  }

  test('the attribution stays above the sheet at half', async ({ page }) => {
    await open(page);
    const attr = await boxOf(page.locator('#map .leaflet-control-attribution'));
    const sh = await boxOf(sheet(page));
    expect(attr.y + attr.height).toBeLessThanOrEqual(sh.y + 1);
    await expect(page.locator('#map .leaflet-control-attribution')).toContainText('OpenStreetMap');
  });
});

test.describe('the map and the list work together', () => {
  test('tapping a marker raises a closed sheet to half and brings its row into view', async ({ page }) => {
    await open(page);
    await toPos(page, 'closed');
    await page.locator('#map .leaflet-marker-icon[title="Senso-ji"]').click();
    await expectPos(page, 'half');
    await expect(page.locator('#activity-list .te-act').first()).toBeVisible();
  });

  test('choosing a place number in the list at half pans to its marker and keeps half; at full it comes down to half', async ({ page }) => {
    await open(page);
    await expectPos(page, 'half');
    // The marker is a label on a phone; "Show on the map" is in the row's More menu.
    const showOnMap = async (n: number) => {
      const row = page.locator('#activity-list .te-act').nth(n);
      await row.locator('[data-role="more"]').tap();
      await row.locator('[data-role="show-on-map"]').tap();
    };
    await showOnMap(0);
    await expectPos(page, 'half');
    await expect(page.locator('#map .leaflet-popup')).toBeVisible();
    const pop = await boxOf(page.locator('#map .leaflet-popup'));
    const sh = await boxOf(sheet(page));
    expect(pop.y + pop.height).toBeLessThanOrEqual(sh.y + 2);
    await toPos(page, 'full');
    await showOnMap(1);
    await expectPos(page, 'half');
  });

  test('Drop a pin lowers the sheet to closed, the whole map takes the tap, and the sheet comes back', async ({ page }) => {
    await open(page);
    await toPos(page, 'full');
    await page.locator('#pick-pin').scrollIntoViewIfNeeded();
    await page.locator('#pick-pin').click();
    await expectPos(page, 'closed');
    await expect(page.locator('#te-pick-banner')).toBeVisible();
    const map = await boxOf(page.locator('#map'));
    await page.touchscreen.tap(map.x + map.width * 0.6, map.y + map.height * 0.4);
    await expect(page.locator('#activity-list .te-act')).toHaveCount(4);
    await expectPos(page, 'full');
  });

  test('Drop a pin: a tap on the map during the sheet slide still lands on the map (the slide is slowed to make the race certain)', async ({ page }) => {
    await open(page);
    await toPos(page, 'full');
    await page.locator('#pick-pin').scrollIntoViewIfNeeded();
    await sheet(page).evaluate((e) => { (e as HTMLElement).style.transitionDuration = '4s'; }); // CSSOM, not a style attribute (CSP)
    await page.locator('#pick-pin').click();
    await expectPos(page, 'closed');
    const sh = await boxOf(sheet(page));
    const map = await boxOf(page.locator('#map'));
    const y = map.y + map.height * 0.4;
    expect(sh.y, 'the sheet is still sliding over the point that is tapped').toBeLessThan(y);
    await page.touchscreen.tap(map.x + map.width * 0.6, y);
    await expect(page.locator('#activity-list .te-act')).toHaveCount(4);
    await expectPos(page, 'full');
  });

  test('cancelling the pin restores the position it had', async ({ page }) => {
    await open(page);
    await toPos(page, 'full');
    await page.locator('#pick-pin').scrollIntoViewIfNeeded();
    await page.locator('#pick-pin').click();
    await expectPos(page, 'closed');
    await page.locator('#te-pick-cancel').click();
    await expectPos(page, 'full');
  });

  test('Reorder mode keeps working inside the sheet: its bar is above the bottom bar and a move reaches the list', async ({ page }) => {
    await open(page);
    await toPos(page, 'full');
    await page.locator('#reorder-toggle').click();
    await expect(page.locator('#activity-list')).toHaveClass(/is-reordering/);
    await expect(page.locator('#reorder-bar')).toBeVisible();
    const bar = await boxOf(page.locator('#reorder-bar'));
    const nav = await boxOf(page.locator('bottom-nav'));
    expect(bar.y + bar.height).toBeLessThanOrEqual(nav.y + 1);
    await page.locator('#activity-list .te-act').nth(1).locator('[data-role="up"]').click();
    await expect(page.locator('#activity-list .te-act .te-act-name').first()).toHaveValue(/teamLab/);
    await page.locator('#reorder-done').click();
    await expect(page.locator('#activity-list')).not.toHaveClass(/is-reordering/);
  });

  test('adding a place: the field takes the sheet to full and the confirmation row is in view', async ({ page }) => {
    await open(page);
    await toPos(page, 'full');
    await page.locator('#act-search').fill('fushimi');
    await expect(page.locator('#act-search-list .place-option').first()).toBeVisible();
    await page.locator('#act-search-list .place-option').first().tap();
    await expect(page.locator('#activity-list .te-act')).toHaveCount(4);
    await expect(page.locator('#added-row')).toBeVisible();
    const row = await boxOf(page.locator('#added-row'));
    const body = await boxOf(page.locator('#te-sheet-body'));
    expect(row.y).toBeGreaterThanOrEqual(body.y - 1);
    expect(row.y + row.height).toBeLessThanOrEqual(body.y + body.height + 1);
  });

  test('a field that takes focus at half raises the sheet to full', async ({ page }) => {
    await open(page);
    await expectPos(page, 'half');
    await page.locator('#activity-list .te-act').first().locator('[data-role="name"]').focus();
    await expectPos(page, 'full');
  });
});

test.describe('the on-screen keyboard', () => {
  test('a field in the list stays above a 336 px keyboard and the sheet does not hide behind it', async ({ page }) => {
    await open(page, { keyboard: true });
    await toPos(page, 'full');
    await page.locator('#act-search').scrollIntoViewIfNeeded();
    await page.locator('#act-search').focus();
    await setKeyboard(page, 336);
    const vh = await page.evaluate(() => window.innerHeight);
    await expect.poll(async () => { const b = await boxOf(page.locator('#act-search')); return b.y + b.height; }).toBeLessThanOrEqual(vh - 336);
    const sh = await boxOf(sheet(page));
    expect(sh.y + sh.height).toBeLessThanOrEqual(vh - 336 + 1);
    await setKeyboard(page, 0);
    // The bottom bar hides while the keyboard is up and comes back with it closing: measure it once it is back.
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--jp-bottomnav-h'))).not.toMatch(/^0px$/);
    await expect(page.locator('bottom-nav')).toBeVisible();
    const nav = await boxOf(page.locator('bottom-nav'));
    await expect.poll(async () => { const b = await boxOf(sheet(page)); return Math.round(b.y + b.height); }).toBeLessThanOrEqual(Math.round(nav.y) + 1);
  });

  test('a banner above (save error, offline) pushes the stage down instead of covering it', async ({ page }) => {
    await open(page);
    await page.evaluate(() => { const b = document.createElement('div'); b.id = 'probe-banner'; b.style.height = '60px'; document.getElementById('te-banners')!.append(b); });
    const stageTop = async () => (await boxOf(page.locator('.te-preview'))).y;
    const steps = await boxOf(page.locator('.te-bar'));
    await expect.poll(stageTop).toBeGreaterThanOrEqual(Math.floor(steps.y + steps.height) - 1);
    await page.evaluate(() => document.getElementById('probe-banner')!.remove());
  });
});

test.describe('reflow, themes and motion', () => {
  for (const width of [390, 320, 195]) {
    test(`no horizontal scroll and every control reachable at ${width} px`, async ({ page }) => {
      await open(page, { width, height: width === 195 ? 700 : 800 });
      for (const p of ['half', 'full', 'closed'] as const) {
        await toPos(page, p);
        const sw = await page.evaluate(() => ({ s: document.scrollingElement!.scrollWidth, c: document.scrollingElement!.clientWidth }));
        expect(sw.s).toBeLessThanOrEqual(sw.c);
        for (const id of ['#te-sheet-handle', '#te-sheet-up', '#te-sheet-down']) {
          const b = await boxOf(page.locator(id));
          expect(b.x).toBeGreaterThanOrEqual(0);
          expect(b.x + b.width).toBeLessThanOrEqual(width + 0.5);
          expect(b.height).toBeGreaterThanOrEqual(MIN_TARGET);
        }
        await expect(page.locator('#map .leaflet-control-zoom-in')).toBeVisible();
      }
    });
  }

  test('dark: the sheet takes the dark surface and text keeps its contrast', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await open(page);
    const colours = await page.evaluate(() => {
      const bg = getComputedStyle(document.getElementById('te-sheet')!).backgroundColor;
      const fg = getComputedStyle(document.getElementById('te-sheet-handle')!).color;
      const parse = (c: string) => (/\d+/g.exec(c) ? c.match(/\d+(\.\d+)?/g)!.slice(0, 3).map(Number) : [0, 0, 0]);
      const lum = (rgb: number[]) => { const [r, g, b] = rgb.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
      const a = lum(parse(bg)); const b = lum(parse(fg));
      return { bg, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), dark: a < 0.2 };
    });
    expect(colours.dark, colours.bg).toBe(true);
    expect(colours.ratio).toBeGreaterThanOrEqual(4.5);
  });

  test('square corners and no emoji in the sheet', async ({ page }) => {
    await open(page);
    const bad = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#te-sheet, #te-sheet *')].filter((e) => getComputedStyle(e).borderTopLeftRadius !== '0px' && !e.closest('.leaflet-container')).map((e) => e.className).slice(0, 5));
    expect(bad).toEqual([]);
    expect(await sheet(page).innerText()).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  test('reduced motion: the snap is immediate', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page);
    expect(await sheet(page).evaluate((e) => getComputedStyle(e).transitionDuration)).toBe('0s');
    const stage = await boxOf(page.locator('.te-preview'));
    await page.locator('#te-sheet-down').click();
    const h = (await boxOf(page.locator('.te-sheet-head'))).height;
    await expect.poll(async () => (await boxOf(sheet(page))).height).toBeLessThanOrEqual(h + 2);
    expect(stage.height).toBeGreaterThan(h);
  });

  test('with motion allowed the snap is a short slide', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await open(page);
    expect(await sheet(page).evaluate((e) => getComputedStyle(e).transitionProperty)).toContain('height');
  });
});
