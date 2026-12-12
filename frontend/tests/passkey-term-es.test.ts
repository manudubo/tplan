// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

// PRD-05 (docs/audits/2026-12-12-auditoria-completa/14-contraste-produccion.md): the sign-in page said "clave de acceso"
// and the app said "passkey". One Spanish term everywhere the person reads: "passkey", the one the app already used.
// The frozen theme versions (rollback targets) keep their words; the newest clone and the app follow the rule.
const repo = resolve(__dirname, '../..');
const OTHER_TERM = /\b(clave|claves|llave|llaves) de acceso\b/i;

function walk(dir: string, keep: (f: string) => boolean): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === 'node_modules' ? [] : walk(p, keep);
    return keep(p) ? [p] : [];
  });
}

/** The newest theme version (japan-trip-vN with the highest N): the one every change goes into. */
function newestTheme(): string {
  const versions = readdirSync(resolve(repo, 'keycloak/themes'))
    .map((d) => /^japan-trip-v(\d+)$/.exec(d))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]));
  return `japan-trip-v${Math.max(...versions)}`;
}

function offenders(files: string[]): string[] {
  return files.flatMap((f) => readFileSync(f, 'utf8').split('\n')
    .map((line, i) => [line, i] as const)
    .filter(([line]) => OTHER_TERM.test(line))
    .map(([line, i]) => `${relative(repo, f)}:${i + 1}: ${line.trim()}`));
}

describe('one Spanish word for a passkey (PRD-05)', () => {
  it('the newest login and e-mail themes say "passkey", never "clave de acceso"', () => {
    const theme = newestTheme();
    expect(theme).toBe('japan-trip-v5'); // update with the next clone
    const files = ['login', 'email'].map((part) => resolve(repo, 'keycloak/themes', theme, part, 'messages/messages_es.properties'));
    expect(offenders(files)).toEqual([]);
    // The realm shows the newest version: the term is what the person reads, not only what is in the repository.
    expect(readFileSync(resolve(repo, 'terraform/keycloak/main.tf'), 'utf8')).toMatch(new RegExp(`active_login_theme\\s*=\\s*"${theme}"`));
    const login = readFileSync(files[0]!, 'utf8');
    for (const key of ['jpPasskeyContinue', 'jpPasskeyButton', 'webauthn-login-title', 'webauthn-registration-title', 'jpSignInSubtitle']) {
      expect(new RegExp(`^${key}=.*passkey`, 'im').test(login), key).toBe(true);
    }
  });

  it('the app (Spanish catalog, pages, server messages) says "passkey", never "clave de acceso"', () => {
    const files = [
      ...walk(resolve(repo, 'frontend/src'), (f) => /\.(ts|html)$/.test(f)),
      ...readdirSync(resolve(repo, 'frontend')).filter((f) => f.endsWith('.html')).map((f) => resolve(repo, 'frontend', f)),
      ...walk(resolve(repo, 'backend/src'), (f) => f.endsWith('.ts') && !f.endsWith('.test.ts')),
    ];
    expect(offenders(files)).toEqual([]);
    expect(readFileSync(resolve(repo, 'frontend/src/i18n/catalog/es/profile.ts'), 'utf8')).toContain("'profile.passkeys.title': 'Passkeys'");
  });
});
