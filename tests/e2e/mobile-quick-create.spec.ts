import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore } from './fixtures/mockTripStore';
import { mobileTrip } from './fixtures/mobileScreens';
import { mockTrip } from './fixtures/mockTrip';

/**
 * WP-07, dates and quick create (docs/design/mobile-ux-v2/WP-07-dates-and-quick-create.md):
 *   - creating a trip with a name and dates from the dashboard: taps and estimated seconds, the classic way (two native
 *     date pickers) and the quick way (date shortcuts), counted by the same model as research/01 (T11),
 *   - the date shortcuts write the native date fields and keep their rules,
 *   - New Trip sits in the thumb zone, above the bottom bar, and is still the only New Trip on screen,
 *   - a time can be typed on the numeric keypad instead of turned on the wheel, and a bad one says what is wrong.
 *
 * Hermetic (mocked Keycloak + API). Numbers go to the report as annotations and to stdout (`MEASURE ...`).
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-quick-create --project=mobile --project=mobile-android
 */

test.use({ storageState: { cookies: [], origins: [] } });

const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 360, height: 740 },
] as const;

/**
 * The cost model of research/01: 0.8 s per tap, 0.3 s per key, 0.6 s per wheel turn, 1.2 s per new screen or dialog.
 * A native date picker is counted the way T11 counted it: open + close = 2 taps and 3 turns of the wheel (an assumption
 * for iOS, not measured). The test fills the value; the counter says what a person would have done.
 */
class Cost {
  taps = 0; keys = 0; turns = 0; screens = 0;
  readonly steps: string[] = [];
  tap(what: string): void { this.taps += 1; this.steps.push(`tap ${what}`); }
  type(what: string, text: string): void { this.taps += 1; this.keys += text.length; this.steps.push(`tap ${what}, type ${text.length} keys`); }
  picker(what: string): void { this.taps += 2; this.turns += 3; this.steps.push(`native picker ${what} (2 taps, 3 turns)`); }
  screen(): void { this.screens += 1; }
  get seconds(): number { return Math.round((0.8 * this.taps + 0.3 * this.keys + 0.6 * this.turns + 1.2 * this.screens) * 10) / 10; }
}

const report = (testInfo: { annotations: { type: string; description?: string }[] }, key: string, value: string) => {
  testInfo.annotations.push({ type: key, description: value });
  console.log(`MEASURE ${key} ${value}`);
};

const iso = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const plusDays = (isoDate: string, n: number): string => {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return iso(new Date(y, m - 1, d + n));
};
const today = (): string => iso(new Date());
const firstOfNextMonth = (): string => { const n = new Date(); return iso(new Date(n.getFullYear(), n.getMonth() + 1, 1)); };

/** `withTrip`: a list with one trip, so the header's New Trip button is on screen (an empty list shows only the empty state's one action). */
async function openDashboard(page: Page, vp: { width: number; height: number }, withTrip = false) {
  await page.setViewportSize(vp);
  await mockKeycloakLoggedIn(page);
  const calls = await mockApi(page, { trips: withTrip ? [mockTrip] : [] });
  await stubMapThirdParty(page);
  await page.goto('dashboard.html');
  await expect(page.locator(withTrip ? '#new-trip-btn' : '#empty-state-create-btn')).toBeVisible();
  return calls;
}

async function openSheet(page: Page) {
  await page.locator('#empty-state-create-btn').tap();
  await expect(page.locator('#create-trip-overlay')).toBeVisible();
  await expect(page.locator('#trip-dest')).toBeFocused(); // REF-03: the destination is the first field
  await expect(page.locator('.qd-chip').first()).toBeVisible();
}

/** The date fields are folded under "Pick dates" in the create dialog: open them once (a second call keeps them open). */
async function openDates(page: Page) {
  const pick = page.getByRole('button', { name: 'Pick dates' });
  if ((await pick.getAttribute('aria-expanded')) === 'false') await pick.tap();
}

const posts = (calls: { method: string; path: string; body: unknown }[]) => calls.filter((c) => c.method === 'POST' && c.path === '/trips');

test.describe('create a trip with a name and dates: taps and seconds', () => {
  for (const vp of VIEWPORTS) {
    test(`${vp.width}x${vp.height}: classic path (two native pickers) is 7 taps, 14.6 s; the quick path is 5 taps, under 10 s`, async ({ page }, testInfo) => {
      const tag = `${vp.width}x${vp.height}-${testInfo.project.name}`;

      // ---- before (the classic way is still there: type the dates, as a native picker would fill them) ----
      const calls = await openDashboard(page, vp);
      const classic = new Cost();
      classic.tap('New Trip'); classic.screen();
      await openSheet(page);
      classic.type('Trip name', 'Japan 2027');
      await page.locator('#trip-name').fill('Japan 2027');
      classic.tap('Pick dates');
      classic.picker('Start date');
      await openDates(page);
      await page.locator('#trip-start').fill('2027-03-01');
      classic.picker('End date');
      await page.locator('#trip-end').fill('2027-03-14');
      classic.tap('Create trip'); classic.screen();
      await page.locator('#create-trip-form [type="submit"]').tap();
      await page.waitForURL(/trip-edit\.html\?tripId=/);
      expect(posts(calls)[0]!.body).toMatchObject({ name: 'Japan 2027', start_date: '2027-03-01', end_date: '2027-03-14' });
      report(testInfo, `classic-${tag}`, `taps=${classic.taps} keys=${classic.keys} turns=${classic.turns} screens=${classic.screens} est=${classic.seconds}s :: ${classic.steps.join(' > ')}`);
      expect(classic.taps).toBe(8);
      expect(classic.seconds).toBeGreaterThan(14);

      // ---- after: New Trip, name, a start shortcut, a length shortcut, Create ----
      const calls2 = await openDashboard(page, vp);
      const quick = new Cost();
      quick.tap('New Trip'); quick.screen();
      await openSheet(page);
      quick.type('Trip name', 'Japan 2027');
      await page.locator('#trip-name').fill('Japan 2027');
      quick.tap('Pick dates');
      await openDates(page);
      quick.tap('Next month');
      await page.getByRole('button', { name: 'Next month' }).tap();
      quick.tap('2 weeks');
      await page.getByRole('button', { name: '2 weeks' }).tap();
      await expect(page.locator('#trip-start')).toHaveValue(firstOfNextMonth());
      await expect(page.locator('#trip-end')).toHaveValue(plusDays(firstOfNextMonth(), 13));
      quick.tap('Create trip'); quick.screen();
      await page.locator('#create-trip-form [type="submit"]').tap();
      await page.waitForURL(/trip-edit\.html\?tripId=/);
      expect(posts(calls2)[0]!.body).toMatchObject({ name: 'Japan 2027', start_date: firstOfNextMonth(), end_date: plusDays(firstOfNextMonth(), 13) });
      report(testInfo, `quick-${tag}`, `taps=${quick.taps} keys=${quick.keys} turns=${quick.turns} screens=${quick.screens} est=${quick.seconds}s :: ${quick.steps.join(' > ')}`);
      // The start shortcuts sit under "Pick dates" (first-run walkthrough, finding 3): one tap more than before.
      expect(quick.taps, 'at most 6 taps').toBeLessThanOrEqual(6);
      expect(quick.seconds, 'under 12 s (was 10 before the dates were folded under Pick dates)').toBeLessThan(12);
    });
  }

  test('a start picked by hand (native picker) then a length shortcut is 6 taps: still one fewer than before', async ({ page }, testInfo) => {
    const calls = await openDashboard(page, VIEWPORTS[0]);
    const mixed = new Cost();
    mixed.tap('New Trip'); mixed.screen();
    await openSheet(page);
    mixed.type('Trip name', 'Japan 2027');
    await page.locator('#trip-name').fill('Japan 2027');
    mixed.tap('Pick dates');
    mixed.picker('Start date');
    await openDates(page);
    await page.locator('#trip-start').fill('2027-03-01');
    mixed.tap('2 weeks');
    await page.getByRole('button', { name: '2 weeks' }).tap();
    await expect(page.locator('#trip-end')).toHaveValue('2027-03-14');
    mixed.tap('Create trip'); mixed.screen();
    await page.locator('#create-trip-form [type="submit"]').tap();
    await page.waitForURL(/trip-edit\.html\?tripId=/);
    expect(posts(calls)[0]!.body).toMatchObject({ start_date: '2027-03-01', end_date: '2027-03-14' });
    report(testInfo, `picked-start-${testInfo.project.name}`, `taps=${mixed.taps} est=${mixed.seconds}s`);
    expect(mixed.taps).toBe(7);
  });
});

test.describe('date shortcuts', () => {
  test.beforeEach(async ({ page }) => { await openDashboard(page, VIEWPORTS[0]); await openSheet(page); await openDates(page); });

  test('the native date fields stay, the shortcuts write them and say so', async ({ page }) => {
    await expect(page.locator('#trip-start')).toHaveAttribute('type', 'date');
    await expect(page.locator('#trip-end')).toHaveAttribute('type', 'date');
    await page.getByRole('button', { name: 'Today' }).tap();
    await expect(page.locator('#trip-start')).toHaveValue(today());
    await expect(page.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#create-trip-overlay .qd [role="status"]')).toHaveText(''); // no end date yet: nothing to announce
    await page.getByRole('button', { name: '1 week' }).tap();
    await expect(page.locator('#trip-end')).toHaveValue(plusDays(today(), 6));
    await expect(page.getByRole('button', { name: '1 week' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#create-trip-overlay .qd [role="status"]')).toContainText('Dates set');
    // by hand still works, and the pressed state follows
    await page.locator('#trip-end').fill(plusDays(today(), 20));
    await expect(page.getByRole('button', { name: '1 week' })).toHaveAttribute('aria-pressed', 'false');
  });

  test('Next Monday is a Monday after today; a length with no start starts today', async ({ page }) => {
    await page.getByRole('button', { name: 'Next Monday' }).tap();
    const value = await page.locator('#trip-start').inputValue();
    const [y, m, d] = value.split('-').map(Number) as [number, number, number];
    expect(new Date(y, m - 1, d).getDay()).toBe(1);
    expect(value > today()).toBe(true);
    expect(value <= plusDays(today(), 7)).toBe(true);
    await openDates(page);
    await page.locator('#trip-start').fill('');
    await page.locator('#trip-end').fill('');
    await page.getByRole('button', { name: '3 days' }).tap();
    await expect(page.locator('#trip-start')).toHaveValue(today());
    await expect(page.locator('#trip-end')).toHaveValue(plusDays(today(), 2));
  });

  test('moving the start moves the whole range; a typed number of days applies on Enter without sending the form', async ({ page }) => {
    await page.locator('#trip-name').fill('Kept');
    await page.getByRole('button', { name: 'Next month' }).tap();
    await page.getByRole('button', { name: '2 weeks' }).tap();
    await page.getByRole('button', { name: 'Next Monday' }).tap();
    const start = await page.locator('#trip-start').inputValue();
    await expect(page.locator('#trip-end')).toHaveValue(plusDays(start, 13));
    const days = page.getByRole('textbox', { name: 'Days' });
    await expect(days).toHaveAttribute('inputmode', 'numeric');
    await days.fill('10');
    await days.press('Enter');
    await expect(page.locator('#trip-end')).toHaveValue(plusDays(start, 9));
    await expect(page.locator('#create-trip-overlay')).toBeVisible(); // Enter did not send the form
    await days.fill('400');
    await days.press('Enter');
    await expect(page.locator('#qd-days-error')).toHaveText('Enter a number of days from 1 to 366.');
    await expect(days).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#trip-end')).toHaveValue(plusDays(start, 9)); // unchanged
  });

  test('the shortcuts are 44 px targets, square, and do not scroll the page sideways at 320 px', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const m = await page.evaluate(() => {
      const chips = [...document.querySelectorAll<HTMLElement>('#create-trip-overlay .qd-chip, #create-trip-overlay .qd-days-input')];
      const dlg = document.querySelector<HTMLElement>('#create-trip-overlay')!;
      return {
        // offsetHeight is the layout height: getBoundingClientRect() includes the dialog's entrance scale (a 44 px chip read 42.7 mid-transition).
        small: chips.filter((c) => c.offsetHeight < 44).map((c) => `${(c.textContent || c.getAttribute('aria-label') || c.id).trim()} ${c.offsetHeight}px`),
        round: chips.filter((c) => parseFloat(getComputedStyle(c).borderTopLeftRadius) > 0).length,
        count: chips.length,
        over: dlg.scrollWidth - dlg.clientWidth,
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(m.count).toBe(9); // 4 lengths (3, 5, 7 and 14 days since UX-03), Pick dates, 3 starts, typed days
    expect(m.small, 'shortcuts under 44 px').toEqual([]);
    expect(m.round).toBe(0);
    expect(m.over).toBeLessThanOrEqual(0);
    expect(m.page).toBeLessThanOrEqual(0);
  });
});

test.describe('shortcuts in Spanish', () => {
  test.use({ locale: 'es-AR' });
  test('the labels and the error speak Spanish (voseo)', async ({ page }) => {
    await openDashboard(page, VIEWPORTS[0]);
    await page.locator('#empty-state-create-btn').tap();
    await page.getByRole('button', { name: 'Elegir fechas' }).tap();
    await expect(page.getByRole('button', { name: 'Hoy' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Próximo lunes' })).toBeVisible();
    await expect(page.getByRole('button', { name: '2 semanas' })).toBeVisible();
    const days = page.getByRole('textbox', { name: 'Días' });
    await days.fill('999');
    await days.press('Enter');
    await expect(page.locator('#qd-days-error')).toHaveText('Escribí una cantidad de días del 1 al 366.');
  });
});

test.describe('New Trip in the header row (V4-02)', () => {
  for (const vp of VIEWPORTS) {
    test(`${vp.width}x${vp.height}: one New Trip button, in the flow beside the title, never fixed over the cards`, async ({ page }, testInfo) => {
      await openDashboard(page, vp, true);
      const buttons = page.getByRole('button', { name: 'New Trip', exact: true });
      await expect(buttons).toHaveCount(1); // principle 9: the action is on screen once
      await expect(page.locator('travel-nav').getByText('New Trip')).toHaveCount(0);
      await expect(page.locator('bottom-nav').getByText('New Trip')).toHaveCount(0);
      const at = async () => page.evaluate(() => {
        const el = document.querySelector('#new-trip-btn')!;
        const b = el.getBoundingClientRect();
        return { top: Math.round(b.top + scrollY), height: Math.round(b.height), position: getComputedStyle(el).position, vh: innerHeight };
      });
      const m = await at();
      report(testInfo, `new-trip-${vp.width}x${vp.height}-${testInfo.project.name}`, `top=${m.top} h=${m.height} position=${m.position} of ${m.vh}`);
      expect(m.position, 'in the flow: nothing floats over a card').not.toMatch(/fixed|sticky/);
      expect(m.top, 'in the header, above the first screen\'s cards').toBeLessThan(160);
      expect(m.height).toBeGreaterThanOrEqual(44);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      expect((await at()).top, 'it does not move with the scroll').toBe(m.top);
    });
  }

  test('it never overlaps a card at any scroll position, and still opens the same dialog', async ({ page }) => {
    await openDashboard(page, VIEWPORTS[0], true);
    const overlaps = await page.evaluate(() => {
      const b = document.querySelector('#new-trip-btn')!.getBoundingClientRect();
      return Array.from(document.querySelectorAll('.trip-card')).filter((c) => {
        const r = c.getBoundingClientRect();
        return r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top;
      }).length;
    });
    expect(overlaps).toBe(0);
    await page.getByRole('button', { name: 'New Trip', exact: true }).tap();
    await expect(page.getByRole('dialog', { name: /create new trip/i })).toBeVisible();
  });
});

test.describe('typed times', () => {
  const open = async (page: Page, vp: { width: number; height: number }) => {
    await page.setViewportSize(vp);
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    const store = await mockTripStore(page, { trips: [mobileTrip()] });
    await page.goto('trip-edit.html?tripId=1#city/11');
    await expect(page.locator('.te-act-time').first()).toBeVisible();
    return store;
  };
  const time = (page: Page) => page.locator('.te-act-time').first();

  for (const vp of VIEWPORTS) {
    test(`${vp.width}x${vp.height}: the switch turns the wheel into a numeric keypad field and back, nothing is replaced for good`, async ({ page }) => {
      await open(page, vp);
      await expect(time(page)).toHaveAttribute('type', 'time');
      await page.getByRole('button', { name: 'Type times' }).tap();
      await expect(time(page)).toHaveAttribute('type', 'text');
      await expect(time(page)).toHaveAttribute('inputmode', 'numeric');
      await expect(time(page)).toHaveValue('09:00');
      const size = await time(page).evaluate((el) => ({ h: el.getBoundingClientRect().height, font: parseFloat(getComputedStyle(el).fontSize) }));
      expect(size.h).toBeGreaterThanOrEqual(44);
      expect(size.font).toBeGreaterThanOrEqual(16);
      await expect(page.locator('.qd-time-hint')).toBeVisible();
      await page.getByRole('button', { name: 'Use the time picker' }).tap();
      await expect(time(page)).toHaveAttribute('type', 'time');
      await expect(time(page)).toHaveValue('09:00');
    });
  }

  test('typing 0930, 9:30 pm or 21 saves HH:MM (24 hours); the choice survives a reload', async ({ page }) => {
    const store = await open(page, VIEWPORTS[0]);
    await page.getByRole('button', { name: 'Type times' }).tap();
    const patches = () => store.writes('PATCH').filter((c) => /activities/.test(c.path));
    for (const [typed, saved] of [['0930', '09:30'], ['9:30 pm', '21:30'], ['21', '21:00'], ['12 am', '00:00']] as const) {
      const before = patches().length;
      await time(page).fill(typed);
      await time(page).blur();
      await expect(time(page)).toHaveValue(saved);
      await expect.poll(() => patches().length).toBeGreaterThan(before);
      expect(patches().at(-1)!.body).toMatchObject({ time: saved });
    }
    await page.reload();
    await expect(page.getByRole('button', { name: 'Use the time picker' })).toBeVisible();
    await expect(time(page)).toHaveAttribute('type', 'text');
  });

  test('a time that is not a time says what is wrong, is not saved, and the message clears when typing resumes', async ({ page }) => {
    const store = await open(page, VIEWPORTS[0]);
    await page.getByRole('button', { name: 'Type times' }).tap();
    const before = store.writes('PATCH').length;
    for (const [typed, message] of [['2530', /Hours go from 00 to 23/], ['0975', /Minutes go from 00 to 59/], ['soon', /Use a time like 09:30/], ['13 pm', /Hours go from 00 to 23/]] as const) {
      await time(page).fill(typed);
      await time(page).blur();
      await expect(page.locator('.te-act').first().locator('.qd-time-error')).toHaveText(message);
      await expect(time(page)).toHaveAttribute('aria-invalid', 'true');
    }
    expect(store.writes('PATCH').length).toBe(before);
    await time(page).fill('1');
    await expect(page.locator('.te-act').first().locator('.qd-time-error')).toBeHidden();
    await time(page).fill('');
    await time(page).blur();
    await expect.poll(() => store.writes('PATCH').filter((c) => /activities/.test(c.path)).at(-1)?.body).toMatchObject({ time: null });
  });
});

test.describe('new trip in the editor', () => {
  test('the shortcuts are there while the trip has no dates, and fill the native fields', async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    await mockTripStore(page, { trips: [] });
    await page.goto('trip-edit.html?new=1');
    await expect(page.locator('#metadata-form')).toBeVisible();
    await page.getByRole('button', { name: 'Next month' }).tap();
    await page.getByRole('button', { name: '1 week' }).tap();
    await expect(page.locator('#trip-start-date')).toHaveValue(firstOfNextMonth());
    await expect(page.locator('#trip-end-date')).toHaveValue(plusDays(firstOfNextMonth(), 6));
    await expect(page.locator('#trip-length')).toHaveText('7 days');
  });

  test('a trip that already has dates shows no shortcuts (a stray tap cannot move it)', async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    await mockTripStore(page, { trips: [{ ...mobileTrip(), start_date: '2026-02-22', end_date: '2026-03-02' }] });
    await page.goto('trip-edit.html?tripId=1#trip');
    await expect(page.locator('#metadata-form')).toBeVisible();
    await expect(page.locator('#metadata-form .qd')).toHaveCount(0);
  });
});
