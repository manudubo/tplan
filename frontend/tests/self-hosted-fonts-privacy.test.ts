// @vitest-environment node
// PRIV-01: Inter is served from this site (no request to Google Fonts from the app or the Keycloak theme),
// and every page links the privacy page.
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';

const root = resolve(__dirname, '..');
const repo = resolve(root, '..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');
const pages = readdirSync(root).filter((f) => f.endsWith('.html'));

/** Every url(...) of the @font-face rules in a stylesheet, resolved against that stylesheet. */
function fontFiles(cssPath: string): string[] {
  const css = readFileSync(cssPath, 'utf8');
  const faces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
  return faces
    .filter((f) => /font-family:\s*'Inter'/.test(f))
    .flatMap((f) => [...f.matchAll(/url\('([^']+)'\)/g)].map((m) => resolve(dirname(cssPath), m[1]!)));
}

describe('self-hosted Inter', () => {
  it('no page, stylesheet or Keycloak template asks Google for fonts', () => {
    const files = [
      ...pages.map((p) => resolve(root, p)),
      resolve(root, 'src/styles/core.css'),
      ...['japan-trip', 'japan-trip-v2'].flatMap((t) => [
        resolve(repo, `keycloak/themes/${t}/login/template.ftl`),
        resolve(repo, `keycloak/themes/${t}/login/resources/css/login.css`),
        resolve(repo, `keycloak/themes/${t}/account/resources/css/account.css`),
      ]),
    ];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    }
  });

  it.each([
    ['the app', resolve(root, 'src/styles/core.css')],
    ['the login theme', resolve(repo, 'keycloak/themes/japan-trip/login/resources/css/login.css')],
    ['the account theme', resolve(repo, 'keycloak/themes/japan-trip/account/resources/css/account.css')],
    ['the login theme (v2)', resolve(repo, 'keycloak/themes/japan-trip-v2/login/resources/css/login.css')],
    ['the account theme (v2)', resolve(repo, 'keycloak/themes/japan-trip-v2/account/resources/css/account.css')],
  ])('%s declares four weights in latin and latin-ext, and the woff2 files exist with the OFL next to them', (_n, css) => {
    const urls = fontFiles(css);
    expect(urls).toHaveLength(8);
    for (const u of urls) {
      expect(u).toMatch(/\.woff2$/);
      expect(existsSync(u), u).toBe(true);
      // WOFF2 magic number, so a placeholder or an HTML error page saved as .woff2 is caught.
      expect(readFileSync(u).subarray(0, 4).toString('latin1'), u).toBe('wOF2');
    }
    expect(readFileSync(resolve(dirname(urls[0]!), 'OFL.txt'), 'utf8')).toContain('SIL OPEN FONT LICENSE Version 1.1');
  });
});

describe('privacy page', () => {
  const html = read('privacy.html');

  it('is a Vite entry with the shared shell', () => {
    expect(read('vite.config.ts')).toMatch(/privacy:\s*resolve\(__dirname, 'privacy\.html'\)/);
    expect(html).toContain('<script type="module" src="/src/pages/privacy.ts"></script>');
    expect(html).toMatch(/<html lang="en">/);
    expect(html).toContain('<a href="#main-content" class="skip-link"');
    expect(html).toContain('class="focus-bar"');
    expect(html).not.toContain('<travel-nav');
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html.match(/<h1\b/g)).toHaveLength(1);
  });

  it('says what it stores, that it has no analytics, and how to ask for deletion', () => {
    expect(html).toMatch(/e-mail address/);
    expect(html).toMatch(/trips/i);
    expect(html).toMatch(/No analytics/);
    expect(html).toMatch(/contact the person who/);
  });

  it('states what happens to backups, logs, the e-mail provider, deletion and export (ACC-01)', () => {
    expect(html).toMatch(/Delete my account/);
    expect(html).toMatch(/Download my data/);
    expect(html).toMatch(/last 14/);
    expect(html).toMatch(/up to 14 days/);
    expect(html).toMatch(/e-mail provider/);
    expect(html).toMatch(/Deleting your account does not rewrite the logs/);
    expect(html).toMatch(/random identifier/);
    // The page and the operator docs make the same promise: change them together.
    expect(read('../docs/SELF-HOSTING.md')).toMatch(/BACKUP_KEEP=14/);
    expect(read('account-deleted.html')).toMatch(/up to 14 days/);
  });

  it('has no inline script except the theme bootstrap and no third-party script', () => {
    const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => !/\bsrc=/.test(m[1]!));
    expect(inline).toHaveLength(1);
    expect(html).not.toMatch(/<script[^>]+src="https?:/);
  });

  it('is linked from the footer of every other page', () => {
    for (const p of pages.filter((f) => f !== 'privacy.html')) {
      // Migrated pages (I18N-01) mark the link text for the catalog with data-i18n.
      expect(read(p), p).toMatch(/<footer class="site-footer"(?: data-compact)?><a href="privacy\.html"(?: data-i18n="common\.privacy")?>Privacy<\/a><\/footer>/);
    }
  });
});
