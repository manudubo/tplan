import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// K-01 / UX-10 (round 4, docs/design/ux-ronda-4/heuristica-wcag22.md): the sign-up form asks for the e-mail only, with
// the phone's e-mail keyboard. Theme part in the clone japan-trip-v6 (v5 is the rollback target); realm part in
// terraform/keycloak/main.tf (html5-email), applied by the owner.
const repo = resolve(__dirname, '../..');
const v6 = (f: string) => readFileSync(resolve(repo, 'keycloak/themes/japan-trip-v6/login', f), 'utf8');
const script = v6('resources/js/jp-login.js');

/** The markup of Keycloak's base register.ftl with this theme's classes (kcFormGroupClass=jp-field). */
function registerPage(opts: { firstName?: string; invalid?: boolean; required?: boolean; starred?: boolean } = {}): void {
  document.body.setAttribute('data-jp-add-name', 'Agregá tu nombre (opcional)');
  document.body.innerHTML = `<form id="kc-register-form">
    <div class="jp-field"><label for="email">Email</label><input id="email" name="email" type="text"></div>
    <div class="jp-field"><label for="firstName">Nombre${opts.starred ? ' *' : ''}</label><input id="firstName" name="firstName" type="text"
      value="${opts.firstName ?? ''}"${opts.invalid ? ' aria-invalid="true"' : ''}${opts.required ? ' aria-required="true"' : ''}></div>
    <div class="jp-field"><label for="lastName">Apellido</label><input id="lastName" name="lastName" type="text"></div>
    <button type="submit">Registrarse</button></form>`;
}
const group = (name: string) => document.querySelector(`input[name="${name}"]`)!.closest<HTMLElement>('.jp-field')!;

describe('japan-trip-v6 sign-up form (K-01)', () => {
  afterEach(() => { document.body.innerHTML = ''; document.body.removeAttribute('data-jp-add-name'); });

  it('shows only the e-mail, with the e-mail keyboard, and folds the optional name behind one text link', () => {
    registerPage();
    window.eval(script);
    const email = document.querySelector<HTMLInputElement>('input[name="email"]')!;
    expect(email.getAttribute('inputmode')).toBe('email');
    expect(email.getAttribute('autocomplete')).toBe('email');
    expect(group('firstName').hidden).toBe(true);
    expect(group('lastName').hidden).toBe(true);
    const add = document.getElementById('jp-add-name') as HTMLButtonElement;
    expect(add.textContent).toBe('Agregá tu nombre (opcional)');
    expect(add.type).toBe('button');
    add.click();
    expect(group('firstName').hidden).toBe(false);
    expect(group('lastName').hidden).toBe(false);
    expect(document.getElementById('jp-add-name')).toBeNull();
    expect(document.activeElement).toBe(document.querySelector('input[name="firstName"]'));
  });

  it.each([
    ['already filled (the form came back with an error elsewhere)', { firstName: 'Ana' }],
    ['carrying an error', { invalid: true }],
    ['required by the realm', { required: true }],
    ['marked required by the base template (a "*" in its label)', { starred: true }],
  ])('keeps the name in view when it is %s', (_why, opts) => {
    registerPage(opts);
    window.eval(script);
    expect(group('firstName').hidden).toBe(false);
    expect(document.getElementById('jp-add-name')).toBeNull();
  });

  it('the label comes from the message bundles, in both languages', () => {
    expect(v6('template.ftl')).toContain('data-jp-add-name="${msg("jpRegisterAddName")}"');
    expect(v6('messages/messages_es.properties')).toMatch(/^jpRegisterAddName=Agregá tu nombre \(opcional\)$/m);
    expect(v6('messages/messages_en.properties')).toMatch(/^jpRegisterAddName=Add your name \(optional\)$/m);
    expect(v6('resources/css/login.css')).toMatch(/\.jp-add-name \{[^}]*min-height: 44px/);
  });

  it('the realm draws the e-mail as an HTML5 e-mail field (applied by the owner)', () => {
    const tf = readFileSync(resolve(repo, 'terraform/keycloak/main.tf'), 'utf8');
    const email = tf.slice(tf.indexOf('name               = "email"'), tf.indexOf('name         = "firstName"'));
    expect(email).toMatch(/annotations = \{ inputType = "html5-email" \}/);
  });

  it('v5 is untouched (rollback target)', () => {
    expect(readFileSync(resolve(repo, 'keycloak/themes/japan-trip-v5/login/resources/js/jp-login.js'), 'utf8')).not.toContain('kc-register-form');
  });
});
