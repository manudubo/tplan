import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { city, day, trip, isoFromToday, routeOwnerTrip, upcomingTrip } from './fixtures/mockTripView';
import { openEditor } from './fixtures/editorHelpers';
import { expectNoSideScroll } from './fixtures/sideScroll';

/**
 * The site's visual rules, checked on the rendered pages (hermetic: mocked Keycloak, API, tiles):
 *  - NO rounded corner on any element, any state (computed border radii are all 0), including
 *    Leaflet's own zoom bar / attribution / popup, the today widgets, country pills, suggestion cards;
 *  - NO emoji in the rendered text;
 *  - the "today" widgets carry no inline style="", have a sane heading level, a 44px primary action on
 *    touch, a visible focus outline, and never overflow sideways at 320px.
 * The source-level twins are frontend/tests/ui-square-corners.test.ts and ui-no-emoji.test.ts.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test ui-visual-rules --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const s = (n: number): string => isoFromToday(n);
const active = trip({ id: 5, name: 'Japon', start_date: s(-3), end_date: s(10) }, [
  city({ name: 'Osaka', lat: 34.69, lng: 135.5, start: s(-3), end: s(-1), days: [day(s(-3), 'D1', '#ff3b30', [{ name: 'Dotonbori', lat: 34.66, lng: 135.5 }])] }),
  city({ name: 'Tokio', lat: 35.67, lng: 139.65, start: s(0), end: s(4), days: [day(s(0), 'D2', '#ff9500', [{ name: 'Senso-ji', lat: 35.71, lng: 139.79 }, { name: 'Ueno Park', lat: 35.71, lng: 139.77 }])] }),
  city({ name: 'Kyoto', lat: 35.01, lng: 135.76, start: s(5), end: s(10) }),
]);

// (c) (R) and TM are Extended_Pictographic but text-presentation; the required OSM attribution uses (c).
const EMOJI = /(?![\u00A9\u00AE\u2122])[\p{Extended_Pictographic}\p{Emoji_Presentation}\u{FE0F}\u{20E3}]/u;

/** Every element whose computed corner radius is not 0 (pseudo-elements excluded: the site draws none). */
async function roundedElements(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const props = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'] as const;
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const cs = getComputedStyle(el);
      const bad = props.filter((p) => parseFloat(cs[p]) > 0);
      if (bad.length) out.push(`${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} ${bad.map((p) => cs[p]).join('/')}`);
    }
    return out;
  });
}

async function renderedText(page: Page): Promise<string> {
  return page.evaluate(() => document.body.innerText + ' ' + Array.from(document.querySelectorAll('[aria-label],[title],[alt],[placeholder]')).map((e) => ['aria-label', 'title', 'alt', 'placeholder'].map((a) => e.getAttribute(a) ?? '').join(' ')).join(' '));
}

const VIEWPORTS = [
  { name: '320 phone', size: { width: 320, height: 640 }, phone: true },
  { name: '390 phone', size: { width: 390, height: 844 }, phone: true },
  { name: '1280 desktop', size: { width: 1280, height: 800 }, phone: false },
];

for (const vp of VIEWPORTS) {
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(`${vp.name} ${scheme}`, () => {
      test.use({ viewport: vp.size, colorScheme: scheme, isMobile: vp.phone, hasTouch: vp.phone });

      test('dashboard: today widget (active and upcoming) is square, class-styled, accessible and fits', async ({ page }, testInfo) => {
        await mockKeycloakLoggedIn(page);
        await mockApi(page, { trips: [active, upcomingTrip(12)] });
        await stubMapThirdParty(page);
        await page.goto('dashboard.html');
        const widget = page.locator('#today-widget .today-widget');
        await expect(widget).toBeVisible();
        await expect(page.locator('#trips-grid .trip-card:not(.trip-card--skeleton)').first()).toBeVisible();

        // Classes, not inline styles.
        expect(await page.locator('#today-widget [style]').count()).toBe(0);
        // Heading level: the page's h1, then this h2 (nothing skipped).
        await expect(page.locator('h1')).toHaveCount(1);
        await expect(widget.locator('h2')).toHaveCount(1);
        await expect(widget).toHaveAttribute('aria-labelledby', 'today-widget-title');
        // Centered content, same card look as the trip cards (surface + 1px border).
        const box = await widget.evaluate((el) => {
          const cs = getComputedStyle(el);
          return { align: cs.textAlign, border: cs.borderLeftWidth, bg: cs.backgroundColor, left: el.getBoundingClientRect().left };
        });
        expect(box.align).toBe('center');
        expect(box.border).toBe('1px');
        const cardLeft = await page.locator('#trips-grid .trip-card').first().evaluate((el) => el.getBoundingClientRect().left);
        expect(Math.abs(box.left - cardLeft)).toBeLessThanOrEqual(1);
        // Primary action: 44px on touch, a visible keyboard focus outline.
        const cta = widget.locator('.btn');
        if (vp.phone) expect((await cta.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await cta.focus();
        const outline = await cta.evaluate((el) => ({ w: parseFloat(getComputedStyle(el).outlineWidth), st: getComputedStyle(el).outlineStyle }));
        expect(outline.st).not.toBe('none');
        expect(outline.w).toBeGreaterThan(0);

        expect(await roundedElements(page)).toEqual([]);
        expect(await renderedText(page)).not.toMatch(EMOJI);
        await expectNoSideScroll(page, testInfo, 'dashboard with today widget');
      });

      test('trip page: today card is square, left-aligned, and the map chrome is square too', async ({ page }, testInfo) => {
        await mockKeycloakLoggedIn(page);
        await mockApi(page);
        await stubMapThirdParty(page);
        await routeOwnerTrip(page, active);
        await page.goto('trip.html?tripId=5');
        const card = page.locator('#today-section .today-card');
        await expect(card).toBeVisible();
        expect(await page.locator('#today-section [style]').count()).toBe(0);
        // A one-shot read of the computed style flaked once in CI with "" (main, 28/12): Chromium answers "" for a
        // node whose document has no live window, i.e. the card was read while it was being replaced or its page
        // reloaded. toHaveCSS reads it again until it holds, against the card on screen; the expected value is the same.
        await expect(card).toHaveCSS('text-align', 'start');
        await expect(page.locator('#map .leaflet-control-zoom')).toBeVisible();
        await expect(page.locator('#map .leaflet-control-attribution')).toBeVisible();
        expect(await roundedElements(page)).toEqual([]);
        expect(await renderedText(page)).not.toMatch(EMOJI);
        await expectNoSideScroll(page, testInfo, 'trip page with today card');
      });
    });
  }
}

test.describe('editor: country pills, date sub-form, suggestions are square', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('no rounded corner on the trip step, the date sub-form or the city view', async ({ page }, testInfo) => {
    const t = JSON.parse(JSON.stringify(active)) as { id: number };
    t.id = 1;
    await openEditor(page, t, {}, '#trip');
    await expect(page.locator('.te-country-pill').first()).toBeVisible();
    expect(await roundedElements(page)).toEqual([]);

    await page.route(/\/suggestions/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ name: 'Meiji Shrine', lat: 35.676, lng: 139.699, description: 'Shinto shrine in Shibuya' }]) }));

    await page.goto('trip-edit.html?tripId=1#route');
    await page.locator('#dest-search').fill('Kyoto');
    await page.locator('#dest-search-list .place-option:not(.place-option--free)').first().click();
    await expect(page.locator('#dest-add-start')).toBeVisible();
    expect(await roundedElements(page)).toEqual([]);
    await expectNoSideScroll(page, testInfo, 'date sub-form');

    await page.goto('trip-edit.html?tripId=1#route');
    await page.locator('.te-dest-open').nth(1).click();
    await expect(page.locator('.te-suggestion-card').first()).toBeVisible();
    await page.locator('#act-search').fill('Kinkaku');
    await page.locator('#act-search-list .place-option:not(.place-option--free)').first().click();
    expect(await roundedElements(page)).toEqual([]);
    await expectNoSideScroll(page, testInfo, 'city view with suggestions');
  });
});
