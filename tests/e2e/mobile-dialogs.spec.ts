import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { mockAccountCredentials, mockAuthFlows } from './fixtures/mockAuthFlows';
import { stubMapThirdParty } from './fixtures/mockThirdParty';

/**
 * Wave 3, package O: the dialogs that used to be hand-built cards are Sheets (native <dialog>) now. On a phone they
 * are bottom sheets whose actions stay reachable, destructive ones are alertdialogs that start on the safe option,
 * and nothing is dismissed by a stray tap beside them. Hermetic: fake Keycloak and fake API.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-dialogs --project=mobile
 */

test.use({ storageState: { cookies: [], origins: [] } });

async function box(page: Page, selector: string) {
  const b = await page.locator(selector).boundingBox();
  expect(b, `${selector} has a box`).not.toBeNull();
  return b!;
}

test.describe('create-trip dialog on a phone', () => {
  test.beforeEach(async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [] });
    await stubMapThirdParty(page);
    await page.goto('dashboard.html');
    await expect(page.locator('#empty-state-create-btn')).toBeVisible();
  });

  test('is a bottom sheet with a reachable submit and phone-friendly field attributes', async ({ page }) => {
    await page.locator('#empty-state-create-btn').tap();
    const dialog = page.getByRole('dialog', { name: /new trip|nuevo viaje/i });
    await expect(dialog).toBeVisible();
    const vp = page.viewportSize()!;
    const sheet = (await dialog.boundingBox())!;
    expect(sheet.x).toBeGreaterThanOrEqual(0);
    expect(sheet.x + sheet.width).toBeLessThanOrEqual(vp.width + 1);
    expect(sheet.y + sheet.height).toBeGreaterThan(vp.height - 2); // anchored to the bottom edge

    await expect(page.locator('#trip-name')).toHaveAttribute('enterkeyhint', 'next');
    await expect(page.locator('#trip-name')).toHaveAttribute('autocapitalize', 'sentences');
    await expect(page.locator('#trip-description')).toHaveAttribute('autocapitalize', 'sentences');

    const submit = page.locator('#create-trip-form [type="submit"]');
    await expect(submit).toBeInViewport();
    expect((await submit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await box(page, '#create-trip-cancel')).height).toBeGreaterThanOrEqual(44);
  });

  test('the page behind does not scroll sideways and a tap on the backdrop closes it, Escape too', async ({ page }) => {
    await page.locator('#empty-state-create-btn').tap();
    await expect(page.locator('#create-trip-overlay')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('#create-trip-overlay')).toBeHidden();
    await expect(page.locator('#empty-state-create-btn')).toBeFocused();

    await page.locator('#empty-state-create-btn').tap();
    await expect(page.locator('#create-trip-overlay')).toBeVisible();
    await page.locator('#create-trip-overlay').tap({ position: { x: 4, y: 4 } }); // above the sheet
    await expect(page.locator('#create-trip-overlay')).toBeHidden();
  });

  test('the form content goes back where it was, so it opens again with its listeners', async ({ page }) => {
    for (let i = 0; i < 2; i++) {
      await page.locator('#empty-state-create-btn').tap();
      await expect(page.locator('#trip-dest')).toBeFocused(); // REF-03: the destination is the first field
      await page.locator('#create-trip-form [type="submit"]').tap(); // empty destination and name: the page's own validation answers
      await expect(page.locator('#trip-dest-error')).toBeVisible();
      await page.locator('#create-trip-cancel').tap();
      await expect(page.locator('#create-trip-overlay')).toBeHidden();
    }
  });
});

test.describe('delete-passkey dialog on a phone', () => {
  test('is an alertdialog that starts on Cancel and ignores a tap beside it', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockAccountCredentials(page, { passkeyIds: ['pk-a', 'pk-b'], passwords: 1 });
    await mockApi(page, { passkeys: { ids: ['pk-a', 'pk-b'] } });
    await mockAuthFlows(page, {});
    await page.goto('profile.html');
    await expect(page.locator('#passkey-list .passkey-item')).toHaveCount(2);

    const trigger = page.locator('#passkey-list [data-passkey-delete]').first();
    await trigger.tap();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(page.locator('#passkey-delete-cancel')).toBeFocused();
    expect((await box(page, '#passkey-delete-confirm')).height).toBeGreaterThanOrEqual(44);

    await page.locator('#passkey-delete-overlay').tap({ position: { x: 4, y: 4 } });
    await expect(dialog).toBeVisible(); // a destructive question is not dismissed by a stray tap

    await page.locator('#passkey-delete-cancel').tap();
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
});

test.describe('delete-account dialog on a phone', () => {
  test('is an alertdialog, starts on Cancel and keeps Continue reachable', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockAccountCredentials(page, { passkeyIds: ['pk-a'], passwords: 1 });
    await mockApi(page, {});
    await mockAuthFlows(page, {});
    await page.goto('profile.html');
    await expect(page.locator('#btn-delete-account')).toBeVisible();
    await page.locator('#btn-delete-account').tap();
    const dialog = page.getByRole('alertdialog', { name: 'Delete your account?' });
    await expect(dialog).toBeVisible();
    await expect(page.locator('#delete-account-cancel')).toBeFocused();
    await expect(page.locator('#delete-account-continue')).toBeInViewport();
    expect((await box(page, '#delete-account-continue')).height).toBeGreaterThanOrEqual(44);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });
});
