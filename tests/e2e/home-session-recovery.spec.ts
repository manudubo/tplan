import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockSessionIdp } from './fixtures/mockSessionIdp';
import { mockTrip } from './fixtures/mockTrip';

/**
 * @qa-noauth: the explicit Home action must reach the landing page for a signed-in user in a
 * browser where the hidden check-sso iframe cannot answer (incognito windows block third-party
 * cookies; Safari ITP), so the session is restored by the load-time prompt=none round trip
 * (docs/design/SESSION-MANAGEMENT.md G7). The round trip comes back on a registered page WITHOUT
 * the query, and the landing used to read its ?home marker before the return-to restore put it back.
 *
 * Rule for index.html while signed in (docs/design/SESSION-MANAGEMENT.md section 4):
 *   bare index.html or the site root           -> dashboard (owner decision)
 *   index.html?home (every in-app Home action) -> the landing, however the session was found
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test home-session-recovery --project=chromium
 */

const HINT_KEY = 'travelmap.auth.hint';

test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
});

/** "This browser signed in lately": what a fresh private window holds right after its own sign-in. */
const withHint = (page: Page) =>
  page.addInitScript((k) => {
    if (sessionStorage.getItem('e2e.hintSeeded')) return;
    sessionStorage.setItem('e2e.hintSeeded', '1');
    localStorage.setItem(k, String(Date.now()));
  }, HINT_KEY);

test.describe('@qa-noauth Home with a recovered session (iframe blocked)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const [name, path] of [
    ['dashboard', 'dashboard.html'],
    ['profile', 'profile.html'],
    ['trip detail', 'trip.html?tripId=1'],
  ] as const) {
    test(`Home from ${name} stays on the landing`, async ({ page, context }) => {
      const idp = await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
      await mockApi(page, { trips: [mockTrip] });
      await withHint(page);
      await page.goto(path);
      await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible({ timeout: 15_000 });
      await page.locator('travel-nav .nav-brand').click();
      await expect(page.locator('#landing-login-btn')).toHaveText('Go to dashboard', { timeout: 15_000 });
      await expect(page).toHaveURL(/\/tplan\/index\.html\?home(#.*)?$/);
      await expect(page.locator('#landing-hero')).toBeVisible();
      await expect(page).toHaveURL(/index\.html\?home/);
      expect(idp.navigations.filter((n) => n !== 'auth?prompt=none')).toEqual([]);
    });
  }

  test('index.html?home typed or bookmarked in a fresh window stays on the landing', async ({ page, context }) => {
    await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
    await mockApi(page, { trips: [] });
    await withHint(page);
    await page.goto('index.html?home#demo');
    await expect(page.locator('#landing-login-btn')).toHaveText('Go to dashboard', { timeout: 15_000 });
    await expect(page).toHaveURL(/index\.html\?home#demo$/);
  });

  test('a bare index.html still goes to the dashboard after recovery', async ({ page, context }) => {
    await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
    await mockApi(page, { trips: [] });
    await withHint(page);
    await page.goto('index.html');
    await expect(page).toHaveURL(/dashboard\.html/, { timeout: 15_000 });
  });

  test('no hint (storage empty), iframe blocked: Home shows the landing as a visitor, no redirect', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
    await mockApi(page, { trips: [] });
    await page.goto('index.html?home');
    await expect(page.locator('#landing-hero')).toBeVisible();
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/index\.html\?home$/);
    expect(idp.navigations).toEqual([]);
  });

  test('iframe working, fresh window: Home from the dashboard and index.html?home stay', async ({ page, context }) => {
    await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [] });
    await page.goto('dashboard.html');
    await page.locator('travel-nav .nav-brand').click();
    await expect(page.locator('#landing-login-btn')).toHaveText('Go to dashboard', { timeout: 15_000 });
    await page.goto('index.html?home');
    await expect(page.locator('#landing-login-btn')).toHaveText('Go to dashboard', { timeout: 15_000 });
    await expect(page).toHaveURL(/index\.html\?home$/);
  });

  test('the empty-dashboard demo link is an explicit Home action too', async ({ page, context }) => {
    await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [] });
    await page.goto('dashboard.html');
    const demo = page.locator('.trips-empty a[href*="index.html"]');
    await expect(demo).toHaveAttribute('href', 'index.html?home#demo', { timeout: 15_000 });
    await demo.click();
    await expect(page.locator('#landing-login-btn')).toHaveText('Go to dashboard', { timeout: 15_000 });
    await expect(page).toHaveURL(/index\.html\?home#demo$/);
  });
});
