import { test, expect, type Page, type Request } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockSessionIdp } from './fixtures/mockSessionIdp';

/**
 * @qa-noauth: an API 401 never starts a login (docs/design/SESSION-MANAGEMENT.md, G5).
 *
 * The app revalidates the session once and retries the request once. If the API still answers
 * 401 (a backend refusing a token Keycloak says is fine) or the session is gone, the page shows
 * the "session ended" notice and stays put: no redirect, so no redirect loop. Sign in remains an
 * explicit click. The fake Keycloak is fixtures/mockSessionIdp.ts, the fake API is mockApi.
 *
 *   VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 \
 *   VITE_KEYCLOAK_REALM=japan-trip VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend npm run build
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test session-401 --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

// The fake user's id (mockSessionIdp): no passkey-enrolment redirect from the dashboard.
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
});

const NOTICE = '#session-ended-notice';

/**
 * Lets everything already in flight finish: the network goes idle and two animation frames pass.
 * The old code called login() synchronously while handling the 401, so by the time the notice is
 * visible a redirect would already have started; no fixed sleep is needed to see its absence.
 */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

const isAuthorizeNavigation = (r: Request) =>
  r.isNavigationRequest() && r.frame() === r.frame().page().mainFrame() && r.url().includes('/protocol/openid-connect/auth');

/** Top-level navigations away from the page under test, whatever their target. */
function trackNavigations(page: Page): string[] {
  const urls: string[] = [];
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) urls.push(new URL(f.url()).pathname);
  });
  return urls;
}

test.describe('@qa-noauth API 401 does not redirect', () => {
  test('persistent 401 at 375 px: notice, same page, no login navigation, requests stop', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true });
    const unauthorized = { first: Infinity, rejected: 0 };
    const calls = await mockApi(page, { trips: [], unauthorized });
    await page.setViewportSize({ width: 375, height: 667 });
    const visited = trackNavigations(page);

    await page.goto('dashboard.html');
    const notice = page.locator(NOTICE);
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText('Your session ended. Sign in to continue.');

    // The old code called login() at once; wait long enough for it to have happened.
    await settle(page);
    expect(new URL(page.url()).pathname).toBe('/tplan/dashboard.html');
    expect(idp.navigations).toEqual([]);
    expect(visited).toEqual(['/tplan/dashboard.html']);

    // Revalidated (a forced refresh) and retried, nothing more: bounded requests, no loop.
    expect(idp.refreshRequests).toBeGreaterThanOrEqual(1);
    const settled = calls.length;
    expect(unauthorized.rejected).toBe(settled);
    await settle(page);
    expect(calls.length).toBe(settled);
    expect(settled).toBeLessThanOrEqual(8);

    // Layout at 375 px: fits, 44 px targets.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    for (const button of await notice.getByRole('button').all()) {
      const box = (await button.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
    }
  });

  test('a reload with the persistent 401 shows the notice again and still never redirects', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [], unauthorized: { first: Infinity, rejected: 0 } });
    await page.setViewportSize({ width: 375, height: 667 });
    for (let load = 0; load < 3; load++) {
      await (load === 0 ? page.goto('dashboard.html') : page.reload());
      await expect(page.locator(NOTICE)).toBeVisible({ timeout: 15_000 });
      expect(new URL(page.url()).pathname).toBe('/tplan/dashboard.html');
    }
    await settle(page);
    expect(idp.navigations).toEqual([]);
  });

  test('Sign in from the notice is the only way to a login, and it returns to the page', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [], unauthorized: { first: Infinity, rejected: 0 } });
    await page.goto('dashboard.html');
    const notice = page.locator(NOTICE);
    await expect(notice).toBeVisible({ timeout: 15_000 });
    expect(idp.navigations).toEqual([]);

    const authorize = page.waitForRequest(isAuthorizeNavigation);
    await notice.getByRole('button', { name: 'Sign in' }).click();
    const authorizeUrl = new URL((await authorize).url());
    expect(new URL(authorizeUrl.searchParams.get('redirect_uri')!).pathname).toBe('/tplan/dashboard.html');
    expect(idp.navigations).toEqual(['auth']);
  });

  test('401 that a refresh fixes: the page loads, no notice, no redirect', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true });
    const unauthorized = { first: 1, rejected: 0 };
    const calls = await mockApi(page, { trips: [], unauthorized });
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('dashboard.html');
    // Signed in and loaded: at this width the account area lives in the bottom bar, not in the header (WP-18).
    await expect(page.locator('bottom-nav').getByRole('link', { name: 'Account' })).toBeVisible();
    await expect.poll(() => calls.length).toBeGreaterThanOrEqual(2);
    await settle(page);
    expect(calls[1]!.path).toBe(calls[0]!.path); // the rejected request was retried, once
    expect(calls.filter((c) => c.path === calls[0]!.path)).toHaveLength(2);

    expect(unauthorized.rejected).toBe(1);
    expect(idp.refreshRequests).toBeGreaterThanOrEqual(1);
    await expect(page.locator(NOTICE)).toHaveCount(0);
    expect(idp.navigations).toEqual([]);
    expect(new URL(page.url()).pathname).toBe('/tplan/dashboard.html');
  });

  test('Spanish browsers get the Spanish notice', async ({ browser }) => {
    const context = await browser.newContext({ locale: 'es-ES', storageState: { cookies: [], origins: [] } });
    await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
    const page = await context.newPage();
    try {
      await mockSessionIdp(context, { alive: true });
      await mockApi(page, { trips: [], unauthorized: { first: Infinity, rejected: 0 } });
      await page.goto('dashboard.html');
      await expect(page.locator(NOTICE)).toContainText('Tu sesión terminó. Iniciá sesión para continuar.', { timeout: 15_000 });
    } finally {
      await context.close();
    }
  });
});
