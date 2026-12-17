// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Clone japan-trip-v6 (docs/practices/keycloak-theme-flow-versioning.md): the login-theme findings of the round 4
// heuristic review (docs/design/ux-ronda-4/heuristica-wcag22.md, view 10). v5 stays as it was (rollback target).
const repo = resolve(__dirname, '../..');
const login = (theme: string) => resolve(repo, 'keycloak/themes', theme, 'login');
const ftl = (theme: string) => readdirSync(login(theme)).filter((f) => f.endsWith('.ftl')).map((f) => [f, readFileSync(resolve(login(theme), f), 'utf8')] as const);
const read = (theme: string, f: string) => readFileSync(resolve(login(theme), f), 'utf8');

describe('japan-trip-v6: focus follows the document order (K-02, WCAG 2.4.3)', () => {
  it('no template sets a positive tabindex', () => {
    const positive = ftl('japan-trip-v6').flatMap(([f, src]) => [...src.matchAll(/tabindex="([1-9]\d*)"/gi)].map((m) => `${f}: tabindex="${m[1]}"`));
    expect(positive).toEqual([]);
  });

  it('on the password step "Show password" comes right after the field, and the way out is not last', () => {
    const src = read('japan-trip-v6', 'login-password.ftl');
    const field = src.indexOf('id="password"');
    const toggle = src.indexOf('data-password-toggle');
    const forgot = src.indexOf('loginResetCredentialsUrl');
    const submit = src.indexOf('id="kc-login"');
    expect(field).toBeGreaterThan(0);
    expect(toggle).toBeGreaterThan(field);
    expect(forgot).toBeGreaterThan(toggle);
    expect(submit).toBeGreaterThan(forgot); // the same order the screen shows: field, eye, "forgot", Sign in
  });

  it('v5 is untouched (rollback target)', () => {
    expect(read('japan-trip-v5', 'login-password.ftl')).toContain('<input tabindex="2" id="password"');
  });
});

describe('japan-trip-v6: the tab title names the screen (K-03, WCAG 2.4.2)', () => {
  const template = read('japan-trip-v6', 'template.ftl');
  const title = /<title>([\s\S]*?)<\/title>/.exec(template)?.[1] ?? '';

  it('the <title> uses the same header as the <h1>, followed by the brand', () => {
    expect(template).toMatch(/<#assign jpPageTitle><#nested "header"><\/#assign>/);
    expect(title).toContain('${jpPageTitle} · TPlan');
    expect(template).toContain('<h1 id="kc-page-title"><#nested "header"></h1>');
  });

  it('a header with markup, or none, falls back to the generic title (a <title> shows tags as text)', () => {
    expect(title).toMatch(/jpPageTitle\?markup_string\?contains\("<"\)/);
    expect(title).toMatch(/\$\{msg\("loginTitle",'TPlan'\)\}/);
  });

  it('prints the captured header without ?no_esc (it is already escaped markup)', () => {
    expect(title).not.toMatch(/no_esc/);
  });

  it('v5 is untouched (rollback target)', () => {
    expect(read('japan-trip-v5', 'template.ftl')).toContain(`<title>\${msg("loginTitle",'TPlan')}</title>`);
  });
});
