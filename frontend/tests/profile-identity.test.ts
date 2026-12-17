// R-01 / UX-06 (round 4, docs/design/ux-ronda-4/heuristica-wcag22.md): the profile said the same e-mail up to five times
// (title, subtitle, Name, Email, Username) and moved the page when it arrived (CLS 0.27 to 0.32 in annex 01).
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { showUsernameRow, usernameToShow } from '@/modules/profileUsername';
import { en } from '@/i18n/catalog/en/profile';
import { es } from '@/i18n/catalog/es/profile';

const html = readFileSync(resolve(__dirname, '../profile.html'), 'utf8');
const ts = readFileSync(resolve(__dirname, '../src/pages/profile.ts'), 'utf8');
const css = readFileSync(resolve(__dirname, '../src/styles/account.css'), 'utf8');
const body = (): void => { document.body.innerHTML = html.slice(html.indexOf('<body'), html.indexOf('</body>')).replace(/^<body[^>]*>/, ''); };

afterEach(() => { document.body.innerHTML = ''; });

describe('profile: the e-mail once (R-01, UX-06)', () => {
  it('the account list has no Email row: the e-mail is the line under the title', () => {
    body();
    expect(document.getElementById('profile-email')).not.toBeNull();
    expect(document.getElementById('info-email')).toBeNull();
    expect([...document.querySelectorAll('.profile-dl dt')].map((d) => d.getAttribute('data-i18n'))).toEqual([
      'profile.info.name', 'profile.info.username', 'profile.info.password',
    ]);
  });

  it('the Username row starts hidden, so nothing moves when the token says it equals the e-mail', () => {
    body();
    const rows = [...document.querySelectorAll<HTMLElement>('[data-username-row]')];
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.hidden)).toBe(true);
  });

  it('shows the username only when it is not the e-mail', () => {
    expect(usernameToShow('ana@example.test', 'Ana@Example.test ')).toBeNull();
    expect(usernameToShow('', 'ana@example.test')).toBeNull();
    expect(usernameToShow(undefined, 'ana@example.test')).toBeNull();
    expect(usernameToShow('anita', 'ana@example.test')).toBe('anita');
    body();
    showUsernameRow('anita', 'ana@example.test');
    expect(document.getElementById('info-username')!.textContent).toBe('anita');
    expect([...document.querySelectorAll<HTMLElement>('[data-username-row]')].every((r) => !r.hidden)).toBe(true);
    showUsernameRow('ana@example.test', 'ana@example.test');
    expect([...document.querySelectorAll<HTMLElement>('[data-username-row]')].every((r) => r.hidden)).toBe(true);
  });

  it('with no name the title stays "My profile" and Name says so, instead of repeating the username (the e-mail)', () => {
    expect(ts).toContain("setText('profile-name', name || t('profile.title'));");
    expect(ts).toContain("setText('info-name', name || t('profile.info.noName'));");
    expect(ts).not.toContain('cleanPersonName(info.name) || info.preferredUsername');
    expect(en['profile.info.noName']).toBe('No name');
    expect(es['profile.info.noName']).toBe('Sin nombre');
  });

  it('the e-mail line keeps its height before the token is read (no layout shift)', () => {
    expect(css).toMatch(/#profile-email \{\s*min-height: 1\.5em;\s*min-height: 1lh;\s*\}/);
  });
});
