import { expect, test } from './fixtures/kc-admin';
import { probe, probeReport } from './fixtures/probe';
import type { APIRequestContext, Browser, Page } from '@playwright/test';
import crypto from 'node:crypto';

/**
 * KC-I18N-01, against a REAL Keycloak + Mailpit: the realm has internationalization on
 * (terraform: supported en + es, default en) and the language follows the browser.
 *
 *   (a) Accept-Language es-AR       -> login page, registration page and Keycloak's own e-mail in Spanish;
 *   (b) en, fr, de or no header     -> English (the realm default), pages and e-mail;
 *   (c) a user whose `locale` is es -> Spanish e-mail and pages whatever the browser says (and en the other way);
 *   (d) an explicit choice for the session beats the browser: ui_locales on the authorize request
 *       (what an OIDC client sends) and kc_locale on the login page's own URL (what Keycloak's language
 *       links used; the theme has no dropdown any more, but the parameter still works);
 *   and the login and registration pages render no language dropdown.
 *
 * The frontend sends no ui_locales on purpose (docs/design/I18N.md): the browser already sends
 * Accept-Language to Keycloak, with every language and its weight.
 *
 * Needs Keycloak, Mailpit and KC_ADMIN_CLIENT_ID/SECRET (scripts/ci/keycloak-flow.sh apply writes
 * them); CI runs it in keycloak-flow.yml (CI_KEYCLOAK=1 makes every precondition required).
 */

const KEYCLOAK_URL = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
const MAILPIT_URL = (process.env.MAILPIT_URL ?? 'http://localhost:8025').replace(/\/+$/, '');
const REQUIRE_KC = process.env.CI_KEYCLOAK === '1';
const HAS_ADMIN = !!process.env.KC_ADMIN_CLIENT_ID && !!process.env.KC_ADMIN_CLIENT_SECRET;
const APP_ORIGIN = process.env.E2E_APP_ORIGIN ?? 'https://manudubo.github.io';
const APP_REDIRECT = `${APP_ORIGIN}/tplan/dashboard.html`;
const CHALLENGE = crypto.createHash('sha256').update('i18n-verifier-value-0000000000000000000000000').digest('base64url');
const PASSWORD = 'I18n-Test-Pw-2026!aA1';

const OIDC = `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect`;
const query = (extra = '') =>
  `client_id=japan-trip-frontend&redirect_uri=${encodeURIComponent(APP_REDIRECT)}&response_type=code&scope=openid` +
  `&code_challenge=${CHALLENGE}&code_challenge_method=S256${extra}`;
const loginUrl = (extra = '') => `${OIDC}/auth?${query(extra)}`;
const registerUrl = (extra = '') => `${OIDC}/registrations?${query(extra)}`;

const uniqueEmail = (prefix: string) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.test`;

/** What each language looks like on the pages (messages_en/es.properties of the login theme). */
const TEXT = {
  en: { lang: 'en', signIn: 'Sign in', register: 'Create your account', password: 'Enter your password', resetSubject: 'Reset your password' },
  es: { lang: 'es', signIn: 'Iniciá sesión', register: 'Creá tu cuenta', password: 'Ingresá tu contraseña', resetSubject: 'Restablecé tu contraseña' },
} as const;
type Lang = keyof typeof TEXT;

interface Rendered {
  lang: string;
  title: string;
  html: string;
}

/** Fetch a Keycloak page like a browser would (cookies kept, redirects followed) with the given Accept-Language. */
async function render(browser: Browser, url: string, acceptLanguage: string | undefined): Promise<Rendered> {
  const context = await browser.newContext({ extraHTTPHeaders: acceptLanguage === undefined ? {} : { 'Accept-Language': acceptLanguage } });
  try {
    const res = await context.request.get(url);
    expect(res.status(), url).toBe(200);
    const html = await res.text();
    return {
      lang: /<html[^>]*\slang="([^"]*)"/.exec(html)?.[1] ?? '',
      title: (/id="kc-page-title">([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? '').trim(),
      html,
    };
  } finally {
    await context.close();
  }
}

function expectNoLanguageDropdown(html: string) {
  expect(html).not.toMatch(/kc-locale|kc-current-locale-link|language-switch|class="[^"]*jp-locale/);
}

interface Mail {
  Subject: string;
  Text: string;
  HTML: string;
}

/** Wait for the (only) mail Keycloak sends to `email`, then read it. */
async function mailTo(request: APIRequestContext, email: string): Promise<Mail> {
  let id = '';
  await expect
    .poll(async () => {
      const res = await request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
      const list = (await res.json()) as { messages?: Array<{ ID: string }> };
      id = list.messages?.[0]?.ID ?? '';
      return id;
    }, { message: `a mail to ${email}`, timeout: 15_000 })
    .not.toBe('');
  const msg = (await (await request.get(`${MAILPIT_URL}/api/v1/message/${id}`)).json()) as Mail;
  return { Subject: msg.Subject, Text: msg.Text, HTML: msg.HTML };
}

/** "Forgot your password?": the reset form, the address typed in, Keycloak's mail. Starts from `url`. */
async function requestReset(page: Page, url: string, email: string) {
  await page.goto(url);
  const username = page.locator('input[name="username"]');
  await expect(username).toBeVisible();
  await username.fill(email);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
    username.press('Enter'),
  ]);
  await page.waitForLoadState('domcontentloaded');
  // The password step has the "forgot password" link; follow it (the page is in the language under test).
  await page.locator('a[href*="reset-credentials"]').first().click();
  const reset = page.locator('input[name="username"]');
  await expect(reset).toBeVisible();
  await reset.fill(email);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
    reset.press('Enter'),
  ]);
}

function expectMailIn(mail: Mail, lang: Lang) {
  expect(mail.Subject).toBe(TEXT[lang].resetSubject);
  expect(mail.HTML, 'the branded HTML part declares its language').toContain(`<html lang="${lang}"`);
  // The other language's subject must not leak into the body.
  const other: Lang = lang === 'es' ? 'en' : 'es';
  expect(mail.Text).not.toContain(TEXT[other].resetSubject);
}

test.describe('Keycloak language follows the browser (real Keycloak + Mailpit)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async ({ request, page }) => {
    const realm = await probe(request, `${KEYCLOAK_URL}/realms/${REALM}`);
    const mail = await probe(request, `${MAILPIT_URL}/api/v1/messages?limit=1`);
    const up = !!realm?.ok() && !!mail?.ok() && HAS_ADMIN;
    test.fixme(!up && !REQUIRE_KC, 'needs Keycloak, Mailpit and KC_ADMIN_CLIENT_ID/SECRET (throwaway Keycloak); CI runs it in keycloak-flow.yml');
    expect(realm?.ok(), `realm ${REALM}: ${probeReport(`${KEYCLOAK_URL}/realms/${REALM}`)}`).toBe(true);
    expect(mail?.ok(), `Mailpit: ${probeReport(`${MAILPIT_URL}/api/v1/messages?limit=1`)}`).toBe(true);
    expect(HAS_ADMIN, 'KC_ADMIN_CLIENT_ID/SECRET').toBe(true);
    await page.route(`${APP_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'app' }));
  });

  test('with no Accept-Language the default is English (the realm default locale)', async ({ browser }) => {
    const page = await render(browser, loginUrl(), undefined);
    expect([page.lang, page.title]).toEqual(['en', TEXT.en.signIn]);
  });

  // (a) and (b): Accept-Language decides, English when nothing supported is asked for.
  const BROWSERS: Array<[string, string | undefined, Lang]> = [
    ['es-AR', 'es-AR', 'es'],
    ['es-AR with weights', 'es-AR,es;q=0.9,en;q=0.8', 'es'],
    ['es', 'es', 'es'],
    ['es-ES', 'es-ES,es;q=0.9', 'es'],
    ['fr first, es second', 'fr-FR,fr;q=0.9,es;q=0.5', 'es'],
    ['en-US', 'en-US,en;q=0.9', 'en'],
    ['en first, es second', 'en,es;q=0.9', 'en'],
    ['fr', 'fr-FR,fr;q=0.9', 'en'],
    ['de and pt', 'de-DE,de;q=0.9,pt-BR;q=0.8', 'en'],
    ['no header at all', undefined, 'en'],
  ];
  for (const [label, header, lang] of BROWSERS) {
    test(`Accept-Language ${label}: login and registration pages in ${lang}, no language dropdown`, async ({ browser }) => {
      const login = await render(browser, loginUrl(), header);
      expect(login.lang).toBe(TEXT[lang].lang);
      expect(login.title).toBe(TEXT[lang].signIn);
      expectNoLanguageDropdown(login.html);

      const registration = await render(browser, registerUrl(), header);
      expect(registration.lang).toBe(TEXT[lang].lang);
      expect(registration.title).toBe(TEXT[lang].register);
      expectNoLanguageDropdown(registration.html);
    });
  }

  test('a real browser set to es-AR sees Spanish; en-US and fr-FR see English', async ({ browser }) => {
    for (const [locale, lang] of [['es-AR', 'es'], ['en-US', 'en'], ['fr-FR', 'en']] as const) {
      const context = await browser.newContext({ locale });
      const page = await context.newPage();
      await page.goto(loginUrl());
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.locator('#kc-page-title')).toHaveText(TEXT[lang].signIn);
      await expect(page.locator('#kc-locale, [id^="language-"]'), 'no language dropdown').toHaveCount(0);
      await context.close();
    }
  });

  // Keycloak's own e-mail follows the browser session that triggered it when the user has no saved language.
  for (const [locale, lang] of [['es-AR', 'es'], ['en-US', 'en'], ['fr-FR', 'en']] as const) {
    test(`password-reset e-mail for a user with no saved language, browser ${locale}: ${lang}`, async ({ browser, request, kcAdmin }) => {
      const email = uniqueEmail(`i18n-mail-${locale}`);
      await kcAdmin.createUser(email, PASSWORD);
      await kcAdmin.clearRequiredActions(email);
      const context = await browser.newContext({ locale });
      try {
        await context.route(`${APP_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'app' }));
        const page = await context.newPage();
        await requestReset(page, loginUrl(), email);
        expectMailIn(await mailTo(request, email), lang);
      } finally {
        await context.close();
        await kcAdmin.deleteUser(email);
      }
    });
  }

  // (c) the user's saved language beats the browser, for mail and for the pages after the user is known.
  for (const [saved, locale] of [['es', 'en-US'], ['es', 'fr-FR'], ['en', 'es-AR']] as const) {
    test(`a user whose locale attribute is ${saved} gets ${saved} mail and pages with a ${locale} browser`, async ({ browser, request, kcAdmin }) => {
      const email = uniqueEmail(`i18n-user-${saved}`);
      await kcAdmin.createUser(email, PASSWORD);
      await kcAdmin.clearRequiredActions(email);
      await kcAdmin.setUserLocale(email, saved);
      const context = await browser.newContext({ locale });
      try {
        await context.route(`${APP_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'app' }));
        const page = await context.newPage();

        // The username step cannot know the user yet: it follows the browser. The next step follows the user.
        await page.goto(loginUrl());
        const browserLang: Lang = locale === 'es-AR' ? 'es' : 'en';
        await expect(page.locator('#kc-page-title')).toHaveText(TEXT[browserLang].signIn);
        await page.locator('input[name="username"]').fill(email);
        await Promise.all([
          page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
          page.locator('input[name="username"]').press('Enter'),
        ]);
        await expect(page.locator('#kc-page-title')).toHaveText(TEXT[saved].password);
        await expect(page.locator('html')).toHaveAttribute('lang', saved);

        await page.locator('a[href*="reset-credentials"]').first().click();
        const reset = page.locator('input[name="username"]');
        await reset.fill(email);
        await Promise.all([
          page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
          reset.press('Enter'),
        ]);
        expectMailIn(await mailTo(request, email), saved);
      } finally {
        await context.close();
        await kcAdmin.deleteUser(email);
      }
    });
  }

  // (d) an explicit choice for the session wins over the browser.
  test('ui_locales on the authorize request wins over Accept-Language, on the login and registration pages', async ({ browser }) => {
    const toSpanish = await render(browser, loginUrl('&ui_locales=es'), 'en-US,en;q=0.9');
    expect([toSpanish.lang, toSpanish.title]).toEqual(['es', TEXT.es.signIn]);
    const toEnglish = await render(browser, loginUrl('&ui_locales=en'), 'es-AR,es;q=0.9');
    expect([toEnglish.lang, toEnglish.title]).toEqual(['en', TEXT.en.signIn]);
    const registration = await render(browser, registerUrl('&ui_locales=es'), 'en-US');
    expect([registration.lang, registration.title]).toEqual(['es', TEXT.es.register]);
    // A list is read in order, unsupported tags skipped.
    const list = await render(browser, loginUrl('&ui_locales=fr%20es'), 'en-US');
    expect([list.lang, list.title]).toEqual(['es', TEXT.es.signIn]);
    expectNoLanguageDropdown(toSpanish.html);
  });

  test('kc_locale on the login page URL wins over Accept-Language for the rest of the session', async ({ browser }) => {
    const context = await browser.newContext({ locale: 'en-US' });
    try {
      const page = await context.newPage();
      await page.goto(loginUrl());
      await expect(page.locator('#kc-page-title')).toHaveText(TEXT.en.signIn);
      const action = await page.locator('form').first().getAttribute('action');
      expect(action, 'the login form posts to login-actions/authenticate').toContain('/login-actions/authenticate');
      await page.goto(`${action}&kc_locale=es`);
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
      await expect(page.locator('#kc-page-title')).toHaveText(TEXT.es.signIn);
      // Keycloak remembers the choice in its locale cookie: the next page of the session stays Spanish.
      await page.reload();
      await expect(page.locator('#kc-page-title')).toHaveText(TEXT.es.signIn);
    } finally {
      await context.close();
    }
  });

  test('the saved language of a user outranks ui_locales once the user is known (the request only decides until then)', async ({ browser, kcAdmin }) => {
    const email = uniqueEmail('i18n-ui-vs-saved');
    await kcAdmin.createUser(email, PASSWORD);
    await kcAdmin.clearRequiredActions(email);
    await kcAdmin.setUserLocale(email, 'es');
    const context = await browser.newContext({ locale: 'es-AR' });
    try {
      const page = await context.newPage();
      await page.goto(loginUrl('&ui_locales=en'));
      await expect(page.locator('#kc-page-title'), 'username step: the request decides').toHaveText(TEXT.en.signIn);
      await page.locator('input[name="username"]').fill(email);
      await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
        page.locator('input[name="username"]').press('Enter'),
      ]);
      await expect(page.locator('#kc-page-title'), 'password step: the user decides').toHaveText(TEXT.es.password);
    } finally {
      await context.close();
      await kcAdmin.deleteUser(email);
    }
  });

  test('ui_locales=es makes the e-mail of a user with no saved language Spanish, whatever the browser says', async ({ browser, request, kcAdmin }) => {
    const email = uniqueEmail('i18n-ui-locales');
    await kcAdmin.createUser(email, PASSWORD);
    await kcAdmin.clearRequiredActions(email);
    const context = await browser.newContext({ locale: 'en-US' });
    try {
      await context.route(`${APP_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'app' }));
      const page = await context.newPage();
      await requestReset(page, loginUrl('&ui_locales=es'), email);
      expectMailIn(await mailTo(request, email), 'es');
    } finally {
      await context.close();
      await kcAdmin.deleteUser(email);
    }
  });
});
