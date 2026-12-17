import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

// The script is a plain ES module with no type declarations (a script, not application code). It reads IDP_THEME
// when it is imported, so it is loaded in beforeAll, after the theme is chosen.
let renderBackend: (o: { out: string }) => Promise<Item[]>;
let renderKeycloak: (o: { out: string; hostile?: boolean }) => Promise<Item[]>;
let styleBlock: (html: string) => string;

/**
 * MAIL-02: the Keycloak e-mail templates RENDERED with FreeMarker (the engine Keycloak uses;
 * scripts/email-preview/KcEmailHarness.java feeds them Keycloak's model) next to the backend's
 * OTP e-mail. Needs a JDK and freemarker-2.3.32.jar (see scripts/email-preview.mjs); a missing
 * JDK fails loudly instead of skipping, like the database-backed tests.
 *
 * Real Keycloak 26.6.1 output was compared with the harness's by hand (see
 * docs/design/EMAIL-TEMPLATES.md); these tests pin the properties that matter for security and
 * for the look: nothing user-controlled survives un-escaped, links/codes are in both parts, the
 * HTML never leaves the document (no remote CSS/JS/images) and both sources share one <style>.
 */

type Item = { name: string; lang: 'es' | 'en'; subject: string };

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-email-render-'));
let kc: Item[];
let hostile: Item[];
let backend: Item[];

const file = (dir: string, i: Item, ext: 'html' | 'txt') => fs.readFileSync(path.join(out, dir, `${i.name}.${i.lang}.${ext}`), 'utf8');

beforeAll(async () => {
  // This test pins "one look for both sources": the backend mails and the Keycloak theme that FOLLOWS the shared tokens.
  // That is the newest clone (japan-trip-v6); japan-trip, japan-trip-v2, japan-trip-v3, japan-trip-v4 and japan-trip-v5 are frozen rollback targets with their own
  // look. An explicit IDP_THEME still wins.
  process.env['IDP_THEME'] ||= 'japan-trip-v6';
  // @ts-expect-error plain ES module with no type declarations
  ({ renderBackend, renderKeycloak, styleBlock } = await import('../../../scripts/email-preview.mjs'));
  kc = await renderKeycloak({ out });
  hostile = await renderKeycloak({ out, hostile: true });
  backend = await renderBackend({ out });
}, 120_000);

describe('Keycloak e-mails, rendered', () => {
  it('renders every mail in both languages', () => {
    expect(kc).toHaveLength(21 * 2); // 17 Keycloak templates + the custom-message variant of the workflow notice + 3 credential_type variants of the credential notices
    expect(new Set(kc.map((i) => i.lang))).toEqual(new Set(['es', 'en']));
  });

  it('every mail has a plain, short subject', () => {
    for (const i of kc) {
      expect(i.subject, i.name).not.toBe('');
      expect(i.subject.length, i.name).toBeLessThanOrEqual(80);
      expect(i.subject, i.name).not.toMatch(/[<>{}$#]|!\w+!/);
    }
  });

  it('html is self-contained, complete and fully expanded', () => {
    for (const i of kc) {
      const html = file('keycloak', i, 'html');
      const id = `${i.name}.${i.lang}`;
      expect(html.startsWith('<!DOCTYPE html>'), id).toBe(true);
      expect(html, id).toContain(`<html lang="${i.lang}"`);
      expect(html, id).not.toMatch(/<link\b|<script\b|@import|<img\b|url\(|<iframe\b/i);
      expect(html, id).not.toMatch(/<#|<\/#|<@|\$\{|\?c\b|!\w+!/); // no FreeMarker left over, no missing key
      // the only addresses are the one link Keycloak provides (button + spelled-out link)
      const urls = new Set([...html.matchAll(/https?:\/\/[^"<\s]+/g)].map((m) => m[0]));
      expect([...urls].every((u) => u.startsWith('https://auth.example.com/')), id).toBe(true);
      expect(html, id).toContain('<meta name="color-scheme" content="light dark">');
      expect(html, id).toMatch(/<div style="display:none;max-height:0;[^>]*>[^<]{10,}/); // preheader with text
      expect(html, id).toContain('@media (prefers-color-scheme:dark)');
    }
  });

  it('text parts are plain text and name the brand, the title and the footer', () => {
    for (const i of kc) {
      const txt = file('keycloak', i, 'txt');
      const id = `${i.name}.${i.lang}`;
      expect(txt.startsWith('TPlan\n\n'), id).toBe(true);
      expect(txt, id).not.toMatch(/<[a-z/!]|<#|\$\{|!\w+!/i);
      expect(txt, id).toContain('\n--\n');
    }
  });

  it('the link is in html (button + fallback) and in text, the code alone on a line in both', () => {
    for (const i of kc) {
      const html = file('keycloak', i, 'html');
      const txt = file('keycloak', i, 'txt');
      if (/\bhref="https/.test(html)) {
        expect(html.match(/href="https:\/\/auth\.example\.com\//g)?.length, i.name).toBe(2);
        expect(txt, i.name).toMatch(/^https:\/\/auth\.example\.com\/.+$/m);
        const link = /^(https:\/\/auth\.example\.com\/.+)$/m.exec(txt)![1]!;
        expect(html, i.name).toContain(link.replace(/&/g, '&amp;'));
      }
    }
    const code = kc.find((i) => i.name === 'email-verification-with-code' && i.lang === 'en')!;
    expect(file('keycloak', code, 'txt').split('\n')).toContain('482916');
    expect(file('keycloak', code, 'html')).toMatch(/<td class="jp-code"[^>]*monospace[^>]*>482916<\/td>/);
  });

  // KC-EVENTS-01: the realm's e-mail listener sends UPDATE_CREDENTIAL and REMOVE_CREDENTIAL only, so these two
  // templates word each credential type (password, passkey, other) and say what to do if it was not the owner.
  it('credential notices: the wording follows credential_type, in both languages and both parts', () => {
    const text = (name: string, lang: 'es' | 'en') => file('keycloak', kc.find((m) => m.name === name && m.lang === lang)!, 'txt');
    expect(text('event-update_credential-password', 'en')).toContain('The password of your account was changed on');
    expect(text('event-update_credential-password', 'es')).toContain('Se cambió la contraseña de tu cuenta en');
    expect(text('event-update_credential', 'en')).toContain('A passkey was added to your account on');
    expect(text('event-update_credential', 'es')).toContain('Se agregó una passkey a tu cuenta en');
    expect(text('event-remove_credential', 'en')).toContain('A passkey was removed from your account on');
    expect(text('event-remove_credential', 'es')).toContain('Se quitó una passkey de tu cuenta en');
    expect(text('event-update_credential-other', 'en')).toContain('Your recovery-authn-codes sign-in method was changed on');
    expect(text('event-remove_credential-other', 'es')).toContain('Se quitó la forma de ingresar recovery-authn-codes de tu cuenta en');
    for (const name of ['event-update_credential', 'event-update_credential-password', 'event-remove_credential']) {
      for (const lang of ['es', 'en'] as const) {
        const t = text(name, lang);
        expect(t, `${name}.${lang}`).toContain(lang === 'es' ? 'alguien podría tener acceso a tu cuenta' : 'someone may have access to your account');
        expect(t, `${name}.${lang}`).toContain('203.0.113.42'); // where it came from, as Keycloak saw it
        expect(t, `${name}.${lang}`).not.toMatch(/webauthn|passwordless/i); // never the raw credential_type for a known type
      }
    }
    // One subject per template (Keycloak cannot vary it by detail): generic, with no secret.
    const subject = (name: string, lang: 'es' | 'en') => kc.find((m) => m.name === name && m.lang === lang)!.subject;
    expect(subject('event-update_credential', 'en')).toBe('Security notice: your sign-in was changed');
    expect(subject('event-remove_credential', 'es')).toBe('Aviso de seguridad: se quitó una forma de ingresar');
  });

  it('required actions are listed by label, not by key', () => {
    const i = kc.find((m) => m.name === 'executeActions' && m.lang === 'en')!;
    expect(file('keycloak', i, 'txt')).toContain('Action required: Change your password, Add a passkey.');
  });

  it('the link lifetime is formatted in the mail language', () => {
    expect(file('keycloak', kc.find((m) => m.name === 'password-reset' && m.lang === 'es')!, 'txt')).toContain('Este enlace vence en 15 minutos.');
    expect(file('keycloak', kc.find((m) => m.name === 'password-reset' && m.lang === 'en')!, 'txt')).toContain('This link expires in 15 minutes.');
  });
});

describe('Keycloak e-mails, hostile values (SEC-11)', () => {
  it('no payload survives as markup in any html part', () => {
    for (const i of hostile) {
      const html = file('keycloak-hostile', i, 'html');
      const id = `${i.name}.${i.lang}`;
      expect(html, id).not.toMatch(/<img\b|<script\b|onerror=alert\(1\)>|<\/td><script|"><script/i);
      // no new attribute or tag can be opened by a value: every '<' belongs to the template's own markup
      expect(html.match(/<script/gi), id).toBeNull();
    }
  });

  it('the payload is shown as text (escaped) where the value is printed', () => {
    const escaped = '&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;&lt;/td&gt;&lt;script&gt;alert(2)&lt;/script&gt;';
    const printed = ['email-test', 'email-update-confirmation', 'identity-provider-link', 'org-invite', 'event-login_error', 'event-update_credential', 'executeActions', 'password-reset', 'workflow-notification'];
    for (const name of printed) {
      const i = hostile.find((m) => m.name === name && m.lang === 'en')!;
      expect(file('keycloak-hostile', i, 'html'), name).toContain(escaped);
    }
  });

  it('a hostile link cannot leave its attribute (quotes and angle brackets are entities)', () => {
    const i = hostile.find((m) => m.name === 'password-reset' && m.lang === 'en')!;
    const html = file('keycloak-hostile', i, 'html');
    for (const m of html.matchAll(/href="([^"]*)"/g)) {
      expect(m[1], 'href').not.toMatch(/[<>]/);
    }
  });

  it('hostile subjects stay one plain line', () => {
    for (const i of hostile) expect(i.subject, i.name).not.toMatch(/[\r\n]/);
  });
});

describe('backend OTP e-mail, rendered, and one look for both sources', () => {
  it('has 3 OTP purposes and 2 password-changed notices in 2 languages', () => {
    expect(backend).toHaveLength(10);
    expect(backend.filter((i) => i.name.startsWith('otp-'))).toHaveLength(6);
    expect(backend.filter((i) => i.name.startsWith('security-notice-'))).toHaveLength(4);
  });

  it('the <style> block (dark mode, narrow screens) is byte-identical in Keycloak and backend mails', () => {
    const a = styleBlock(file('keycloak', kc[0]!, 'html'));
    const b = styleBlock(file('backend', backend[0]!, 'html'));
    expect(a.trim()).not.toBe('');
    expect(a.trim()).toBe(b.trim());
  });

  it('the page skeleton (wordmark, card, footer cells) is the same: same inline-style sequence', () => {
    const skeleton = (html: string) =>
      [...html.matchAll(/<(?:td|table|div)\b[^>]*?style="([^"]*)"/g)]
        .map((m) => m[1]!.replace(/&#39;/g, "'"))
        // content-dependent cells only differ in colour-neutral ways; compare the structural ones
        .filter((s) => /max-width|padding:\d+px 16px|border-top:4px|font-size:18px|display:none/.test(s));
    expect(skeleton(file('keycloak', kc[0]!, 'html'))).toEqual(skeleton(file('backend', backend[0]!, 'html')));
  });
});
