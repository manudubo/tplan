import { test, expect, type Page } from '@playwright/test';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { mockApi } from './fixtures/mockApi';
import { mockSessionIdp } from './fixtures/mockSessionIdp';

/**
 * Permanent guard of the owner's requirement (mobile-ux-v2 PLAN.md, principle 9 and WP-18): ON A PHONE THE TOP
 * BAR NEVER REPEATS WHAT THE FIXED BOTTOM BAR ALREADY OFFERS.
 *
 * Where the bottom bar shows (up to 640px, not a short landscape) no interactive control in the header, the
 * <travel-nav> shadow root and the <search-bar> shadow root included, may share an accessible name, a
 * destination (href) or a function with an item of the bar. Where there is no bar (641px and up, short
 * landscape) the header stays complete. "In the header" means rendered: display:none controls are out of
 * the accessibility tree and do not count.
 *
 * Every header control must be classified below. An unknown control fails the test on purpose: whoever adds
 * a control to the header decides whether it repeats the bar.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-no-duplicate-controls --project=mobile
 */

test.use({ storageState: { cookies: [], origins: [] } });

interface Control {
  fn: string;
  name: string;
  href: string | null;
}
interface Snapshot {
  barVisible: boolean;
  bar: Control[];
  header: Control[];
  headerHeight: number;
  brandIsLink: boolean | null;
}

/** Everything the page renders in the header and in the bottom bar, read in the page (the real computed layout). */
async function snapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(() => {
    const visible = (el: Element): boolean =>
      (el as HTMLElement).checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }) &&
      el.getClientRects().length > 0;
    const nameOf = (el: Element): string => {
      const label = el.getAttribute('aria-label');
      if (label) return label.trim();
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      return text || el.getAttribute('title') || el.getAttribute('placeholder') || '';
    };
    const hrefOf = (el: Element): string | null => {
      const raw = el.getAttribute('href');
      return raw === null ? null : new URL(raw, window.location.href).href;
    };
    const INTERACTIVE = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

    // Bottom bar: its function is the one it was built for (href for the links, class for the buttons).
    const barRoot = document.querySelector('bottom-nav')?.shadowRoot ?? null;
    const bar: Control[] = [...(barRoot?.querySelectorAll('.item') ?? [])].map((el) => {
      const href = hrefOf(el);
      let fn = 'unknown';
      if (el.classList.contains('search-btn')) fn = 'search';
      else if (el.classList.contains('signin-btn')) fn = 'signin';
      else if (href && /\/profile\.html$/.test(new URL(href).pathname)) fn = 'account';
      else if (href && /\/dashboard\.html$/.test(new URL(href).pathname)) fn = 'trips';
      else if (href && /\/index\.html$/.test(new URL(href).pathname)) fn = 'home';
      return { fn, name: nameOf(el), href };
    });

    // Header: every rendered interactive control of <travel-nav> and <search-bar>, classified by what it does.
    const roots = [document.querySelector('travel-nav')?.shadowRoot, document.querySelector('search-bar')?.shadowRoot];
    const header: Control[] = [];
    for (const root of roots) {
      for (const el of root?.querySelectorAll(INTERACTIVE) ?? []) {
        if (!visible(el)) continue;
        const href = hrefOf(el);
        let fn = `unknown:${el.tagName.toLowerCase()}.${el.className}`;
        if (el.matches('a.nav-brand')) fn = 'home';
        else if (el.matches('a.nav-link') && href && /\/dashboard\.html$/.test(new URL(href).pathname)) fn = 'trips';
        else if (el.matches('a.nav-link')) fn = 'destination';
        else if (el.matches('.nav-auth-user')) fn = 'account';
        else if (el.matches('.nav-auth-login')) fn = 'signin';
        else if (el.matches('.nav-auth-signup')) fn = 'signup';
        else if (el.matches('.nav-auth-logout')) fn = 'signout';
        else if (el.matches('.theme-toggle')) fn = 'theme';
        else if (el.matches('.palette-trigger')) fn = 'palette';
        else if (el.matches('input.search-input')) fn = 'search';
        else if (el.matches('.clear-btn, .close-btn')) fn = 'search-sheet';
        header.push({ fn, name: nameOf(el), href });
      }
    }

    const navHost = document.querySelector('travel-nav')?.shadowRoot?.querySelector('nav') ?? null;
    const brandText = document.querySelector('travel-nav')?.shadowRoot?.querySelector('.nav-brand-text') ?? null;
    return {
      barVisible: !!barRoot && !!document.querySelector('bottom-nav') && visible(document.querySelector('bottom-nav')!),
      bar,
      header,
      headerHeight: navHost ? navHost.getBoundingClientRect().height : 0,
      brandIsLink: brandText && visible(brandText) ? brandText.closest('a') !== null : null,
    };
  });
}

// path: the phone cases use the landing, the only phone page that keeps the brand strip (data-phone-brand); inside the app the strip
// collapses (mobile-bottom-nav.spec.ts). The no-bar cases keep the dashboard, whose header is complete.
async function open(page: Page, width: number, height: number, signedIn: boolean, theme: 'light' | 'dark', path = 'dashboard.html'): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: theme });
  if (signedIn) await mockKeycloakLoggedIn(page);
  else await mockKeycloakLoggedOut(page);
  await mockApi(page, { trips: [] });
  await page.goto(path);
  await expect(page.locator('travel-nav .theme-toggle:visible, travel-nav .nav-brand-text:visible').first()).toBeVisible();
  await page.evaluate((th) => document.documentElement.setAttribute('data-theme', th), theme);
  // The session check settled: the header's account area was filled in (signed in) / the bar's fourth slot
  // answered for a visitor. Without waiting, a duplicate that appears late would be missed.
  await page.waitForFunction(
    (authed) => {
      const nav = document.querySelector('travel-nav')?.shadowRoot;
      if (authed) return !!nav?.querySelector('.nav-auth-user[href]');
      const login = nav?.querySelector<HTMLElement>('.nav-auth-login');
      return !!login && !login.hidden;
    },
    signedIn,
  );
}

const PHONES = [
  { width: 320, height: 656 },
  { width: 360, height: 740 },
  { width: 375, height: 768 },
  { width: 390, height: 800 },
  { width: 430, height: 880 },
];

for (const vp of PHONES) {
  for (const signedIn of [true, false]) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${vp.width}px, ${signedIn ? 'signed in' : 'anonymous'}, ${theme}: no header control repeats the bottom bar`, async ({ page }) => {
        await open(page, vp.width, vp.height, signedIn, theme, 'index.html?home');
        const s = await snapshot(page);
        expect(s.barVisible, 'the bottom bar shows').toBe(true);
        expect(s.header.filter((c) => c.fn.startsWith('unknown')), 'every header control is classified').toEqual([]);

        const barFns = new Set(s.bar.map((c) => c.fn));
        const barNames = new Set(s.bar.map((c) => c.name.toLowerCase()));
        const barHrefs = new Set(s.bar.map((c) => c.href).filter((h): h is string => h !== null));
        for (const c of s.header) {
          expect(barFns.has(c.fn), `header control "${c.name}" (${c.fn}) has the function of a bar item`).toBe(false);
          expect(barNames.has(c.name.toLowerCase()), `header control "${c.name}" has the accessible name of a bar item`).toBe(false);
          if (c.href) expect(barHrefs.has(c.href), `header control "${c.name}" goes where a bar item goes (${c.href})`).toBe(false);
        }

        expect(s.bar.map((c) => c.fn), 'the bar offers these functions').toEqual(['home', 'trips', 'search', signedIn ? 'account' : 'signin']);
        // What is left in the header: only the brand as text, never as a link (the theme choice is the footer's labelled selector).
        expect(s.header.map((c) => c.fn)).toEqual([]);
        expect(s.brandIsLink, 'the brand is visible text, not a link').toBe(false);
        // A 44px brand strip: 43px and its 1px border.
        expect(s.headerHeight).toBeLessThanOrEqual(44);
        await expect(page.locator('travel-nav .theme-toggle')).toBeHidden();
      });
    }
  }
}

// Where there is no bar, the header is complete (and the bar is not there to repeat it).
const NO_BAR = [
  { label: '641x900', width: 641, height: 900 },
  { label: '1024x768', width: 1024, height: 768 },
  { label: 'landscape 667x375', width: 667, height: 375 },
  { label: 'landscape 844x390', width: 844, height: 390 },
];

for (const vp of NO_BAR) {
  for (const signedIn of [true, false]) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${vp.label}, ${signedIn ? 'signed in' : 'anonymous'}, ${theme}: no bar, the header is complete`, async ({ page }) => {
        await open(page, vp.width, vp.height, signedIn, theme);
        const s = await snapshot(page);
        expect(s.barVisible, 'no bottom bar here').toBe(false);
        expect(s.header.filter((c) => c.fn.startsWith('unknown')), 'every header control is classified').toEqual([]);
        const fns = s.header.map((c) => c.fn);
        const expected = signedIn
          ? ['home', 'trips', 'search', 'account', 'signout', 'theme']
          : ['home', 'trips', 'search', 'signin', 'theme'];
        for (const fn of expected) expect(fns, `the header keeps ${fn}`).toContain(fn);
        expect(fns).not.toContain('unknown');
        expect(s.brandIsLink, 'no plain-text brand here: the brand is the Home link').toBeNull();
      });
    }
  }
}

// WP-03: after the session ends mid-use, the notice says it and the bar's fourth item (now "Sign in") is the only
// Sign in on a phone. The notice keeps its own button only where there is no bar.
for (const vp of PHONES) {
  test(`${vp.width}px, session ended: one Sign in on screen (the bar's), none inside the notice`, async ({ page, context }) => {
    await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
    await mockSessionIdp(context, { alive: true });
    await mockApi(page, { trips: [], unauthorized: { first: Infinity, rejected: 0 } });
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto('dashboard.html');
    const notice = page.locator('#session-ended-notice');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
    const s = await snapshot(page);
    expect(s.barVisible).toBe(true);
    expect(s.bar.map((c) => c.fn)).toEqual(['home', 'trips', 'search', 'signin']);
    await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(1);
    // The phone header holds no control at all now (the theme choice is the footer's selector; inside the app the strip is collapsed).
    expect(s.header.map((c) => c.fn)).toEqual([]);
  });
}

test('short landscape (no bar), session ended: the Sign in button is inside the notice', async ({ page, context }) => {
  await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
  await mockSessionIdp(context, { alive: true });
  await mockApi(page, { trips: [], unauthorized: { first: Infinity, rejected: 0 } });
  await page.setViewportSize({ width: 667, height: 375 });
  await page.goto('dashboard.html');
  const notice = page.locator('#session-ended-notice');
  await expect(notice).toBeVisible({ timeout: 15_000 });
  await expect(notice.getByRole('button', { name: 'Sign in' })).toBeVisible();
});
