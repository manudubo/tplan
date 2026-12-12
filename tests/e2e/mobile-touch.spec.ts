import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore } from './fixtures/mockTripStore';
import { mockTripsBackend } from './fixtures/mockSearchTrips';
import { openEditorAt, mobileTrip } from './fixtures/mobileScreens';
import { confirmDestDates } from './fixtures/editorHelpers';
import { phoneViewport, gate, frames, KEYBOARD_INIT, setKeyboard } from './fixtures/mobile';

/**
 * MOBILE-COVERAGE.md, "touch" columns: the journeys a phone user actually performs, driven with
 * taps (page.tap / locator.tap) and, where Playwright allows, real touch gestures over CDP.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-touch --project=mobile
 */

test.use({ storageState: { cookies: [], origins: [] } });
test.beforeEach(async ({ page }) => {
  await page.setViewportSize(phoneViewport(390));
});

const searchInput = (page: Page) => page.locator('search-bar input.search-input');

// ---------------------------------------------------------------------------------------------
// Navbar and theme
// ---------------------------------------------------------------------------------------------

test.describe('navbar by touch', () => {
  test('choosing Dark in the footer selector switches and remembers the theme (the top bar has no theme button on a phone)', async ({ page }) => {
    await mockKeycloakLoggedOut(page);
    await page.goto('index.html');
    await expect(page.locator('travel-nav .theme-toggle')).toBeHidden();
    const select = page.locator('.site-footer #theme-select');
    await expect(select).toBeVisible();
    await expect(page.locator('.site-footer label[for="theme-select"]')).toHaveText('Theme');
    await select.selectOption('dark');
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('dark');
    await page.reload();
    expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('dark');
    await expect(page.locator('.site-footer #theme-select')).toHaveValue('dark');
    await page.locator('.site-footer #theme-select').selectOption('system');
    expect(await page.evaluate(() => window.localStorage.getItem('theme'))).toBeNull();
  });

  test('a guest taps Sign in (the bottom bar\'s fourth item; the header no longer repeats it) and is sent to Keycloak', async ({ page }) => {
    await mockKeycloakLoggedOut(page);
    await page.goto('index.html');
    await expect(page.locator('travel-nav .nav-auth-login')).toBeHidden();
    const signIn = page.locator('bottom-nav .item', { hasText: /sign in/i });
    await expect(signIn).toBeVisible();
    const authorize = page.waitForRequest((r) => r.isNavigationRequest() && /\/protocol\/openid-connect\/auth\?/.test(r.url()));
    await signIn.tap();
    await authorize;
  });

  test('a signed-in user taps Account (the bottom bar; the header no longer repeats the name link) to reach the profile', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [] });
    await page.goto('dashboard.html');
    await expect(page.locator('travel-nav .nav-auth-user')).toBeHidden();
    await page.locator('bottom-nav a.item', { hasText: /account/i }).tap();
    await page.waitForURL(/profile\.html$/);
  });

  for (const width of [320, 360, 390]) {
    test(`at ${width}px the header is a 44px brand strip: the logo as text on the 16px gutter; everything else lives in the bottom bar`, async ({ page }) => {
      await page.setViewportSize(phoneViewport(width));
      await mockKeycloakLoggedIn(page);
      await mockApi(page, { trips: [] });
      await page.goto('index.html?home'); // the landing is the one phone page that keeps the brand strip (data-phone-brand)
      await expect(page.locator('travel-nav .nav-brand-text')).toBeVisible();
      const m = await page.evaluate(() => {
        const root = document.querySelector('travel-nav')!.shadowRoot!;
        const logo = root.querySelector('.nav-brand-text')!.getBoundingClientRect();
        return { navHeight: root.querySelector('nav')!.getBoundingClientRect().height, left: logo.left };
      });
      expect(m.navHeight).toBeLessThanOrEqual(44);
      expect(m.left).toBe(16);
      // Home, My Trips, Search, Account and the theme button are gone from the header (out of the accessibility tree too).
      for (const dropped of ['.nav-brand', '.nav-link', '.nav-auth-user', '.nav-auth-login', '.nav-auth-signup', '.nav-auth-logout', '.theme-toggle']) {
        await expect(page.locator(`travel-nav ${dropped}`).first(), dropped).toBeHidden();
      }
      await expect(page.locator('search-bar input.search-input')).toBeHidden();
      await expect(page.locator('bottom-nav .item')).toHaveCount(4);
      await expect(page.locator('bottom-nav a.item', { hasText: /my trips/i })).toBeVisible();
      await expect(page.locator('bottom-nav a.item').first()).toBeVisible();
    });
  }

  test('on a trip the nav does not list the cities again (the page has its own city tabs) and stays one row', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockApi(page);
    await stubMapThirdParty(page);
    const { routeOwnerTrip, japanTrip } = await import('./fixtures/mockTripView');
    await routeOwnerTrip(page, japanTrip());
    await page.goto('trip.html?tripId=11');
    await expect(page.locator('travel-nav .nav-brand-text')).toBeHidden(); // inside the app the phone strip collapses
    await expect(page.locator('travel-nav .top-nav .nav-link')).toHaveCount(1);
    const height = await page.locator('travel-nav nav').evaluate((e) => e.getBoundingClientRect().height);
    expect(height).toBeLessThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

test.describe('search by touch', () => {
  test('tap opens it, results are 44px rows, tapping one opens that place', async ({ page }) => {
    await mockKeycloakLoggedOut(page);
    await stubMapThirdParty(page);
    await page.goto('index.html#demo');
    await expect(page.locator('#landing-hero')).toBeVisible();
    await page.locator('bottom-nav .search-btn').tap(); // the field is hidden in the phone header: the bar's Search item opens it
    await expect(page.locator('search-bar .search-container')).toHaveClass(/expanded/);
    await searchInput(page).fill('teamlab');
    const rows = page.locator('search-bar [role="option"]');
    await expect(rows.first()).toBeVisible();
    const heights = (await rows.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))).filter((h) => h > 0);
    expect(heights.length).toBeGreaterThan(0);
    for (const h of heights) expect(h).toBeGreaterThanOrEqual(44);
    await rows.first().tap();
    await expect(page.locator('search-bar .search-dropdown.open')).toHaveCount(0);
  });

  test('the clear button is a 44px target and empties the field', async ({ page }) => {
    await mockKeycloakLoggedOut(page);
    await stubMapThirdParty(page);
    await page.goto('index.html#demo');
    await page.locator('bottom-nav .search-btn').tap(); // the field is hidden in the phone header: the bar's Search item opens it
    await searchInput(page).fill('kyoto');
    const clear = page.locator('search-bar .clear-btn');
    await expect(clear).toBeVisible();
    const box = (await clear.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await clear.tap();
    await expect(searchInput(page)).toHaveValue('');
  });

  test('on the dashboard it searches the user\'s own trips', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockTripsBackend(page);
    await page.goto('dashboard.html');
    await page.locator('bottom-nav .search-btn').tap(); // the field is hidden in the phone header: the bar's Search item opens it
    await searchInput(page).fill('Hokkaido');
    await expect(page.locator('search-bar .result-title').first()).toContainText(/Hokkaido/i);
    await expect(page.locator('search-bar .scope-chip')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------------------------
// Trip editor
// ---------------------------------------------------------------------------------------------

test.describe('trip editor by touch', () => {
  test('Plan / Map switch, the trip card, Share and the way back respond to taps', async ({ page }) => {
    await openEditorAt(page, '#route');
    await page.locator('#te-tab-preview').tap();
    await expect(page.locator('#te-preview')).toBeVisible();
    await expect(page.locator('#te-plan')).toBeHidden();
    await expect(page.locator('#map .leaflet-marker-icon').first()).toBeVisible();
    await page.locator('#te-tab-plan').tap();
    await expect(page.locator('#te-plan')).toBeVisible();
    for (const [control, marker] of [['#trip-details-toggle', '#metadata-form'], ['#te-tool-share', '#view-trip'], ['#te-back-route', '#dest-search']] as const) {
      await page.locator(control).tap();
      await expect(page.locator(marker)).toBeVisible();
    }
  });

  test('city search: type, tap a suggestion, the city is added', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    const store = await mockTripStore(page, { trips: [{ ...mobileTrip(), destinations: [] }] });
    await page.goto('trip-edit.html?tripId=1#route');
    await expect(page.locator('#dest-search')).toBeVisible();
    await page.locator('#dest-search').tap();
    await page.locator('#dest-search').fill('kyoto');
    const option = page.locator('#dest-search-list .place-option:not(.place-option--free)').first();
    await expect(option).toBeVisible();
    expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await option.tap();
    await confirmDestDates(page);
    await expect(page.locator('#destinations-list .te-dest')).toHaveCount(1);
    await expect.poll(() => store.writes('POST').some((c) => c.path.endsWith('/destinations'))).toBe(true);
  });

  test('move buttons reorder a place (the touch-friendly equivalent of dragging)', async ({ page }) => {
    await openEditorAt(page, '#city/11');
    const names = page.locator('.te-act .te-act-name');
    await expect(names).toHaveCount(3);
    const first = await names.nth(0).inputValue();
    await page.locator('.te-act').nth(0).locator('[data-role="more"]').tap();
    await page.locator('.te-act').nth(0).locator('[data-role="down"]').tap();
    await expect(names.nth(1)).toHaveValue(first);
  });

  test('drag the grip with a finger to reorder places', async ({ page, browserName }) => {
    test.fixme(browserName !== 'chromium', 'raw touch events need the Chromium DevTools protocol');
    await page.setViewportSize({ width: 390, height: 1400 }); // all three rows on screen: raw touches cannot scroll
    await openEditorAt(page, '#city/11');
    const names = page.locator('.te-act .te-act-name');
    const first = await names.nth(0).inputValue();
    const grip = (await page.locator('.te-act').nth(0).locator('[data-role="grip"]').boundingBox())!;
    const target = (await page.locator('.te-act').nth(2).boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const x = grip.x + grip.width / 2;
    const y0 = grip.y + grip.height / 2;
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] });
    await touch('touchStart', y0);
    for (let i = 1; i <= 8; i++) await touch('touchMove', y0 + ((target.y + target.height - 4 - y0) * i) / 8);
    await touch('touchEnd', 0);
    await expect(names.nth(2)).toHaveValue(first);
  });

  test('delete shows the undo snackbar fully on screen; tapping Undo restores the place', async ({ page }) => {
    await openEditorAt(page, '#city/11');
    await page.locator('.te-act').nth(1).locator('[data-role="more"]').tap();
    await page.locator('.te-act').nth(1).locator('[data-role="delete"]').tap();
    const bar = page.locator('#te-snackbar');
    await expect(bar).toBeVisible();
    const box = (await bar.boundingBox())!;
    const vp = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
    expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
    const undo = (await page.locator('#undo-btn').boundingBox())!;
    expect(undo.height).toBeGreaterThanOrEqual(44);
    await page.locator('#undo-btn').tap();
    await expect(page.locator('.te-act')).toHaveCount(3);
  });

  test('drop a pin: tapping the button moves to the map, tapping the map adds the place there', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    const store = await mockTripStore(page, { trips: [mobileTrip()] });
    await page.goto('trip-edit.html?tripId=1#city/11');
    await expect(page.locator('#pick-pin')).toBeVisible();
    await page.locator('#pick-pin').tap();
    await expect(page.locator('#te-pick-banner')).toBeVisible();
    await expect(page.locator('#map')).toBeVisible();
    await page.locator('#map').tap({ position: { x: 150, y: 150 } });
    await expect.poll(() => store.writes('POST').filter((c) => /activities$/.test(c.path)).length).toBe(1);
    const body = store.writes('POST').find((c) => /activities$/.test(c.path))!.body as { lat: number; lng: number };
    expect(typeof body.lat).toBe('number');
    expect(typeof body.lng).toBe('number');
  });

  test('row actions are visible without hovering (there is no hover on a phone)', async ({ page }) => {
    await openEditorAt(page, '#city/11');
    const hover = await page.evaluate(() => matchMedia('(hover: hover)').matches);
    expect(hover).toBe(false);
    await page.locator('.te-act').nth(1).locator('[data-role="more"]').tap(); // up, down and delete sit behind "More"
    for (const role of ['grip', 'more', 'up', 'down', 'delete', 'toggle']) {
      const el = page.locator('.te-act').nth(1).locator(`[data-role="${role}"]`);
      await expect(el).toBeVisible();
      expect(await el.evaluate((e) => getComputedStyle(e).opacity)).not.toBe('0');
    }
  });

  test('tapping a button does not leave a keyboard focus ring behind', async ({ page }) => {
    await openEditorAt(page, '#route');
    const tab = page.locator('#te-tab-preview');
    await tab.tap();
    expect(await tab.evaluate((e) => e.matches(':focus-visible'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Keyboard overlap (a short viewport = the on-screen keyboard is up)
// ---------------------------------------------------------------------------------------------

test.describe('virtual keyboard', () => {
  test('a focused field stays visible and is not covered by fixed UI when the viewport shrinks', async ({ page }) => {
    await openEditorAt(page, '#city/11');
    // The undo snackbar is fixed to the bottom: the worst possible thing to leave under a keyboard.
    await page.locator('.te-act').nth(2).locator('[data-role="more"]').tap();
    await page.locator('.te-act').nth(2).locator('[data-role="delete"]').tap();
    await expect(page.locator('#te-snackbar')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 330 });
    const field = page.locator('#act-search');
    await field.tap();
    await field.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    const covered = await field.evaluate((e) => {
      const r = e.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { inView: r.top >= 0 && r.bottom <= window.innerHeight, hitsField: hit === e || e.contains(hit) };
    });
    expect(covered).toEqual({ inView: true, hitsField: true });
  });
});

test.describe('virtual keyboard (simulated visualViewport)', () => {
  /**
   * The package D contract: a viewportKeyboard module publishes the keyboard height as `--jp-kb` and
   * fixed bottom UI lifts above it. Chromium never shrinks visualViewport on its own, so KEYBOARD_INIT
   * swaps in a controllable one. Gated by default (MOBILE_STRICT=0 annotates only).
   */
  test('a 300px keyboard publishes --jp-kb and leaves no fixed bottom UI underneath it', async ({ page }, testInfo) => {
    await page.addInitScript(KEYBOARD_INIT);
    await openEditorAt(page, '#city/11');
    await page.locator('.te-act').nth(2).locator('[data-role="more"]').tap();
    await page.locator('.te-act').nth(2).locator('[data-role="delete"]').tap();
    await expect(page.locator('#te-snackbar')).toBeVisible();
    await page.locator('#act-search').tap();
    await setKeyboard(page, 300);
    await frames(page);
    const r = await page.evaluate(() => {
      const kb = getComputedStyle(document.documentElement).getPropertyValue('--jp-kb').trim();
      const limit = window.innerHeight - 300;
      const covered: string[] = [];
      for (const e of Array.from(document.querySelectorAll('body *'))) {
        const cs = getComputedStyle(e);
        if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') continue;
        const b = e.getBoundingClientRect();
        if (b.width === 0 || b.height === 0 || b.top < window.innerHeight / 2) continue; // only bottom-anchored UI
        if (b.bottom > limit + 1) covered.push(`${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''} bottom ${Math.round(b.bottom)} > ${limit}`);
      }
      return { kb, covered };
    });
    gate(testInfo, 'jp-kb', /^300(\.\d+)?px$/.test(r.kb) ? [] : [`--jp-kb is "${r.kb}", expected 300px`]);
    gate(testInfo, 'keyboard-covers-fixed-ui', r.covered);
  });
});

// ---------------------------------------------------------------------------------------------
// Map gestures vs page scroll
// ---------------------------------------------------------------------------------------------

test.describe('map gestures', () => {
  test('one finger is left to the page (touch-action), two fingers belong to the map', async ({ page }) => {
    await mockKeycloakLoggedOut(page);
    await stubMapThirdParty(page);
    await page.goto('tokyo.html');
    await expect(page.locator('#map .leaflet-marker-icon').first()).toBeVisible();
    // Headless Chromium does not turn synthesised swipes into scrolls, so assert the contract the
    // browser acts on: the map must not claim vertical panning (touch-action: none would), and
    // Leaflet's one-finger drag handler must be off (no grab cursor / touch-drag class).
    const state = await page.locator('#map').evaluate((e) => ({
      touchAction: getComputedStyle(e).touchAction,
      drag: e.classList.contains('leaflet-touch-drag'),
      pinch: e.classList.contains('leaflet-touch-zoom'),
    }));
    expect(state.touchAction).toContain('pan-y');
    expect(state.drag).toBe(false);
    expect(state.pinch).toBe(true);
  });

  test('pinching zooms the map', async ({ page, browserName }) => {
    test.fixme(browserName !== 'chromium', 'synthesised touch gestures need the Chromium DevTools protocol');
    await mockKeycloakLoggedOut(page);
    await stubMapThirdParty(page);
    await page.goto('tokyo.html');
    const map = page.locator('#map');
    await expect(map.locator('.leaflet-marker-icon').first()).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, document.querySelector('#map')!.getBoundingClientRect().top + window.scrollY - 20));
    const zoom = () => page.evaluate(() => Math.max(0, ...Array.from(document.querySelectorAll<HTMLImageElement>('.leaflet-tile-loaded')).map((i) => Number(/\/(\d+)\/\d+\/\d+\.png/.exec(i.src)?.[1] ?? 0))));
    await expect.poll(zoom).toBeGreaterThan(0);
    const before = await zoom();
    const box = (await map.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.synthesizePinchGesture', {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
      scaleFactor: 2.5,
      gestureSourceType: 'touch',
    });
    await expect.poll(zoom).toBeGreaterThan(before);
  });

  test('a one-finger drag shows the "two fingers" hint', async ({ page, browserName }) => {
    test.fixme(browserName !== 'chromium', 'raw touch events need the Chromium DevTools protocol');
    await mockKeycloakLoggedOut(page);
    await stubMapThirdParty(page);
    await page.goto('tokyo.html');
    const map = page.locator('#map');
    await expect(map.locator('.leaflet-marker-icon').first()).toBeVisible();
    await map.scrollIntoViewIfNeeded();
    const box = (await map.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const x = box.x + box.width / 2;
    const y = Math.min(box.y + box.height / 2, page.viewportSize()!.height - 40);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    for (let i = 1; i <= 4; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - i * 6, id: 1 }] });
    await expect(map.locator('.map-gesture-hint')).toHaveText('Use two fingers to move the map');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  });
});
