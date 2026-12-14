// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Clone japan-trip-v5 (docs/practices/keycloak-theme-flow-versioning.md): the changes of the production pass
// (docs/audits/2026-12-12-auditoria-completa/14-contraste-produccion.md). v4 stays as it was (rollback target).
const repo = resolve(__dirname, '../..');
const login = (theme: string) => resolve(repo, 'keycloak/themes', theme, 'login');
const ftl = (theme: string) => readdirSync(login(theme)).filter((f) => f.endsWith('.ftl')).map((f) => [f, readFileSync(resolve(login(theme), f), 'utf8')] as const);

/** The <input> that carries the "Remember me" checkbox, in every template that renders one. */
function rememberMeInputs(theme: string): Array<[string, string]> {
  return ftl(theme).flatMap(([f, src]) => [...src.matchAll(/<input[^>]*id="rememberMe"[^>]*>/g)].map((m) => [f, m[0]] as [string, string]));
}

describe('japan-trip-v5: "Remember me" is never ticked in advance (PRD-02)', () => {
  it('every template renders the box unticked, whatever Keycloak remembered from an earlier sign-in', () => {
    const inputs = rememberMeInputs('japan-trip-v5');
    expect(inputs.map(([f]) => f).sort()).toEqual(['login-username.ftl', 'login.ftl']);
    for (const [f, input] of inputs) {
      expect(input, f).not.toMatch(/checked/);
      expect(input, f).not.toMatch(/login\.rememberMe/);
    }
  });

  it('v4 is untouched (rollback target)', () => {
    for (const f of ['login.ftl', 'login-username.ftl']) {
      expect(readFileSync(resolve(login('japan-trip-v4'), f), 'utf8'), f).toContain('<#if login.rememberMe??> checked</#if>');
    }
  });
});
