import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// K-04 (round 4, docs/design/ux-ronda-4/heuristica-wcag22.md, WCAG 3.3.7): the e-mail typed on the sign-in step of the
// login theme is not asked again on "Create account". Only in the clone japan-trip-v6; v5 is the rollback target.
const script = (theme: string) => readFileSync(resolve(__dirname, `../../keycloak/themes/${theme}/login/resources/js/jp-login.js`), 'utf8');
const KEY = 'jp-register-email';

function signInStep(value: string): void {
  document.body.innerHTML = `<form id="kc-form-login"><input id="username" name="username" value="${value}"></form>
    <p id="kc-registration">No account? <a href="#register">Create account</a></p>`;
}
function registerStep(value = ''): HTMLInputElement {
  document.body.innerHTML = `<form id="kc-register-form"><input id="email" name="email" type="text" value="${value}"></form>`;
  return document.querySelector<HTMLInputElement>('input[name="email"]')!;
}

describe('japan-trip-v6: the sign-in e-mail goes with the person to "Create account" (K-04)', () => {
  afterEach(() => { document.body.innerHTML = ''; sessionStorage.clear(); });

  it('carries a typed e-mail to an empty registration field, once', () => {
    signInStep(' ana@example.test ');
    window.eval(script('japan-trip-v6'));
    document.querySelector<HTMLAnchorElement>('#kc-registration a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(sessionStorage.getItem(KEY)).toBe('ana@example.test');

    const email = registerStep();
    window.eval(script('japan-trip-v6'));
    expect(email.value).toBe('ana@example.test');
    expect(sessionStorage.getItem(KEY)).toBeNull(); // read once, then gone
  });

  it('never overwrites what the registration form already holds (a failed submit re-rendered it)', () => {
    sessionStorage.setItem(KEY, 'ana@example.test');
    const email = registerStep('otra@example.test');
    window.eval(script('japan-trip-v6'));
    expect(email.value).toBe('otra@example.test');
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('keeps nothing that is not an e-mail', () => {
    signInStep('ana');
    sessionStorage.setItem(KEY, 'old@example.test');
    window.eval(script('japan-trip-v6'));
    document.querySelector<HTMLAnchorElement>('#kc-registration a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('v5 is untouched (rollback target)', () => {
    expect(script('japan-trip-v5')).not.toContain(KEY);
  });
});
