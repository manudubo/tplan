// @vitest-environment node
// AQ-02: the checklist on recover.html / the change-password dialog must agree with the server.
// Pure policy file only (no backend infrastructure) is imported, in a test: the bundle never sees it.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, passwordProblem } from '../../backend/src/auth/password-policy';
import { checkPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@/auth/passwordRules';

const EMAIL = 'ana@example.com';

/** Every rule that is about the password itself (confirmation is a client-only convenience). */
function checklistAccepts(password: string, email = EMAIL): boolean {
  return checkPassword(password, password, email).every((r) => r.met);
}

const cases: Array<[string, string]> = [
  ['12 spaces (audit case 1)', ' '.repeat(12)],
  ['contains the e-mail (audit case 2)', 'prefix-ana@example.com'],
  ['full-width e-mail (audit case 3)', 'ＡＮＡ＠ＥＸＡＭＰＬＥ．ＣＯＭ'],
  ['NUL after 11 digits (audit case 4)', '12345678901\u0000'],
  ['the e-mail itself', 'ana@example.com'],
  ['the e-mail, upper case', 'ANA@Example.com'],
  ['padded e-mail', '  ana@example.com  '],
  ['part of the e-mail, padded to 12', '  ana@exa   '],
  ['a 12-char piece of the e-mail', 'ana@example.'],
  ['fine passphrase', 'correct horse battery staple'],
  ['11 chars', 'a'.repeat(11)],
  ['12 chars', 'a'.repeat(12)],
  ['128 chars', 'a'.repeat(128)],
  ['129 chars', 'a'.repeat(129)],
  ['12 emoji (12 code points)', '😀'.repeat(12)],
  ['11 emoji', '😀'.repeat(11)],
  ['leading/trailing spaces around a good password', '  correct horse battery  '],
  ['e-mail with a suffix', 'ana@example.com!!'],
  ['tab-only 12', '\t'.repeat(12)],
];

describe('checklist vs server policy (backend/src/auth/password-policy.ts)', () => {
  it.each(cases)('%s', (_label, password) => {
    expect(checklistAccepts(password), JSON.stringify(password)).toBe(passwordProblem(password, EMAIL) === null);
  });

  it('agrees when no e-mail is known', () => {
    for (const [, password] of cases) {
      expect(checklistAccepts(password, ''), JSON.stringify(password)).toBe(passwordProblem(password, '') === null);
    }
  });

  it('shares the length limits', () => {
    expect([MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH]).toEqual([PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH]);
  });

  it('the production Keycloak policy asks for the same length and no e-mail (terraform/keycloak/main.tf)', () => {
    const tf = readFileSync(resolve(__dirname, '../../terraform/keycloak/main.tf'), 'utf8');
    const production = /local\.production\s*\?\s*"([^"]+)"/.exec(tf)?.[1] ?? '';
    expect(production).toContain(`length(${PASSWORD_MIN_LENGTH})`);
    expect(production).toContain(`maxLength(${PASSWORD_MAX_LENGTH})`);
    expect(production).toContain('notEmail');
  });
});
