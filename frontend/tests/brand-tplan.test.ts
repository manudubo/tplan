// Brand = TPlan: the owner's logo, the product name, the PWA identity and the Keycloak clone that carries them.
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { en as enCore } from '@/i18n/catalog/en/core';
import { en as enSite } from '@/i18n/catalog/en/site';
import { es as esCore } from '@/i18n/catalog/es/core';
import { BRAND_LOGO, BRAND_LOGO_URL } from '@/components/Navbar';

const root = resolve(__dirname, '..');
const repo = resolve(root, '..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');

describe('TPlan logo asset', () => {
  const svg = read('src/assets/brand/tplan-logo.svg');
  it('is one colour (currentColor), has the owner aspect and a name', () => {
    expect(svg).toContain('fill="currentColor"');
    expect(svg).toContain('viewBox="0 0 1657 638"');
    expect(svg).toContain('aria-label="TPlan"');
    expect(svg).not.toMatch(/#[0-9a-f]{3,6}|rgb\(/i);
  });
  it('the navbar paints the file as a mask: decorative, no markup weight, same file as the source', () => {
    expect(BRAND_LOGO).toBe('<span class="brand-logo" aria-hidden="true"></span>');
    expect(BRAND_LOGO_URL).toMatch(/brand\/tplan-logo\.svg$/);
    expect(read('public/brand/tplan-logo.svg')).toBe(svg);
  });
  it('the service worker precaches the logo so the top bar is complete offline', () => {
    expect(read('public/sw.js')).toContain("'./brand/tplan-logo.svg'");
  });
  it('the top bar logo is a fixed-height, aspect-correct mask over the text colour', async () => {
    await import('@/components/Navbar');
    const nav = document.createElement('travel-nav');
    document.body.append(nav);
    const css = nav.shadowRoot!.querySelector('style')!.textContent!;
    expect(css).toMatch(/\.brand-logo \{[^}]*height: 30px;[^}]*aspect-ratio: 1657 \/ 638;[^}]*background-color: var\(--jp-text\);[^}]*mask: url\(/);
    expect(css).toContain('.nav-brand:hover .brand-logo');
  });
});

describe('the brand string', () => {
  it('is TPlan in both languages, in the nav and the Home link', () => {
    expect(enCore['nav.brand']).toBe('TPlan');
    expect(esCore['nav.brand']).toBe('TPlan');
    expect(enCore['nav.goHome']).toBe('TPlan, go to home');
    expect(esCore['nav.goHome']).toBe('TPlan, ir al inicio');
    expect(enSite['site.brand']).toBe('TPlan');
  });
  it('no page, catalog or manifest still says Japan Trip or Travel Planner', () => {
    const files = [
      ...readdirSync(root).filter((f) => f.endsWith('.html')),
      ...['en', 'es'].flatMap((l) => readdirSync(resolve(root, `src/i18n/catalog/${l}`)).map((f) => `src/i18n/catalog/${l}/${f}`)),
      'public/manifest.json',
      'src/components/Navbar.ts',
    ];
    for (const f of files) expect(read(f), f).not.toMatch(/Japan Trip|Travel Planner/);
  });
});

describe('PWA identity', () => {
  const manifest = JSON.parse(read('public/manifest.json')) as { name: string; short_name: string; description: string };
  it('the manifest names the app TPlan', () => {
    expect(manifest.name).toBe('TPlan');
    expect(manifest.short_name).toBe('TPlan');
    expect(manifest.description).toContain('TPlan');
  });
  it('every shell page declares the 48px favicon next to the touch icon, and the file exists', () => {
    const pages = readdirSync(root).filter((f) => f.endsWith('.html') && read(f).includes('apple-touch-icon'));
    expect(pages.length).toBeGreaterThanOrEqual(8);
    for (const p of pages) expect(read(p), p).toContain('<link rel="icon" type="image/png" sizes="48x48" href="icons/favicon-48.png">');
    expect(existsSync(resolve(root, 'public/icons/favicon-48.png'))).toBe(true);
  });
});

describe('Keycloak clone japan-trip-v3', () => {
  const v3 = resolve(repo, 'keycloak/themes/japan-trip-v3');
  const template = readFileSync(resolve(v3, 'login/template.ftl'), 'utf8');
  it('the login header is the TPlan logo with the name as hidden text', () => {
    expect(template).toContain('class="jp-brand__logo" viewBox="0 0 1657 638"');
    expect(template).toContain('sr-only">TPlan</div>');
  });
  it('the e-mail wordmark and the text template say TPlan', () => {
    expect(readFileSync(resolve(v3, 'email/html/template.ftl'), 'utf8')).toContain('"brand":"TPlan"');
    expect(readFileSync(resolve(v3, 'email/text/template.ftl'), 'utf8')).toContain('<#assign brand = "TPlan">');
  });
  it('v1 and v2 are untouched by the rename (rollback targets)', () => {
    expect(readFileSync(resolve(repo, 'keycloak/themes/japan-trip-v2/login/template.ftl'), 'utf8')).toContain("realm.displayName!'Japan Trip'");
  });
  it('the realm points at the TPlan theme through ONE local (rollback = one line), for login and e-mail', () => {
    const tf = readFileSync(resolve(repo, 'terraform/keycloak/main.tf'), 'utf8');
    expect(tf).toMatch(/active_login_theme\s*=\s*"japan-trip-v6"/); // K-02 a K-04 (ronda 4); v5 is the rollback target
    expect(tf).toMatch(/login_theme\s*=\s*local\.active_login_theme/);
    expect(tf).toMatch(/email_theme\s*=\s*local\.active_login_theme/);
    expect(tf).toMatch(/display_name\s*=\s*"TPlan"/);
    // v1 and v2 stay in the image and selectable (the pointer is the only thing that moves).
    for (const v of ['japan-trip', 'japan-trip-v2', 'japan-trip-v3', 'japan-trip-v4', 'japan-trip-v5', 'japan-trip-v6']) expect(() => readFileSync(resolve(repo, 'keycloak/themes', v, 'login/template.ftl'))).not.toThrow();
  });
});

describe('Keycloak clone japan-trip-v4 (V4-06)', () => {
  const v4 = resolve(repo, 'keycloak/themes/japan-trip-v4');
  it('keeps the TPlan header and e-mail name, and v3 is untouched (rollback target)', () => {
    expect(readFileSync(resolve(v4, 'login/template.ftl'), 'utf8')).toContain('class="jp-brand__logo" viewBox="0 0 1657 638"');
    expect(readFileSync(resolve(v4, 'email/html/template.ftl'), 'utf8')).toContain('"brand":"TPlan"');
    const v3css = readFileSync(resolve(repo, 'keycloak/themes/japan-trip-v3/login/resources/css/login.css'), 'utf8');
    expect(v3css).toMatch(/\.jp-user__name \{[^}]*overflow-wrap: anywhere/);
    expect(readFileSync(resolve(repo, 'keycloak/themes/japan-trip-v3/login/template.ftl'), 'utf8')).not.toContain('jp-use-password');
  });
});
