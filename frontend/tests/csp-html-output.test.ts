// @vitest-environment node
// Vite 8 escapes `'` as `&#39;` in the attributes of an injected tag; cspPlugin writes plain quotes back so
// the emitted pages read the same as before (build/cspPlugin.ts restoreCspQuotes), and checks the real build.
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { restoreCspQuotes } from '../build/cspPlugin';

const DIST = resolve(__dirname, '../dist');
const REQUIRE = process.env['BUNDLE_BUDGET_REQUIRE'] === '1';

describe('restoreCspQuotes', () => {
  it('turns the escaped quotes of the CSP meta back into plain ones, and touches nothing else', () => {
    const html =
      '<head><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;self&#39; &#39;sha256-abc=&#39;"><meta name="x" content="a &#39;b&#39;"></head>';
    expect(restoreCspQuotes(html)).toBe(
      `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'sha256-abc='"><meta name="x" content="a &#39;b&#39;"></head>`,
    );
  });

  it('leaves an already plain policy and a page without one alone', () => {
    const plain = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`;
    expect(restoreCspQuotes(plain)).toBe(plain);
    expect(restoreCspQuotes('<html></html>')).toBe('<html></html>');
  });
});

describe.skipIf(!existsSync(DIST) && !REQUIRE)('built pages', () => {
  it('every policy in dist reads with plain quotes', () => {
    const pages = existsSync(DIST) ? readdirSync(DIST).filter((f) => f.endsWith('.html')) : [];
    expect(pages.length).toBeGreaterThan(10);
    for (const file of pages) {
      const html = readFileSync(resolve(DIST, file), 'utf8');
      const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1];
      if (csp === undefined) continue; // silent-check-sso.html is a bare copied file with no policy
      expect(csp, file).not.toContain('&#39;');
      expect(csp, file).toContain("default-src 'none'");
    }
  });
});
