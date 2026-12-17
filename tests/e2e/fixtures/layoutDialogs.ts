import { expect, type Page, type Route } from '@playwright/test';
import { mockApi } from './mockApi';
import { mockAccountCredentials, mockAuthFlows, WEBAUTHN_SUPPORTED } from './mockAuthFlows';
import { mockKeycloakLoggedIn } from './mockKeycloak';
import { stubMapThirdParty, stubWidgetApis } from './mockThirdParty';
import { mockOpenMeteo } from './mockOpenMeteo';
import { city, day, routeTripList, trip } from './mockTripView';
import { openPlanner } from './aiPlannerHelpers';
import { askForChanges, openWithAgent } from './agentFake';
import type { LayoutTheme } from './layoutAssertions';

/**
 * The dialogs, sheets and confirmations ui-layout-lint.spec.ts opens through the real UI (a click on the real control, never a
 * test hook) with hermetic mocks, and measures at 390, 768, 1280 and 1920 px, light and dark (docs/practices/dialogs.md).
 * The fixtures carry no dates on purpose (ui-layout-review.md rule 9): the trips are cards whatever day the suite runs.
 */

export interface DialogCase {
  name: string;
  /** Opens the page and then the dialog through its real trigger; resolves when the dialog is visible. */
  open: (page: Page) => Promise<void>;
  /** Selector of the dialog panel that must be visible (the precondition: a drifting fixture fails loudly). */
  panel: string;
}

const SLUG = 'a1b2c3d4-1111-4222-8333-444455556666';

const SPRING = trip({ id: 41, name: 'Spring in Kyoto', description: null, start_date: null, end_date: null, is_public: false, public_slug: null }, [
  city({
    name: 'Kyoto', lat: 35.0116, lng: 135.7681, start: '2027-04-01', end: '2027-04-03',
    days: [day('2027-04-01', 'Thu 1', '#ff3b30', [
      { name: 'Fushimi Inari', lat: 34.9671, lng: 135.7727, notes: 'Go early' },
      { name: 'Nishiki Market', lat: 35.005, lng: 135.764 },
    ])],
  }),
]);

async function base(page: Page): Promise<void> {
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  await stubWidgetApis(page);
  await mockOpenMeteo(page);
}

/** The dashboard with one undated trip card; the calls the sheets make (PATCH, import, GET tree) are answered. */
async function dashboardWithCard(page: Page): Promise<void> {
  await base(page);
  await mockApi(page, { trips: [SPRING] });
  await routeTripList(page, [SPRING]);
  await page.route(/\/api\/trips\/import$/, async (route: Route) => {
    const body = route.request().postDataJSON() as { name: string };
    await route.fulfill({
      status: 201, contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { id: 99, user_id: 1, name: body.name, description: null, start_date: null, end_date: null, cover_image_url: null, is_public: false, public_slug: null, countries: [], counts: { destinations: 1, days: 1, activities: 2 } } }),
    });
  });
  await page.route(/\/api\/trips\/41$/, async (route: Route) => {
    const method = route.request().method();
    if (method === 'PATCH') {
      const payload = route.request().postDataJSON() as { is_public: boolean };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { id: 41, is_public: payload.is_public, public_slug: payload.is_public ? SLUG : null } }) });
    }
    if (method === 'DELETE') return route.fallback();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: SPRING }) });
  });
  await page.goto('dashboard.html');
  await expect(page.locator('#trips-grid .trip-card:not(.trip-card--skeleton)').first(), 'fixture drift: the undated trip must show as a card').toBeVisible();
}

const more = (page: Page) => page.locator('#trips-grid .trip-card:not(.trip-card--skeleton)').first().locator('.trip-card-more');

async function profile(page: Page, passkeys = 0): Promise<void> {
  await base(page);
  await page.addInitScript(WEBAUTHN_SUPPORTED);
  const ids = Array.from({ length: passkeys }, (_, i) => `pk-${i}`);
  await mockAccountCredentials(page, passkeys ? { passkeyIds: ids, passwords: 1 } : { passkeys: 0, passwords: 1 });
  await mockApi(page, passkeys ? { trips: [], passkeys: { ids } } : { trips: [] });
  await mockAuthFlows(page, { code: '123456' });
  await page.goto('profile.html');
  await expect(page.locator('#profile-email')).toHaveText('test@example.com');
}

export const DIALOGS: DialogCase[] = [
  {
    name: 'manage trip sheet',
    panel: '#manage-trip-sheet .jp-sheet__panel',
    open: async (page) => {
      await dashboardWithCard(page);
      await more(page).click();
      await expect(page.locator('#manage-trip-sheet .manage-action')).toHaveCount(4);
    },
  },
  {
    name: 'share sheet',
    panel: '#share-sheet .jp-sheet__panel',
    open: async (page) => {
      await dashboardWithCard(page);
      await more(page).click();
      await page.locator('#manage-share').click();
      await expect(page.locator('#share-sheet .share-option')).toHaveCount(3);
    },
  },
  {
    name: 'share sheet, turn the link on (confirmation)',
    panel: '#share-sheet .jp-sheet__panel',
    open: async (page) => {
      await dashboardWithCard(page);
      await more(page).click();
      await page.locator('#manage-share').click();
      await page.locator('#share-option-link').click();
      await expect(page.locator('#share-confirm')).toBeVisible();
    },
  },
  {
    name: 'share sheet, invite people',
    panel: '#share-sheet .jp-sheet__panel',
    open: async (page) => {
      await dashboardWithCard(page);
      await more(page).click();
      await page.locator('#manage-share').click();
      await page.locator('#share-option-invite').click();
      await expect(page.locator('#share-people #collab-form')).toBeVisible();
    },
  },
  {
    name: 'duplicate result',
    panel: '#manage-trip-sheet .jp-sheet__panel',
    open: async (page) => {
      await dashboardWithCard(page);
      await more(page).click();
      await page.locator('#manage-duplicate').click();
      await expect(page.locator('#manage-open-copy')).toBeVisible();
    },
  },
  {
    name: 'delete trip confirmation',
    panel: '[role="alertdialog"].jp-sheet__panel',
    open: async (page) => {
      await dashboardWithCard(page);
      await more(page).click();
      await page.locator('#manage-delete').click();
      await expect(page.locator('#delete-trip-cancel')).toBeVisible();
    },
  },
  {
    name: 'create trip',
    panel: '#create-trip-overlay .jp-sheet__panel',
    open: async (page) => {
      await base(page);
      await mockApi(page, { trips: [] });
      await page.goto('dashboard.html');
      await page.locator('#empty-state-create-btn').click();
      await expect(page.locator('#create-trip-form')).toBeVisible();
    },
  },
  {
    name: 'command palette (Ctrl+K)',
    panel: '.jp-palette-panel',
    open: async (page) => {
      await dashboardWithCard(page);
      await page.keyboard.press('Control+k');
      await expect(page.locator('.jp-palette__input')).toBeFocused();
      await expect(page.getByRole('option').first()).toBeVisible();
    },
  },
  {
    name: 'create trip with errors',
    panel: '#create-trip-overlay .jp-sheet__panel',
    open: async (page) => {
      await base(page);
      await mockApi(page, { trips: [] });
      await page.goto('dashboard.html');
      await page.locator('#empty-state-create-btn').click(); // no trips: the one create action is in the empty state
      await page.getByRole('button', { name: 'Pick dates' }).click();
      await page.locator('#trip-start').fill('20260-10-13');
      await page.locator('#create-trip-form [type="submit"]').click();
      await expect(page.locator('#trip-dest-error')).toBeVisible(); // REF-03: a blank name is asked for on the destination
    },
  },
  {
    name: 'passkey offer (new user)',
    panel: '.jp-sheet__panel',
    open: async (page) => {
      await base(page);
      await page.addInitScript(WEBAUTHN_SUPPORTED);
      await mockAccountCredentials(page, { passkeys: 0, passwords: 1 });
      await mockApi(page, { trips: [], me: { onboarding: { is_new: true } } });
      await mockAuthFlows(page);
      await page.goto('dashboard.html');
      await expect(page.getByRole('dialog')).toBeVisible();
    },
  },
  {
    name: 'verify e-mail code (inline banner)',
    panel: '.code-input-digit',
    open: async (page) => {
      const verification = { verified: false };
      await base(page);
      await page.addInitScript(WEBAUTHN_SUPPORTED);
      await mockAccountCredentials(page, { passkeys: 0, passwords: 1 });
      await mockApi(page, { trips: [], verification });
      await mockAuthFlows(page, { code: '123456', verification });
      await page.goto('dashboard.html');
      await expect(page.locator('.code-input-digit').first()).toBeVisible();
    },
  },
  {
    name: 'change password',
    panel: '.jp-sheet__panel',
    open: async (page) => {
      await profile(page);
      await page.locator('#btn-change-password').click();
      await expect(page.getByRole('dialog', { name: /change password|cambiar/i })).toBeVisible();
    },
  },
  {
    name: 'delete passkey confirmation',
    panel: '#passkey-delete-overlay .jp-sheet__panel',
    open: async (page) => {
      await profile(page, 2);
      await expect(page.locator('#passkey-list .passkey-item')).toHaveCount(2);
      await page.locator('#passkey-list [data-passkey-delete]').first().click();
      await expect(page.locator('#passkey-delete-cancel')).toBeVisible();
    },
  },
  {
    name: 'delete account confirmation',
    panel: '[role="alertdialog"].jp-sheet__panel',
    open: async (page) => {
      await profile(page, 1);
      await page.locator('#btn-delete-account').click();
      await expect(page.locator('#delete-account-cancel')).toBeVisible();
    },
  },
  {
    name: 'toast (password changed)',
    panel: '#toast-container .toast',
    open: async (page) => {
      await profile(page);
      await page.locator('#btn-change-password').click();
      await page.getByLabel('6-digit code').fill('123456');
      await page.getByLabel('New password', { exact: true }).fill('correct horse battery staple');
      await page.getByLabel('Confirm new password').fill('correct horse battery staple');
      await page.getByRole('button', { name: 'Change password' }).last().click();
      await expect(page.locator('#toast-container .toast')).toBeVisible();
    },
  },
  {
    // Round 3 item 2 (escrito, sin correr): the planner agent's review sheet with a proposal of two changes.
    name: 'ask AI (proposal)',
    panel: '.te-agent-sheet',
    open: async (page) => {
      await openWithAgent(page, true);
      await askForChanges(page);
    },
  },
  {
    name: 'plan with AI (setup step)',
    panel: '#ai-planner-overlay .modal',
    open: async (page) => { await openPlanner(page); },
  },
];

/** Sizes the window, applies the colour scheme and opens the dialog. The caller then resizes through the widths. */
export async function openDialogThemed(page: Page, dc: DialogCase, theme: LayoutTheme): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await dc.open(page);
  await expect(page.locator(dc.panel).first(), `fixture drift: ${dc.name} did not open`).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

export async function resizeTo(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: width >= 1280 ? 900 : width >= 768 ? 1024 : 844 });
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}
