import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore, emptyTrip, type TripStore } from './fixtures/mockTripStore';

/**
 * FP-01 / UX-12 (audit 2026-12-12): the editor's changes are kept on the device (IndexedDB, database `tplan-editor-outbox`)
 * until the server has them. An edit made offline survives the tab closing; when the trip is opened again online the change
 * is sent with the If-Match it was made with, and the page says so. If somebody else saved the trip in between, the send
 * gets 409 and the page shows a conflict, never an overwrite.
 *
 * Offline = `context.setOffline`. The tab is closed without its unload prompt (the queue's retry timers die with it) and a
 * new tab of the same context opens the trip again: the IndexedDB database is the only thing that carries the change.
 * Never waitForTimeout: every wait is on a state the page reaches.
 *
 *   npm run build --workspace=frontend && npm run preview --workspace=frontend
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test editor-offline-outbox
 *
 * Status: written, not run (no browser in the environment where it was written).
 */

test.use({ storageState: { cookies: [], origins: [] }, timezoneId: 'UTC' });

const EDIT_URL = 'trip-edit.html?tripId=1#trip';

async function openEditor(context: BrowserContext, trip: Record<string, unknown>): Promise<{ page: Page; store: TripStore }> {
  const page = await context.newPage();
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  const store = await mockTripStore(page, { trips: [trip] });
  await page.goto(EDIT_URL);
  await expect(page.locator('#trip-name')).toBeVisible({ timeout: 15_000 });
  return { page, store };
}

/** How many changes the outbox database holds, read the way another page of the app would. */
async function storedCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const req = indexedDB.open('tplan-editor-outbox');
        req.onerror = () => resolve(-1);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('entries')) { db.close(); return resolve(0); }
          const count = db.transaction('entries').objectStore('entries').count();
          count.onsuccess = () => { db.close(); resolve(count.result); };
          count.onerror = () => { db.close(); resolve(-1); };
        };
      }),
  );
}

/** Rename the trip while offline, see it kept on the device, and close the tab. */
async function renameOfflineAndClose(context: BrowserContext, name: string): Promise<void> {
  const { page, store } = await openEditor(context, emptyTrip({ version: 1 }));
  await context.setOffline(true);
  await page.locator('#trip-name').fill(name);
  await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'offline');
  await expect(page.locator('#te-banners .te-banner--offline')).toContainText('saved on this device');
  await expect.poll(() => storedCount(page)).toBe(1);
  expect(store.writes('PATCH')).toHaveLength(0);
  await page.close({ runBeforeUnload: false });
  await context.setOffline(false);
}

test('an edit made offline survives closing the tab and reaches the server when the trip is opened again', async ({ context }) => {
  await renameOfflineAndClose(context, 'Japan 2027');

  const { page, store } = await openEditor(context, emptyTrip({ version: 1 }));
  await expect(page.locator('#te-recovered-banner')).toContainText('Recovered 1 change made on this device');
  await expect.poll(() => store.writes('PATCH').length).toBe(1);
  expect(store.writes('PATCH')[0]!.body).toMatchObject({ name: 'Japan 2027' });
  expect(store.trips[0]!['name']).toBe('Japan 2027');
  await expect(page.locator('#trip-name')).toHaveValue('Japan 2027');
  await expect(page.locator('#te-recovered-banner')).toBeEmpty();
  await expect.poll(() => storedCount(page)).toBe(0);
  expect(store.violations).toEqual([]);
});

test('a kept edit whose trip was saved by somebody else in between is a visible conflict, not an overwrite', async ({ context }) => {
  await renameOfflineAndClose(context, 'Japan 2027');

  // Somebody else renamed the trip meanwhile: the server is at version 2.
  const { page, store } = await openEditor(context, emptyTrip({ version: 2, name: 'Japan (theirs)' }));
  const conflict = page.locator('#te-banners .te-banner[data-conflict="true"]');
  await expect(conflict).toContainText('Someone else changed this in the meantime');
  await expect(conflict.locator('#save-reload')).toBeVisible();
  expect(store.trips[0]!['name']).toBe('Japan (theirs)');
});
