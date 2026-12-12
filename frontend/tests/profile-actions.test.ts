// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A click on "Change password" or "Add passkey" while the profile was still loading was lost: the name and
 * e-mail are on screen from the token at once, but the handlers used to be added after two network waits
 * (user record, passkeys). The buttons now start disabled and are enabled together with their handlers,
 * before any wait.
 */
const html = readFileSync(resolve(__dirname, '../profile.html'), 'utf8');
const src = readFileSync(resolve(__dirname, '../src/pages/profile.ts'), 'utf8');

describe('profile actions', () => {
  it.each(['btn-change-password', 'btn-add-passkey'])('%s starts disabled in the markup', (id) => {
    const tag = html.match(new RegExp(`<button id="${id}"[^>]*>`))?.[0] ?? '';
    expect(tag, id).toMatch(/\sdisabled(\s|>)/);
  });

  it('wires and enables the actions before the first network wait of loadProfile', () => {
    const body = src.slice(src.indexOf('async function loadProfile'));
    const wire = body.indexOf('wireActions();');
    expect(wire).toBeGreaterThan(-1);
    for (const wait of ['await getMe()', 'await loadPasskeys()']) {
      expect(body.indexOf(wait), wait).toBeGreaterThan(wire);
    }
    const fn = src.slice(src.indexOf('function wireActions'), src.indexOf('async function loadProfile'));
    expect(fn).toMatch(/addEventListener\('click', changePassword\)/);
    expect(fn).toMatch(/change\.disabled = false/);
    expect(fn).toMatch(/add\.disabled = false/);
  });
});
