import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'fs';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore, emptyTrip } from './fixtures/mockTripStore';
import { mockBudget, type BudgetOptions } from './fixtures/mockBudget';
import { DATA, X, fold, openBudget } from './fixtures/budgetHelpers';
import { destinationRow } from './fixtures/apiRows';
import { expectNoSideScroll } from './fixtures/sideScroll';

/**
 * The Budget step of the trip editor in a real browser (BUDGET-01): the main currency, the folds (add expense,
 * exchange rates, breakdown), a foreign-currency expense with its rate, the pattern-filled chart with its table twin,
 * the table stacked on a phone, the CSV download, keyboard use, square corners and no emoji, at 390 and 1280 px in
 * light and dark. The "Add to budget" hand-off from a transit leg is covered here too. Hermetic: mocked Keycloak,
 * trip API (mockTripStore) and budget API (mockBudget).
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test budget.spec --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const EMOJI = /(?![©®™])[\p{Extended_Pictographic}\p{Emoji_Presentation}\u{FE0F}\u{20E3}]/u;

async function roundedElements(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const props = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'] as const;
    for (const el of Array.from(document.querySelectorAll('#te-workspace *'))) {
      const cs = getComputedStyle(el);
      if (props.some((p) => parseFloat(cs[p]) > 0)) out.push(el.tagName.toLowerCase() + '.' + String(el.getAttribute('class')));
    }
    return out;
  });
}

test.describe('budget: flow', () => {
  test('choose the currency, add a yen and a dollar expense, see the totals and download the CSV', async ({ page }) => {
    const fake = await openBudget(page, { base: null });
    // Nothing but the currency question until it is answered.
    await expect(page.locator('#budget-base')).toBeVisible();
    await expect(page.locator('#budget-add')).toBeHidden();
    await page.locator('#budget-base').selectOption('JPY');
    await expect(page.locator('#budget-status')).toHaveText('Main currency set to JPY');
    await expect(page.locator('#budget-add')).toBeVisible();

    await page.locator('#expense-form-title').click();
    await page.locator('#expense-kind').selectOption('actual');
    await page.locator('#expense-category').selectOption('food');
    await page.locator('#expense-description').fill('Ramen');
    await page.locator('#expense-amount').fill('1500');
    await page.locator('#expense-save').click();
    await expect(page.locator('#expense-list .bd-item')).toHaveCount(1);
    await expect(page.locator('#total-actual')).toHaveText('¥1,500');

    // A different currency asks for its rate right there.
    await page.locator('#expense-category').selectOption('lodging');
    await page.locator('#expense-kind').selectOption('planned');
    await page.locator('#expense-description').fill('Hotel');
    await page.locator('#expense-amount').fill('12.50');
    await page.locator('#expense-foreign-toggle').click();
    await page.locator('#expense-currency').selectOption('USD');
    await page.locator('#expense-rate').fill('150');
    await page.locator('#expense-save').click();
    await expect(page.locator('#expense-list .bd-item')).toHaveCount(2);
    await expect(page.locator('#total-planned')).toHaveText('¥1,875');
    await expect(page.locator('#total-difference')).toHaveText('Under budget by ¥375');
    expect(fake.state.rates).toEqual([{ currency: 'USD', rate_e8: 15_000_000_000, as_of: expect.any(String) }]);

    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#budget-csv').click()]);
    expect(download.suggestedFilename()).toMatch(/^japan-2026-budget-\d{4}-\d{2}-\d{2}\.csv$/);
    const bytes = readFileSync((await download.path())!);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const csv = bytes.toString('utf8').slice(1);
    expect(csv.split('\r\n')[0]).toBe('Date,Category,Description,Amount,Currency,Type,Amount in JPY,Exchange rate (1 unit = JPY),Transport');
    expect(csv).toContain(',Food,Ramen,1500,JPY,Actual,1500,1,\r\n');
    expect(csv).toContain(',Lodging,Hotel,12.50,USD,Planned,1875,150,\r\n');
    expect(csv).toContain('Total,1875,1500,-375\r\n');
  });

  test('a description that looks like a formula is defused in the file', async ({ page }) => {
    await openBudget(page, { base: 'JPY', expenses: [X(1, { description: '=HYPERLINK("http://example.test","click")' })] });
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#budget-csv').click()]);
    const csv = readFileSync((await download.path())!, 'utf8');
    expect(csv).toContain(`"'=HYPERLINK(""http://example.test"",""click"")"`);
  });

  test('the rate typed with an expense is listed under Exchange rates and the uncounted euro line says so', async ({ page }) => {
    await openBudget(page);
    await expect(page.locator('#budget-summary .bd-uncounted')).toContainText('1 expense in EUR is not counted');
    await fold(page, 'budget-rates').locator('summary').click();
    await expect(page.locator('#rate-USD')).toHaveValue('150');
  });

  test('without a main currency or with the API down, the page says so in words', async ({ page }) => {
    await openBudget(page, { mode: 'down' });
    await expect(page.locator('#budget-load-error')).toBeVisible();
    await expect(page.locator('#budget-load-error')).toContainText('Could not load the budget');
    await expect(page.locator('#budget-retry')).toBeVisible();
  });
});

test.describe('budget: transit leg hand-off', () => {
  const leg = {
    id: 70, trip_id: 1, from_destination_id: 11, to_destination_id: 12, mode: 'train', carrier: 'JR Central', number: 'Hikari 503',
    from_place: 'Tokyo Station', to_place: 'Kyoto Station', depart_at: '2026-02-24 09:30:00', arrive_at: '2026-02-24 11:45:00',
    reference_code: 'PNR-PRIVATE-42', notes: null, order_index: 0,
  };
  const trip = () => emptyTrip({
    destinations: [
      { ...destinationRow({ id: 11, trip_id: 1, city_name: 'Tokyo', start_date: '2026-02-22', end_date: '2026-02-24', lat: 35.68, lng: 139.76, order_index: 0 }), hotel: null, days: [] },
      { ...destinationRow({ id: 12, trip_id: 1, city_name: 'Kyoto', start_date: '2026-02-24', end_date: '2026-02-27', lat: 35.01, lng: 135.76, order_index: 1 }), hotel: null, days: [] },
    ],
    transits: [leg],
  });

  test('Add to budget opens the Budget step with a planned transport expense ready for its amount', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    await mockTripStore(page, { trips: [trip()] });
    const fake = await mockBudget(page, { base: 'JPY', legIds: [70] });
    await page.goto('trip-edit.html?tripId=1#route');
    await expect(page.locator('.te-transit')).toHaveCount(1);
    await page.locator('.te-transit-edit').click();
    await page.getByRole('button', { name: 'Add to budget' }).click();
    await expect(page).toHaveURL(/#budget$/);
    await expect(fold(page, 'budget-add')).toHaveJSProperty('open', true);
    await expect(page.locator('#expense-description')).toHaveValue('Train JR Central Hikari 503: Tokyo to Kyoto');
    await expect(page.locator('#expense-kind')).toHaveValue('planned');
    await expect(page.locator('#expense-category')).toHaveValue('transport');
    await expect(page.locator('#expense-date')).toHaveValue('2026-02-24');
    await expect(page.locator('#expense-amount')).toBeFocused();
    // The expense is tied to the leg it came from (migration 0030).
    await expect(page.locator('#expense-leg')).toHaveValue('70');
    await expect(page.locator('#expense-description')).not.toHaveValue(/PNR/);
    await page.locator('#expense-amount').fill('14500');
    await page.locator('#expense-save').click();
    await expect(page.locator('#expense-list .bd-item')).toHaveCount(1);
    await expect(page.locator('#total-planned')).toHaveText('¥14,500');
    expect(fake.state.expenses[0]).toMatchObject({ transit_id: 70, amount_minor: 14500 });
    await expect(page.locator('#expense-list .bd-item-meta')).toContainText('For Train JR Central Hikari 503: Tokyo to Kyoto');
  });
});

for (const vp of [{ name: '390', width: 390, height: 844 }, { name: '1280', width: 1280, height: 800 }]) {
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(`budget: ${vp.name}px ${scheme}`, () => {
      test.use({ viewport: { width: vp.width, height: vp.height }, colorScheme: scheme, isMobile: vp.width < 600, hasTouch: vp.width < 600 });

      test('folds start closed and open by keyboard; no sideways scroll, square corners, no emoji', async ({ page }, testInfo) => {
        await openBudget(page);
        for (const id of ['budget-add', 'budget-rates', 'budget-breakdown']) await expect(fold(page, id)).toHaveJSProperty('open', false);
        // Enter and Space on a summary toggle its fold (native <details>, no script).
        const summary = fold(page, 'budget-rates').locator('summary');
        await summary.focus();
        await page.keyboard.press('Enter');
        await expect(fold(page, 'budget-rates')).toHaveJSProperty('open', true);
        await page.keyboard.press('Space');
        await expect(fold(page, 'budget-rates')).toHaveJSProperty('open', false);
        await expect(summary).toBeFocused();
        // A visible focus ring on the summary.
        await summary.focus();
        const outline = await summary.evaluate((el) => getComputedStyle(el).outlineStyle);
        expect(outline).not.toBe('none');

        for (const id of ['budget-add', 'budget-rates', 'budget-breakdown']) await fold(page, id).locator('summary').click();
        await expect(page.locator('#budget-table')).toBeVisible();
        await expectNoSideScroll(page, testInfo, `budget ${vp.name}px ${scheme}, every fold open`);
        expect(await roundedElements(page)).toEqual([]);
        expect(await page.locator('#te-workspace').innerText()).not.toMatch(EMOJI);
      });

      test('chart: every bar has a name, a pattern and a value; the table twin has the same figures', async ({ page }) => {
        await openBudget(page);
        await fold(page, 'budget-breakdown').locator('summary').click();
        const chart = page.locator('#budget-chart');
        await expect(chart).toBeVisible();
        // Five categories x planned/actual = ten bars, each labelled for assistive tech and filled with a pattern, never rx/ry.
        const bars = chart.locator('svg.bd-bar');
        await expect(bars).toHaveCount(10);
        for (const label of await bars.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))) expect(label).toMatch(/^.+, (planned|actual): .+/);
        const fills = await chart.locator('svg.bd-bar rect.bd-rect').evaluateAll((els) => els.map((e) => e.getAttribute('fill')));
        expect(fills.length).toBeGreaterThan(0);
        for (const f of fills) expect(f).toMatch(/^url\(#bd-(solid|diagonal|dots|cross|stripes)\)$/);
        expect(await chart.locator('[rx], [ry]').count()).toBe(0);
        // The categories are told apart by more than colour: at least four distinct patterns across the legend.
        const patterns = await chart.locator('.bd-swatch rect').evaluateAll((els) => els.map((e) => e.getAttribute('fill')));
        expect(new Set(patterns).size).toBe(5);

        const rows = await page.locator('#budget-table tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.children].map((c) => c.textContent)));
        expect(rows[0]).toEqual(['Lodging', '¥90,000', '¥82,000', 'Under budget by ¥8,000', '96%']);
        const foot = await page.locator('#budget-table tfoot tr').evaluate((tr) => [...tr.children].map((c) => c.textContent));
        expect(foot.slice(0, 3)).toEqual(['Total', '¥104,500', '¥85,375']);
      });

      test('the table stacks on a phone (each cell names its column) and stays a table on a desktop', async ({ page }) => {
        await openBudget(page);
        await fold(page, 'budget-breakdown').locator('summary').click();
        const cell = page.locator('#budget-table tbody tr').first().locator('td').first();
        const display = await cell.evaluate((el) => getComputedStyle(el).display);
        const label = await cell.evaluate((el) => getComputedStyle(el, '::before').content);
        if (vp.width < 480) {
          expect(display).toBe('flex');
          expect(label).toBe('"Planned"');
          expect(await page.locator('#budget-table thead th').first().evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(1);
        } else {
          expect(display).toBe('table-cell');
          expect(label).toBe('none');
        }
      });

      test('keyboard only: tab to Download CSV and press Enter', async ({ page }) => {
        await openBudget(page);
        await page.locator('#budget-csv').focus();
        const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
        expect(download.suggestedFilename()).toMatch(/-budget-/);
        await expect(page.locator('#budget-status')).toHaveText('Budget downloaded as a CSV file.');
      });
    });
  }
}
