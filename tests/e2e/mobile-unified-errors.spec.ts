import { test, expect, type BrowserContext, type Page, type Route } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { mockSessionIdp } from './fixtures/mockSessionIdp';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockOpenMeteo } from './fixtures/mockOpenMeteo';
import { unfoldWidgets } from './fixtures/widgetFold';
import { japanTrip } from './fixtures/mockTripView';
import { mockTripStore } from './fixtures/mockTripStore';
import { mobileTrip } from './fixtures/mobileScreens';
import { apiError } from './fixtures/contracts';
import { signedInMarker, signInControl } from './fixtures/sessionControls';
import { expectNoSideScroll } from './fixtures/sideScroll';

/**
 * WP-03 (docs/design/mobile-ux-v2/WP-03-errors.md): one failure piece per type (no connection, server problem, rate
 * limit with Retry-After, expired session), the same words on every screen, the action near the thumb, and the focus
 * back on the button of the action. Evidence: D-03, D-06, D-07, D-09.
 *
 * Screens x types, on a phone (the `mobile` and `mobile-android` projects):
 *
 *               network  server  rate   session
 *   dashboard      x       x       x       x      (the trip list)
 *   create trip    x       x       x       x      (the sheet)
 *   news, events   x       x       x       -      (city page cards; the public page has no session)
 *   trip view      x       x       x       x
 *
 * Hermetic: Keycloak, API, Open-Meteo and the RSS proxies are mocked. No fixed sleeps: every wait is on a cause.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-unified-errors --project=mobile
 */

test.use({ storageState: { cookies: [], origins: [] } });

const NETWORK = "Couldn't reach the server. Check your connection and try again.";
const SERVER = 'The server had a problem. Try again in a moment.';
const RATE = 'Too many requests. Wait 2 seconds and try again.';
const SESSION = 'Your session ended. Sign in to continue.';

type Kind = 'network' | 'server' | 'rate';
const SENTENCE: Record<Kind, string> = { network: NETWORK, server: SERVER, rate: RATE };
const KINDS: Kind[] = ['network', 'server', 'rate'];

const CORS = { 'access-control-allow-origin': '*' };
/** The real backend lists Retry-After in Access-Control-Expose-Headers (backend/src/middleware/cors.ts); a cross-origin page cannot read it otherwise. */
const EXPOSE_RETRY = { ...CORS, 'access-control-expose-headers': 'Retry-After' };

/** Answer a request the way each failure type does (the server's own error envelope for the API). */
function failWith(kind: Kind) {
  return (route: Route): Promise<void> => {
    if (kind === 'network') return route.abort('connectionrefused');
    if (kind === 'server') return route.fulfill(apiError('internal'));
    return route.fulfill({ ...apiError('rateLimited', { retryAfter: 2 }), headers: { 'retry-after': '2', ...EXPOSE_RETRY } });
  };
}

/** Where the bottom bar starts (null where it does not show). */
const navTop = async (page: Page): Promise<number | null> => {
  const box = await page.locator('bottom-nav').boundingBox();
  return box ? box.y : null;
};

/** The control's centre is in the lower part of the screen and not under the bottom bar: where the thumb rests. */
async function expectInThumbZone(page: Page, selector: string): Promise<void> {
  const box = (await page.locator(selector).boundingBox())!;
  const vh = page.viewportSize()!.height;
  expect(box.height, `${selector} is a 44 px target`).toBeGreaterThanOrEqual(44);
  expect(box.y + box.height / 2, `${selector} sits in the lower half of the screen`).toBeGreaterThan(vh * 0.5);
  const nav = await navTop(page);
  if (nav !== null) expect(box.y + box.height, `${selector} ends above the bottom bar`).toBeLessThanOrEqual(nav + 1);
}

/** Press the bottom bar's Sign in and return the page Keycloak is told to come back to (the registered redirect page). */
async function signInFromBar(page: Page): Promise<URL> {
  const authorize = page.waitForRequest(
    (r) => r.isNavigationRequest() && r.frame() === page.mainFrame() && r.url().includes('/protocol/openid-connect/auth'),
  );
  await signInControl(page).tap();
  const url = new URL((await authorize).url());
  return new URL(url.searchParams.get('redirect_uri')!);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
});

// ---------------------------------------------------------------------------------------------------------------
// Dashboard: the trip list
// ---------------------------------------------------------------------------------------------------------------

const TRIP_LIST = /\/api\/trips(\?.*)?$/;

test.describe('dashboard trip list', () => {
  async function openFailing(page: Page, kind: Kind) {
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [] });
    let answer = failWith(kind);
    await page.route(TRIP_LIST, (route) => (route.request().method() === 'GET' ? answer(route) : route.fallback()));
    await page.goto('dashboard.html');
    return { recover: () => { answer = (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: [] }) }); } };
  }

  for (const kind of KINDS) {
    test(`${kind}: the shared sentence, Try again in the thumb zone, and the focus returns to it`, async ({ page }) => {
      await openFailing(page, kind);
      const box = page.locator('#trips-error');
      await expect(box).toBeVisible();
      await expect(box).toHaveAttribute('role', 'alert');
      await expect(box.locator('.failure-title')).toHaveText("We couldn't load your trips");
      await expect(box.locator('.failure-body')).toHaveText(SENTENCE[kind]);
      await expect(box.locator('.failure-note')).toHaveText('Your trips are safe.');
      await expect(page.locator('#session-ended-notice')).toHaveCount(0);
      await expectNoSideScroll(page, test.info(), `dashboard ${kind}`);

      const retry = page.locator('#trips-retry-btn');
      if (kind === 'rate') {
        // D-07: the wait the server asked for is on the button, and it works once the wait is over.
        await expect(retry).toBeDisabled();
        await expect(retry).toContainText('Try again in');
        await expect(retry).toBeEnabled({ timeout: 6000 });
        await expect(retry).toHaveText('Try again');
      }
      await expectInThumbZone(page, '#trips-retry-btn');

      // Pressing it while the failure goes on: the new button, not the page, has the focus (D-03).
      await retry.tap();
      await expect(page.locator('#trips-error .failure-body')).toHaveText(SENTENCE[kind]);
      if (kind === 'rate') await expect(page.locator('#trips-retry-btn')).toBeDisabled();
      await expect(kind === 'rate' ? page.locator('#trips-error') : page.locator('#trips-retry-btn')).toBeFocused();
    });
  }

  test('a failure that goes away: Try again shows the list', async ({ page }) => {
    const { recover } = await openFailing(page, 'server');
    await expect(page.locator('#trips-error')).toBeVisible();
    recover();
    await page.locator('#trips-retry-btn').tap();
    await expect(page.locator('#trips-error')).toHaveCount(0);
    await expect(page.locator('#empty-state-create-btn')).toBeVisible();
  });

  test('429 and 5xx no longer read the same (D-07), and neither blames the connection', async ({ page }) => {
    await openFailing(page, 'rate');
    const rate = await page.locator('#trips-error .failure-body').innerText();
    await page.unroute(TRIP_LIST);
    await page.route(TRIP_LIST, (route) => (route.request().method() === 'GET' ? failWith('server')(route) : route.fallback()));
    await expect(page.locator('#trips-retry-btn')).toBeEnabled({ timeout: 6000 });
    await page.locator('#trips-retry-btn').tap();
    await expect(page.locator('#trips-error .failure-body')).toHaveText(SERVER);
    expect(rate).not.toBe(SERVER);
    expect(rate + SERVER).not.toMatch(/connection/i);
  });

  test('expired session on a phone: ONE notice above the bottom bar, no Sign in of its own (the bar has it); guest header; no list error (D-06)', async ({ page, context }) => {
    await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
    await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [], unauthorized: { first: Infinity, rejected: 0 } });
    await page.goto('dashboard.html');

    const notice = page.locator('#session-ended-notice');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toHaveCount(1);
    await expect(notice.locator('.auth-notice-text')).toHaveText(SESSION);
    // The one message: no list error that blames the connection, no second "please sign in" block.
    await expect(page.locator('#trips-error')).toHaveCount(0);
    await expect(page.locator('#dashboard-login-prompt')).toBeHidden();
    await expect(page.getByText(/check your connection/i)).toHaveCount(0);
    // The header says guest now (on a phone: the bottom bar's fourth item).
    await expect(signInControl(page)).toBeVisible();
    await expect(signedInMarker(page)).toBeHidden();
    // Principle 9: where the bottom bar shows, its "Sign in" item is the only Sign in on screen.
    await expect(notice.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(1);
    expect((await signInControl(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // The notice docks above the bottom bar, in the thumb zone, and still says what to do.
    const box = (await notice.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual((await navTop(page))! + 1);
    expect(box.y + box.height / 2).toBeGreaterThan(page.viewportSize()!.height * 0.5);
    await expectNoSideScroll(page, test.info(), 'dashboard session ended');
  });

  test('expired session on a wide screen (no bottom bar): the Sign in button is inside the notice', async ({ page, context }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
    await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [], unauthorized: { first: Infinity, rejected: 0 } });
    await page.goto('dashboard.html');
    const notice = page.locator('#session-ended-notice');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toHaveCount(1);
    await expect(notice.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(page.locator('#trips-error')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Create trip: the sheet
// ---------------------------------------------------------------------------------------------------------------

test.describe('create trip', () => {
  async function openSheet(page: Page, context: BrowserContext, kind: Kind | 'session') {
    let posts = 0;
    if (kind === 'session') {
      await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
      await mockSessionIdp(context, { alive: true });
    } else {
      await mockKeycloakLoggedIn(page);
    }
    await mockApi(page, { trips: [] });
    await page.route('**/api/trips', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      posts += 1;
      return kind === 'session' ? route.fulfill(apiError('unauthorizedInvalid')) : failWith(kind)(route);
    });
    await page.goto('dashboard.html');
    await page.locator('#empty-state-create-btn').tap();
    await expect(page.locator('#create-trip-overlay')).toBeVisible();
    await page.locator('#trip-name').fill('Will fail');
    return { posts: () => posts };
  }

  // V4-05: Create is optimistic. The dashboard hands the values to the editor and navigates at once; the editor creates the trip
  // and, when that fails, says so on its own "creating" screen (same sentence per kind), keeps what was typed and offers Try again.
  for (const kind of KINDS) {
    test(`${kind}: the editor says it in the creating screen with the same sentence, what was typed is kept, Try again sends again`, async ({ page, context }) => {
      const { posts } = await openSheet(page, context, kind);
      await page.locator('#create-trip-form [type="submit"]').tap();
      await page.waitForURL(/trip-edit\.html\?pending=1/);

      const error = page.locator('#te-creating-error');
      await expect(error).toBeVisible();
      await expect(error).toHaveAttribute('role', 'alert');
      await expect(error).toHaveText(`${SENTENCE[kind]} What you typed is kept.`);
      await expect(page.locator('#te-creating')).toContainText('Will fail');
      await expect(page.locator('.toast')).toHaveCount(0);
      expect(posts()).toBe(1);
      const retry = page.locator('#te-creating-retry');
      expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expectNoSideScroll(page, test.info(), `create trip ${kind}`);

      await retry.tap();
      await expect.poll(posts).toBe(2);
      await expect(error).toHaveText(`${SENTENCE[kind]} What you typed is kept.`);
    });
  }

  // UNVERIFIED after V4-05: with the optimistic create the 401 now happens on the editor page, whose session notice sits in its own
  // banner area. Re-record this expectation against the editor (docs/design/ux-redesign-v4/V4-05-fluidity.md, unverified list).
  test.fixme('expired session: the one notice is inside the sheet, the focus is on it, the header is a guest', async ({ page, context }) => {
    const { posts } = await openSheet(page, context, 'session');
    await page.locator('#create-trip-form [type="submit"]').tap();

    const notice = page.locator('#session-ended-notice');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toHaveCount(1);
    await expect(page.locator('#create-trip-overlay #session-ended-notice')).toHaveCount(1); // reachable: inside the modal
    await expect(notice.locator('.auth-notice-text')).toHaveText(SESSION);
    // Phone: no Sign in button in the notice (the bar has it), so the notice itself takes the focus.
    await expect(notice.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
    await expect(notice).toBeFocused();
    await expect(page.locator('#create-trip-error')).toBeHidden();
    await expect(page.locator('.toast')).toHaveCount(0);
    await expect(page.locator('#trip-name')).toHaveValue('Will fail');
    await expect(signInControl(page)).toBeVisible();
    await expect(signedInMarker(page)).toBeHidden();
    expect(posts()).toBeGreaterThanOrEqual(1);
    const box = (await notice.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// News and events: the cards of a city page (public, no session)
// ---------------------------------------------------------------------------------------------------------------

test.describe('news and events', () => {
  const RSS = '<rss><channel><item><title>Headline - Source</title><link>https://example.com/n/1</link><pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate><source>Source</source></item></channel></rss>';

  /**
   * Both RSS proxies and the backend's demo feed (P-03: a build with an API reads /api/public/city-feed) answer the
   * same way; `answer` can be swapped while the page is open. A 200 answer is RSS for a proxy and JSON for the API.
   */
  async function openCity(page: Page, first: (route: Route) => Promise<void>) {
    let answer = first;
    await mockKeycloakLoggedOut(page);
    await stubMapThirdParty(page);
    await mockOpenMeteo(page, 'ok');
    await page.route(/api\.allorigins\.win|corsproxy\.io|\/api\/public\/city-feed/, (route) => answer(route));
    // Once the service worker claims the page it fetches the feed itself (a GET to the API with no Authorization
    // header, frontend/public/sw.js) and page.route no longer sees it; the context route does (Chromium).
    await page.context().route(/\/api\/public\/city-feed/, (route) => answer(route));
    await page.goto('tokyo.html');
    await page.locator('.widgets-section').scrollIntoViewIfNeeded();
    await unfoldWidgets(page); // news and events start closed on a phone
    return { setAnswer: (next: (route: Route) => Promise<void>) => { answer = next; } };
  }

  /** A good answer in the shape of whoever was asked: RSS for a proxy, the backend's JSON for /api/public/city-feed. */
  const feedOk = (route: Route, rss: string): Promise<void> => {
    if (!route.request().url().includes('/api/public/city-feed')) return route.fulfill({ status: 200, headers: CORS, contentType: 'application/xml', body: rss });
    const items = [...rss.matchAll(/<item><title>(.*?)<\/title><link>(.*?)<\/link>/g)].map((m) => ({ title: m[1], url: m[2], source: 'Source', publishedAt: null }));
    return route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify({ success: true, data: { kind: 'news', items } }) });
  };

  const proxyFail = (kind: Kind) => (route: Route): Promise<void> => {
    if (kind === 'network') return route.abort('connectionrefused');
    if (kind === 'server') return route.fulfill({ status: 500, headers: CORS, body: 'oops' });
    return route.fulfill({ status: 429, headers: { ...EXPOSE_RETRY, 'retry-after': '2' }, body: 'slow down' });
  };

  for (const kind of KINDS) {
    test(`${kind}: each card says it could not look, with the shared sentence, instead of "no results" (D-09)`, async ({ page }) => {
      await openCity(page, proxyFail(kind));
      for (const [id, title] of [['news', 'News unavailable right now.'], ['events', 'Events unavailable right now.']] as const) {
        const card = page.locator(`#widget-${id} .widget-content`);
        await expect(card.locator('.failure')).toBeVisible();
        await expect(card.locator('.failure')).toHaveAttribute('role', 'alert');
        await expect(card.locator('.failure-title')).toHaveText(title);
        // P-03: a reason only when the person can act on it (a rate limit's wait); offline is the banner's to say.
        if (kind === 'rate') await expect(card.locator('.failure-body')).toHaveText(SENTENCE[kind]);
        else await expect(card.locator('.failure-body')).toHaveCount(0);
        await expect(card).toHaveAttribute('aria-busy', 'false');
        await expect(card).not.toContainText(/No recent/);
        const retry = card.locator(`#widget-${id}-retry`);
        await expect(retry).toBeVisible();
        expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await expectNoSideScroll(page, test.info(), `city cards ${kind}`);
    });
  }

  test('Try again reloads that card only; failing again keeps the focus on its button; recovering shows the items', async ({ page }) => {
    const { setAnswer } = await openCity(page, proxyFail('server'));
    const newsRetry = page.locator('#widget-news-retry');
    await expect(newsRetry).toBeVisible();
    await newsRetry.focus();
    await newsRetry.press('Enter');
    await expect(page.locator('#widget-news-retry')).toBeFocused();
    await expect(page.locator('#widget-events .failure')).toBeVisible(); // the other card was left alone

    setAnswer((route) => feedOk(route, RSS));
    await page.locator('#widget-news-retry').tap();
    await expect(page.locator('#widget-news li.widget-list-item')).toHaveCount(1);
    await expect(page.locator('#widget-news .failure')).toHaveCount(0);
    await expect(page.locator('#widget-events .failure')).toBeVisible();
  });

  test('a rate limit holds Try again for the Retry-After seconds', async ({ page }) => {
    await openCity(page, proxyFail('rate'));
    const retry = page.locator('#widget-news-retry');
    await expect(retry).toBeDisabled();
    await expect(retry).toContainText('Try again in');
    await expect(retry).toBeEnabled({ timeout: 6000 });
    await expect(retry).toHaveText('Try again');
  });

  test('nothing found is still "nothing found": a proxy that answered with no items is not a failure', async ({ page }) => {
    await openCity(page, (route) => feedOk(route, '<rss><channel></channel></rss>'));
    const card = page.locator('#widget-news .widget-content');
    await expect(card.locator('.widget-empty[role="status"]')).toHaveText('No recent news found.');
    await expect(card.locator('.failure')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Trip view
// ---------------------------------------------------------------------------------------------------------------

test.describe('trip view', () => {
  const TRIP = /\/api\/trips\/[^/?]+$/;

  async function openFailing(page: Page, kind: Kind) {
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [japanTrip(1)] });
    await stubMapThirdParty(page);
    await mockOpenMeteo(page, 'ok');
    await page.route(TRIP, (route) => (route.request().method() === 'GET' ? failWith(kind)(route) : route.fallback()));
    await page.goto('trip.html?tripId=11');
  }

  for (const kind of KINDS) {
    test(`${kind}: the shared sentence under the page title, Try again and Back in the thumb zone, focus back on Try again`, async ({ page }) => {
      await openFailing(page, kind);
      const panel = page.locator('#trip-problem');
      await expect(panel).toBeVisible();
      await expect(panel.locator('[role="alert"]')).toBeVisible();
      await expect(panel.locator('h1')).toHaveText("Couldn't load the trip");
      await expect(panel.locator('.failure-body')).toHaveText(SENTENCE[kind]);
      await expect(page.locator('#session-ended-notice')).toHaveCount(0);
      await expectNoSideScroll(page, test.info(), `trip view ${kind}`);

      const retry = page.locator('#trip-retry-btn');
      if (kind === 'rate') {
        await expect(retry).toBeDisabled();
        await expect(retry).toBeEnabled({ timeout: 6000 });
      }
      await expectInThumbZone(page, '#trip-retry-btn');
      await expect(panel.getByRole('link', { name: 'Back to dashboard' })).toBeVisible();

      await retry.tap();
      await expect(page.locator('#trip-problem .failure-body')).toHaveText(SENTENCE[kind]);
      await expect(kind === 'rate' ? page.locator('#trip-problem .failure') : page.locator('#trip-retry-btn')).toBeFocused();
    });
  }

  async function openExpired(page: Page, context: BrowserContext) {
    await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
    await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [japanTrip(1)], unauthorized: { first: Infinity, rejected: 0 } });
    await stubMapThirdParty(page);
    await page.goto('trip.html?tripId=11');
  }

  test('expired session on a wide screen: the piece has Sign in inside (no second notice)', async ({ page, context }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openExpired(page, context);
    const panel = page.locator('#trip-problem');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(page.locator('#session-ended-notice')).toHaveCount(0);
  });

  test('expired session on a phone: one piece with the sentence and no Sign in of its own (the bar has it); guest header (D-06)', async ({ page, context }) => {
    await openExpired(page, context);

    const panel = page.locator('#trip-problem');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel.locator('h1')).toHaveText('Session expired');
    await expect(panel.locator('.failure-body')).toHaveText(SESSION);
    await expect(panel.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(1); // the bar's item
    await expect(panel.locator('.failure-retry')).toHaveCount(0);
    await expect(page.locator('#session-ended-notice')).toHaveCount(0); // the piece is the notice
    await expect(signInControl(page)).toBeVisible();
    await expect(signedInMarker(page)).toBeHidden();
    await expectInThumbZone(page, '#trip-problem .failure-actions a');
    await expectNoSideScroll(page, test.info(), 'trip view session ended');
    // The bar's Sign in brings the person back to THIS page (not the dashboard): their place is not lost.
    expect((await signInFromBar(page)).pathname).toBe('/tplan/trip.html');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Error toast: opaque, long enough, paused while held (WCAG 2.2.1)
// ---------------------------------------------------------------------------------------------------------------

test.describe('error toast', () => {
  async function openWithToast(page: Page) {
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [], allowClientErrors: true });
    await page.goto('dashboard.html');
    await expect(page.locator('#empty-state-create-btn')).toBeVisible();
    await page.clock.install();
    // An unhandled rejection is what installGlobalErrorHandler turns into the generic error toast.
    await page.evaluate(() => { void Promise.reject(new Error('boom')); });
    const toast = page.locator('.toast--error');
    await expect(toast).toBeVisible();
    return toast;
  }

  test('opaque background, above the bottom bar, in the thumb zone', async ({ page }) => {
    const toast = await openWithToast(page);
    const alpha = await toast.evaluate((el) => {
      const bg = getComputedStyle(el).backgroundColor; // rgb(...), rgba(..., a) or color(srgb r g b / a)
      const slash = /\/\s*([\d.]+%?)/.exec(bg);
      if (slash) return slash[1]!.endsWith('%') ? parseFloat(slash[1]!) / 100 : Number(slash[1]);
      const rgb = /rgba?\(([^)]+)\)/.exec(bg);
      const parts = rgb ? rgb[1]!.split(/[ ,]+/).filter(Boolean) : [];
      return parts.length > 3 ? Number(parts[3]) : 1; // color(srgb r g b) without a slash is opaque
    });
    expect(alpha, 'the background does not let the header show through').toBe(1);
    const box = (await toast.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual((await navTop(page))! + 1);
    expect(box.y).toBeGreaterThan(page.viewportSize()!.height * 0.5);
    await expect(toast.locator('.toast-close')).toBeVisible();
    expect((await toast.locator('.toast-close').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test('stays longer than 4 s and goes after 10 s', async ({ page }) => {
    const toast = await openWithToast(page);
    await page.clock.runFor(9_000);
    await expect(toast).toBeVisible();
    await page.clock.runFor(1_500);
    await expect(toast).toHaveCount(0);
  });

  test('keyboard focus on it pauses it; leaving starts the full time again', async ({ page }) => {
    const toast = await openWithToast(page);
    await toast.locator('.toast-close').focus();
    await page.clock.runFor(60_000);
    await expect(toast).toBeVisible();
    await toast.locator('.toast-close').blur();
    await page.clock.runFor(9_000);
    await expect(toast).toBeVisible();
    await page.clock.runFor(1_500);
    await expect(toast).toHaveCount(0);
  });

  test('a finger on it pauses it', async ({ page }) => {
    const toast = await openWithToast(page);
    const box = (await toast.boundingBox())!;
    await page.mouse.move(box.x + 8, box.y + box.height / 2);
    await page.mouse.down();
    await page.clock.runFor(60_000);
    await expect(toast).toBeVisible();
    await page.mouse.up();
    await page.mouse.move(2, 2);
    await page.clock.runFor(10_500);
    await expect(toast).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Editor: a save refused because the session ended (F2 and D-06)
// ---------------------------------------------------------------------------------------------------------------

test.describe('editor, session ended while editing', () => {
  for (const [label, size] of [['phone', { width: 390, height: 844 }], ['wide', { width: 1280, height: 800 }]] as const) {
    test(`${label}: ONE notice that also says the latest changes are not saved; the typed text stays`, async ({ page, context }) => {
      await page.setViewportSize(size);
      await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
      await mockSessionIdp(context, { alive: true });
      await stubMapThirdParty(page);
      await mockTripStore(page, { trips: [mobileTrip()] });
      await page.route(/\/api\/trips\/1(\?.*)?$/, (route) => (route.request().method() === 'PATCH' ? route.fulfill(apiError('unauthorizedInvalid')) : route.fallback()));
      await page.goto('trip-edit.html?tripId=1#trip');
      await expect(page.locator('#te-workspace')).toBeVisible({ timeout: 15_000 });
      await page.locator('#trip-name').fill('Typed after the session died');

      const notice = page.locator('#session-ended-notice');
      await expect(notice).toBeVisible({ timeout: 15_000 });
      await expect(notice).toHaveCount(1);
      await expect(page.locator('#te-banners #session-ended-notice')).toHaveCount(1);
      await expect(notice).toContainText(SESSION);
      // The editor's own message is in the same notice (and so in #te-banners): the real-stack spec reads it there.
      await expect(page.locator('#te-banners')).toContainText('Your latest changes are not saved yet');
      await expect(page.locator('#te-banners')).toContainText('Sign in again to keep saving');
      await expect(page.locator('#te-banners .te-banner')).toHaveCount(0); // no second message beside it
      await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'error');
      await expect(page.locator('#trip-name')).toHaveValue('Typed after the session died');
      await expect(signedInMarker(page)).toBeHidden();
      if (label === 'phone') {
        await expect(notice.getByRole('button', { name: 'Sign in' })).toHaveCount(0); // the bar has the one
        await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(1);
        const box = (await notice.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual((await navTop(page))! + 1);
        // The bar's Sign in returns to the editor (F2: the typed text is offered back there), not to the dashboard.
        expect((await signInFromBar(page)).pathname).toBe('/tplan/trip-edit.html');
        return;
      } else {
        await expect(notice.getByRole('button', { name: 'Sign in' })).toBeVisible();
      }
      expect(new URL(page.url()).pathname).toBe('/tplan/trip-edit.html');
    });
  }
});
