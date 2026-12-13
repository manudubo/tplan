import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockSessionIdp } from './fixtures/mockSessionIdp';

/**
 * @qa-noauth: a failed account load never starts a login, even on a device that has never
 * seen the passkey campaign (docs/design/SESSION-MANAGEMENT.md, "no automatic Keycloak
 * navigation after a failed account load").
 *
 * session-401.spec.ts sets the `pnk_<sub>` cookie, which switches the passkey campaign off. This
 * spec leaves it out, so the device is "new": the old dashboard swallowed the failed
 * GET /users/me, ran the campaign and sent the browser to Keycloak's passkey registration.
 *
 *   VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 \
 *   VITE_KEYCLOAK_REALM=japan-trip VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend npm run build
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test session-401-new-device --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const NOTICE = '#session-ended-notice';

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function hasPasskeyCookie(page: Page): Promise<boolean> {
  return page.evaluate(() => document.cookie.includes('pnk_'));
}

test.describe('@qa-noauth persistent 401 on a new device', () => {
  test('401 on /users/me and /trips: notice, no Keycloak navigation, no campaign cookie', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true });
    const unauthorized = { first: Infinity, rejected: 0 };
    const calls = await mockApi(page, { trips: [], unauthorized });
    const visited: string[] = [];
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) visited.push(new URL(f.url()).pathname);
    });

    await page.goto('dashboard.html');
    const notice = page.locator(NOTICE);
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText('Your session ended. Sign in to continue.');

    await settle(page);
    expect(calls.some((c) => c.path === '/users/me')).toBe(true);
    expect(calls.some((c) => c.path === '/trips')).toBe(true);
    expect(idp.navigations).toEqual([]);
    expect(visited).toEqual(['/tplan/dashboard.html']);
    expect(new URL(page.url()).pathname).toBe('/tplan/dashboard.html');
    expect(await hasPasskeyCookie(page)).toBe(false);
  });

  test('a healthy session on a new device still gets the passkey campaign (unchanged)', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [] });
    await page.goto('dashboard.html');
    await expect.poll(() => idp.navigations).toContain('auth');
  });
});
