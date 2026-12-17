// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Findings of the round 4 heuristic and WCAG 2.2 review in the landing, demo, dashboard, profile and recovery views
// (docs/design/ux-ronda-4/heuristica-wcag22.md). One describe per finding, each failing without its fix.
const src = (f: string) => readFileSync(resolve(__dirname, '..', f), 'utf8');

/** The body of the first rule whose selector line is exactly `selector {`. */
function rule(css: string, selector: string): string {
  const at = css.search(new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{`));
  expect(at, `${selector} not found`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', at);
  return css.slice(open + 1, css.indexOf('\n}', open));
}

describe('C-02: the fixed bottom bar never hides the focused control (WCAG 2.4.11)', () => {
  it('html reserves the bar height at the bottom of the scroll area on every page', () => {
    expect(rule(src('src/styles/core.css'), 'html')).toMatch(/scroll-padding-bottom: calc\(var\(--jp-bottomnav-h, 0px\) \+ var\(--jp-space-4\)\);/);
  });
});

describe('C-03 / UX-16: no keyboard shortcuts on a touch screen', () => {
  it('the search hint (arrows, Enter, Esc) is hidden where the primary pointer is a finger', () => {
    const css = src('src/components/searchPanelStyles.ts');
    expect(css).toMatch(/@media \(hover: none\) and \(pointer: coarse\) \{\s*\.keyboard-hint \{ display: none; \}\s*\}/);
  });
});

describe('C-04 / UX-22: with reduced motion the loading indicators still say something is happening', () => {
  const css = src('src/styles/core.css');
  const reduce = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce) {'));

  it('the bars pulse their opacity forever instead of freezing after one 0.01 ms run', () => {
    const body = rule(reduce, '  .loader::before, .loading-bar::before');
    expect(body).toContain('animation-name: jp-loading-pulse !important;');
    expect(body).toContain('animation-iteration-count: infinite !important;');
    expect(body).toMatch(/animation-duration: var\(--jp-loading-pulse\) !important;/);
    expect(body).toContain('transform: none;'); // no travel
    expect(reduce).toMatch(/:root \{ --jp-loading-pulse: 1500ms; \}/);
  });

  it('the pulse animates only opacity', () => {
    const kf = /@keyframes jp-loading-pulse \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(kf).toMatch(/opacity: 0\.35/);
    expect(kf.replace(/opacity/g, '')).not.toMatch(/[a-z-]+\s*:/);
  });
});

describe('L-01 / UX-04: on a short phone the landing shows its first action without scrolling', () => {
  const html = src('index.html');
  const at = html.indexOf('@media (max-width: 768px) and (max-height: 700px) {');
  const block = html.slice(at, html.indexOf('\n    }\n', at));

  it('the photo band shrinks to 24svh and the copy starts right under it', () => {
    expect(at).toBeGreaterThan(0);
    expect(block).toContain('.landing-hero { padding-top: calc(24svh + 12px); }');
    expect(block).toContain('.landing-hero::before { height: 24svh; }');
  });

  it('the headline is smaller there, and the block comes after the rules it overrides (same specificity: last wins)', () => {
    expect(block).toMatch(/\.landing-title \{ font-size: clamp\(30px, 9vw, 40px\);/);
    for (const base of ['.landing-hero {', '.landing-title {', '.landing-tagline {', '.landing-eyebrow {']) {
      const last = html.lastIndexOf(`\n    ${base}`, at);
      expect(last, base).toBeGreaterThan(0);
      expect(html.indexOf(`\n    ${base}`, at), `${base} again after the short-phone block`).toBe(-1);
    }
  });
});

describe('D-04 / UX-20: the hotel button of every demo city page has a name, not "H"', () => {
  const pages = ['tokyo', 'tokyo2', 'kyoto', 'osaka', 'hakone', 'nagoya', 'naoshima', 'takayama'];

  it.each(pages)('%s.html: aria-label from the catalog, like trip.html', (page) => {
    const button = /<button[^>]*id="hotel-btn"[^>]*>/.exec(src(`${page}.html`))?.[0] ?? '';
    expect(button).toMatch(/aria-label="Center map on hotel"/);
    expect(button).toMatch(/data-i18n-attr="[^"]*aria-label:city\.centerHotel/);
  });
});

describe('B-01 / UX-19: no link in the browser default blue', () => {
  it('core.css gives every link the accent ink at zero specificity', () => {
    expect(rule(src('src/styles/core.css'), ':where(a)')).toMatch(/^\s*color: var\(--jp-accent-text\);\s*$/);
  });

  it('the dashboard recovery link has no colour of its own that would bypass it', () => {
    const html = src('dashboard.html');
    expect(html).toContain('<p class="login-prompt-help" data-signup><a id="auth-recover-link" href="recover.html"');
    expect(html).not.toMatch(/#auth-recover-link\s*\{[^}]*color/);
  });
});

describe('N-02: in the "New trip" sheet the sticky action row never hides the focused field (WCAG 2.4.11)', () => {
  it('the sheet body holding the form reserves the row height, like the form error already did', () => {
    const css = src('src/styles/dashboard.css');
    expect(css).toContain('#create-trip-error { scroll-margin-bottom: 84px; }');
    // The row plus the home indicator on phones that have one (round 5 added the safe area).
    expect(css).toMatch(/\.jp-sheet__body:has\(#create-trip-form\) \{ scroll-padding-bottom: (84px|calc\(84px \+ env\(safe-area-inset-bottom, 0px\)\)); \}/);
    expect(css).toMatch(/\.create-trip-actions \{\s*position: sticky;\s*bottom: 0;/);
  });
});
