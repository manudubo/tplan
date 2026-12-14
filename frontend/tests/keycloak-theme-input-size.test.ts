// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// UX-KC-07: the Keycloak theme fields are as tall as the app's touch fields (44px).
const REPO = join(__dirname, '..', '..');
const THEMES = ['japan-trip', 'japan-trip-v2'] as const; // clone-and-version policy: the UI rules cover every theme version

function rule(css: string, selector: string): string {
  const start = css.indexOf(selector);
  expect(start, `${selector} not found`).toBeGreaterThanOrEqual(0);
  return css.slice(css.indexOf('{', start), css.indexOf('}', start));
}

describe.each(THEMES)('Keycloak theme input size (UX-KC-07): %s', (name) => {
  const THEME = join(REPO, 'keycloak/themes', name);
  it('login .jp-input keeps min-height 44px, 10px 12px padding and 16px type', () => {
    const body = rule(readFileSync(join(THEME, 'login/resources/css/login.css'), 'utf8'), '\n.jp-input {');
    expect(body).toMatch(/min-height:\s*44px/);
    expect(body).toMatch(/padding:\s*10px 12px/);
    expect(body).toMatch(/font-size:\s*16px/);
  });

  it('account text fields have the same 44px minimum', () => {
    const body = rule(readFileSync(join(THEME, 'account/resources/css/account.css'), 'utf8'), ':not([type="range"]),\nselect,\ntextarea {');
    expect(body).toMatch(/min-height:\s*44px/);
    expect(body).toMatch(/padding:\s*10px 12px/);
    expect(body).toMatch(/font-size:\s*16px/);
  });
});
