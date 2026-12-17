import { test, expect } from '@playwright/test';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore, emptyTrip } from './fixtures/mockTripStore';
import { mockApi } from './fixtures/mockApi';
import { FAKE_INVITE_TOKEN, FAKE_JOIN_TOKENS } from './fixtures/collabRoutes';

/**
 * Invite links (docs/design/INVITATIONS.md, migration 0040): the owner copies a link with a role from the share step, and
 * whoever opens `dashboard.html?join=<token>` joins once signed in.
 *
 * ESCRITO, SIN CORRER: no browser on the machine where it was written. The owner's part needs a frontend built with the
 * switch ON (it is off by default), served by `vite preview`:
 *   cd frontend && VITE_FEATURE_INVITE_LINK=true CSP_ALLOW_MISSING_ORIGINS=true npx vite build && npx vite preview --port 5173
 *   cd tests && INVITE_LINK_BUILD=1 SKIP_REAL_AUTH=1 npx playwright test invite-link --project=chromium
 * The dashboard's part (joining) does not depend on the switch.
 */
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

test.describe('the owner copies an invite link', () => {
  test.fixme(process.env.INVITE_LINK_BUILD !== '1', 'needs a build with VITE_FEATURE_INVITE_LINK=true');

  test('pick a role, copy: the link is made with that role and its address reaches the clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    await mockTripStore(page, { trips: [emptyTrip()] });
    await page.goto('trip-edit.html?tripId=1#share');
    await expect(page.locator('#collab-links')).toBeVisible();
    await expect(page.locator('#collab-link-none')).toBeVisible();

    await page.locator('#collab-link-role').selectOption('editor');
    const made = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/trips/1/invite-links'));
    await page.locator('#collab-link-copy').click();
    expect((await made).postDataJSON()).toEqual({ role: 'editor' });
    await expect(page.locator('#collab-status')).toHaveText(/Link copied/);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(new RegExp(`/dashboard\\.html\\?join=${FAKE_INVITE_TOKEN}$`));
    // Square corners, like every control of the app.
    expect(await page.locator('#collab-link-copy').evaluate((el) => getComputedStyle(el).borderRadius)).toBe('0px');
  });
});

test.describe('opening an invite link', () => {
  test('signed in: the token leaves the address, the join is asked once, and the trip opens', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockApi(page);
    const joined = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/trips/invitations/link'));
    await page.goto(`dashboard.html?join=${'okay'.padEnd(43, 'A')}`);
    expect((await joined).postDataJSON()).toEqual({ token: 'okay'.padEnd(43, 'A') });
    await page.waitForURL(/trip\.html\?tripId=1$/);
  });

  for (const [reason, words] of [['expired', /has expired/], ['revoked', /was revoked/], ['used_up', /already used/], ['missing', /does not exist/]] as const) {
    test(`a link that ${reason === 'missing' ? 'does not exist' : `is ${reason}`} says so and stays on the dashboard`, async ({ page }) => {
      await mockKeycloakLoggedIn(page);
      await mockApi(page);
      await page.goto(`dashboard.html?join=${FAKE_JOIN_TOKENS[reason]}`);
      await expect(page.locator('.toast').filter({ hasText: words })).toBeVisible();
      expect(new URL(page.url()).searchParams.has('join')).toBe(false);
    });
  }

  test('signed out: the prompt says why to sign in, and the address no longer carries the token', async ({ page }) => {
    await mockKeycloakLoggedOut(page);
    await mockApi(page);
    await page.goto(`dashboard.html?join=${'okay'.padEnd(43, 'A')}`);
    await expect(page.locator('#join-invite-note')).toHaveText('You were invited to a trip. Sign in or create your account to join.');
    expect(new URL(page.url()).searchParams.has('join')).toBe(false);
    expect(await page.evaluate(() => sessionStorage.getItem('tplan.pendingJoin'))).toContain('okay');
  });
});
