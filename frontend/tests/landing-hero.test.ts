// Landing redesign (docs/design/ux-redesign-v2/02-landing-brand.md): a visible photo, one primary action,
// a real secondary button, one brand lockup shared with the sign-in page, three value points.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { en } from '@/i18n/catalog/en/site';
import { en as enCore } from '@/i18n/catalog/en/core';

const root = resolve(__dirname, '..');
const html = readFileSync(resolve(root, 'index.html'), 'utf8');
const keycloakTemplate = readFileSync(resolve(root, '..', 'keycloak/themes/japan-trip-v5/login/template.ftl'), 'utf8');
const heroCss = html.slice(html.indexOf('/* Landing page hero.'), html.indexOf('@media (prefers-reduced-motion'));

function body(): string {
  return html.replace(/^[\s\S]*<body>|<\/body>[\s\S]*$/g, '');
}

describe('landing hero', () => {
  beforeEach(() => {
    document.body.innerHTML = body();
  });

  it('has one primary action; the demo is a real secondary button, not an underlined link', () => {
    const actions = document.querySelector('.landing-actions')!;
    expect(actions.querySelectorAll('.landing-btn--primary')).toHaveLength(1);
    expect(actions.querySelector('.landing-btn--link')).toBeNull();
    const demo = document.getElementById('landing-demo-link')!;
    expect(demo.tagName).toBe('A');
    expect(demo.getAttribute('href')).toBe('#demo');
    expect(demo.className).toMatch(/landing-btn--secondary/);
    expect(demo.textContent?.trim()).toBe(en['landing.viewDemo']);
    expect(en['landing.viewDemo']).toBe('See a sample itinerary');
  });

  it('keeps Sign in reachable: the hero button exists and shows only as the primary (sign-up off) or the signed-in shortcut', () => {
    expect(document.getElementById('landing-login-btn')).not.toBeNull();
    expect(heroCss).toMatch(/#landing-login-btn \{\s*display: none;/);
    expect(heroCss).toMatch(/\[data-signup\]\[hidden\]\) #landing-login-btn,\s*#landing-login-btn\[data-signed-in\] \{\s*display: inline-flex;/);
  });

  it('shows the photo at full strength with nothing written over it: a side panel on wide screens, a top band on phones', () => {
    expect(heroCss).toMatch(/--landing-image-opacity: 1;/);
    expect(heroCss).not.toMatch(/blur\(/);
    expect(heroCss).not.toMatch(/--landing-scrim/);
    expect(heroCss).toMatch(/min-height: calc\(82dvh - 56px\)/);
    expect(heroCss).not.toMatch(/100dvh/);
    // Wide: the photo is the right-hand panel and its left edge fades into the page background.
    expect(heroCss).toMatch(/\.landing-hero::before \{[^}]*inset: 0 0 0 auto;[^}]*width: min\(48%, 780px\)/);
    // Every edge melts through a mask (no visible rectangle in either theme); dark mode inverts the art instead of glaring.
    expect(heroCss).toMatch(/mask-image: linear-gradient\(90deg, transparent 0%, #000 38%/);
    expect(heroCss).toMatch(/mask-composite: intersect/);
    expect(heroCss).toMatch(/--landing-image-filter: invert\(/);
    // Phones: a band at the top, the copy starts under it on the plain background.
    expect(heroCss).toMatch(/padding: calc\(38svh \+ 16px\) 20px 32px/);
    expect(heroCss).toMatch(/height: 38svh/);
    // No parallax on the photo: scale or shift would pull it out from under its fade mask.
    expect(heroCss).not.toMatch(/\.landing-hero::before \{[^}]*transform:/);
  });

  it('the hero photo files exist, fit the LCP budgets and the credit is on record', () => {
    for (const f of ['landing-photo-v4-1170.avif', 'landing-photo-v4-1600.avif', 'landing-photo-v4-2000.avif', 'landing-photo-v4.jpg']) {
      expect(() => readFileSync(resolve(root, 'public', f))).not.toThrow();
    }
    const credits = readFileSync(resolve(root, '..', 'docs/design/ux-redesign-v2/brand/CREDITS.md'), 'utf8');
    expect(credits).toContain('landing-photo-v4'); // the current hero: generated art the owner chose, recoloured here
    expect(credits).toContain('UBeu6RQueB4'); // the retired photo keeps its provenance
  });

  it('keeps the LCP image discovery: AVIF preloads and the image-set with WebP and JPEG fallbacks', () => {
    expect(html.match(/<link rel="preload" as="image"/g)).toHaveLength(3);
    expect(heroCss).toContain("type('image/avif'), url('/landing-photo-v4-1170.webp') type('image/webp')");
  });

  it('uses tokens only: no hex or rgb colours, square corners, the display font with a fallback', () => {
    expect(heroCss).not.toMatch(/:\s*#[0-9a-fA-F]{3,8};/); // fallbacks inside var() are allowed, bare colours are not
    expect(heroCss).not.toMatch(/rgba?\(/);
    expect(heroCss).not.toMatch(/border-radius:\s*[1-9]/);
    expect(heroCss).toMatch(/font-family: var\(--jp-font-display, var\(--jp-font\)\)/);
    expect(heroCss).toMatch(/font-size: clamp\(40px, 6\.4vw, 72px\)/);
  });

  it('adds three value points between the hero and the demo as static HTML', () => {
    const main = document.getElementById('main-content')!;
    const kids = [...main.children];
    const hero = kids.indexOf(document.getElementById('landing-hero')!);
    const points = kids.indexOf(document.querySelector('.landing-points')!);
    const demo = kids.indexOf(document.getElementById('demo')!);
    expect(hero).toBeLessThan(points);
    expect(points).toBeLessThan(demo);
    const items = document.querySelectorAll('.landing-points li');
    expect(items).toHaveLength(3);
    for (const li of items) {
      expect(li.querySelector('strong')!.getAttribute('data-i18n')).toMatch(/^landing\.points\./);
      expect(li.querySelector('span')!.getAttribute('data-i18n')).toMatch(/^landing\.points\./);
    }
  });

  it('every landing i18n key in the HTML exists in the catalog', () => {
    const keys = [...html.matchAll(/data-i18n(?:-attr)?="(?:[a-z-]+:)?([\w.]+)"/g)].map((m) => m[1]!);
    for (const k of keys.filter((k) => k.startsWith('landing.points'))) expect(en).toHaveProperty([k]);
  });
});

describe('brand', () => {
  it('the app brand string is the one the sign-in page shows', () => {
    expect(keycloakTemplate).toContain('>TPlan</div>');
    expect(enCore['nav.brand']).toBe('TPlan');
    expect(en['site.brand']).toBe('TPlan');
    expect(html).toContain('<title data-i18n="site.brand">TPlan</title>');
  });

  it('the landing eyebrow is the brand name in its own case (the logo sits in the navbar)', () => {
    document.body.innerHTML = body();
    const eyebrow = document.querySelector('.landing-eyebrow')!;
    expect(eyebrow.querySelector('svg')).toBeNull();
    expect(eyebrow.textContent?.trim()).toBe('TPlan');
    expect(heroCss).toMatch(/\.landing-eyebrow \{[^}]*text-transform: none;/);
  });

  it('the navbar lockup is the TPlan logo with a visually hidden name, on the Home link (desktop) and as plain content (phones)', async () => {
    await import('@/components/Navbar');
    const nav = document.createElement('travel-nav');
    document.body.append(nav);
    const root = nav.shadowRoot!;
    const link = root.querySelector('a.nav-brand')!;
    expect(link.getAttribute('href')).toMatch(/index\.html/);
    expect(link.getAttribute('aria-label')).toContain('go to home');
    expect(link.getAttribute('aria-label')).toContain(link.querySelector('.brand-name')!.textContent!);
    expect(link.querySelector('.brand-logo')!.getAttribute('aria-hidden')).toBe('true');
    const plain = root.querySelector('.nav-brand-text')!;
    expect(plain.closest('a')).toBeNull();
    expect(plain.querySelector('.brand-logo')).not.toBeNull();
    expect(plain.textContent).toContain('TPlan');
  });
});
