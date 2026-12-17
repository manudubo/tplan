import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TOKENS } from './layout';

/**
 * MAIL-02: the e-mail look has ONE source, config/email-theme.json. The backend (layout.ts) and
 * the Keycloak theme (email/html/template.ftl, email/text/template.ftl) copy it by hand; these
 * tests fail when a copy drifts. They also pin the static rules of the Keycloak e-mail theme:
 * every e-mail it can send is customised in html + text, en + es, nothing is external, nothing
 * is un-escaped.
 *
 * Rendered output (escaping of hostile values, link/code present in both parts) is checked by
 * tests/e2e/email-theme-render.spec.ts through scripts/email-preview.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// Clone-and-version policy: the shared layout must stay identical in EVERY theme version (v1 as in main, v2 the clone).
const THEMES = ['japan-trip', 'japan-trip-v2', 'japan-trip-v3', 'japan-trip-v4', 'japan-trip-v5', 'japan-trip-v6'] as const;
const shared = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/email-theme.json'), 'utf8')) as Record<string, unknown>;

/** Every template Keycloak 26.6.1 ships in theme/base/email/{html,text} (minus the layout). */
const KEYCLOAK_EMAILS = [
  'email-test',
  'email-update-confirmation',
  'email-verification',
  'email-verification-with-code',
  'event-login_error',
  'event-remove_credential',
  'event-remove_totp',
  'event-update_credential',
  'event-update_password',
  'event-update_totp',
  'event-user_disabled_by_permanent_lockout',
  'event-user_disabled_by_temporary_lockout',
  'executeActions',
  'identity-provider-link',
  'org-invite',
  'password-reset',
  'workflow-notification',
];

describe.each(THEMES)('theme %s', (THEME) => {
const EMAIL = path.join(ROOT, 'keycloak/themes', THEME, 'email');
const read = (...p: string[]) => fs.readFileSync(path.join(EMAIL, ...p), 'utf8');
function props(file: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of read('messages', file).split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    out.set(line.slice(0, i), line.slice(i + 1));
  }
  return out;
}

const en = props('messages_en.properties');
const es = props('messages_es.properties');

// Only the theme the generator writes (scripts/gen-idp-tokens.mjs THEME) follows config/email-theme.json. japan-trip,
// japan-trip-v2, japan-trip-v3, japan-trip-v4 and japan-trip-v5 are frozen on purpose: the e-mail theme pointer can be moved back to them (rollback,
// docs/practices/keycloak-theme-flow-versioning.md), so they keep the palette and the name they shipped with.
// Tests that do not apply to a theme are not registered (no skips): a run says exactly what it ran.
const FOLLOWS_SHARED = THEME === 'japan-trip-v6';
const sharedOnly = (FOLLOWS_SHARED ? it : (() => undefined)) as typeof it;

(FOLLOWS_SHARED ? (() => undefined) : it)('a frozen rollback theme keeps its own tokens block and the name it shipped with', () => {
  const src = read('html', 'template.ftl');
  const m = /<#-- jp-tokens:begin -->\s*<#assign jp = ([\s\S]*?)>\s*<#-- jp-tokens:end -->/.exec(src);
  expect(m, 'jp-tokens block').not.toBeNull();
  const own = JSON.parse(m![1]!);
  const shippedAs = THEME === 'japan-trip-v3' || THEME === 'japan-trip-v4' || THEME === 'japan-trip-v5' ? 'TPlan' : 'Japan Trip'; // v3 is the first TPlan version (V4-06 froze it); v4 froze with v5 (PRD-02), v5 with v6 (K-02)
  expect(own.brand).toBe(shippedAs);
  expect(/<#assign brand = "([^"]+)">/.exec(read('text', 'template.ftl'))![1]).toBe(shippedAs);
});

describe('shared tokens (config/email-theme.json)', () => {
  sharedOnly('backend layout.ts TOKENS equals the JSON', () => {
    const { $comment: _c, ...json } = shared;
    expect(JSON.parse(JSON.stringify(TOKENS))).toEqual(json);
  });

  sharedOnly('html/template.ftl carries the same tokens (between the jp-tokens markers)', () => {
    const src = read('html', 'template.ftl');
    const m = /<#-- jp-tokens:begin -->\s*<#assign jp = ([\s\S]*?)>\s*<#-- jp-tokens:end -->/.exec(src);
    expect(m, 'jp-tokens block').not.toBeNull();
    const { $comment: _c, ...json } = shared;
    expect(JSON.parse(m![1]!)).toEqual(json);
  });

  sharedOnly('text/template.ftl uses the same brand', () => {
    expect(/<#assign brand = "([^"]+)">/.exec(read('text', 'template.ftl'))![1]).toBe(shared.brand);
  });

  it('colours are opaque hex (e-mail clients mishandle rgba/var())', () => {
    for (const scheme of ['light', 'dark'] as const) {
      for (const [k, v] of Object.entries(shared[scheme] as Record<string, string>)) {
        expect(v, `${scheme}.${k}`).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
  });

  it('the web tokens it copies have not moved (frontend/src/styles/core.css)', () => {
    const css = fs.readFileSync(path.join(ROOT, 'frontend/src/styles/core.css'), 'utf8');
    const light = shared.light as Record<string, string>;
    const dark = shared.dark as Record<string, string>;
    const pairs: [string, string, string][] = [
      ['--jp-bg', light.bg!, dark.bg!],
      ['--jp-text', light.text!, dark.text!],
      ['--jp-text-secondary', light.muted!, dark.muted!],
      ['--jp-text-tertiary', light.subtle!, dark.subtle!],
      ['--jp-accent-text', light.link!, dark.link!],
      ['--jp-accent-solid', light.button!, dark.button!],
    ];
    for (const [name, l, d] of pairs) {
      const values = [...css.matchAll(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`, 'g'))].map((m) => m[1]!.toLowerCase());
      expect(values, name).toContain(l);
      expect(values, name).toContain(d);
    }
  });
});

describe('Keycloak e-mail theme inventory', () => {
  it('every Keycloak e-mail has an html and a text template of this theme', () => {
    for (const name of KEYCLOAK_EMAILS) {
      expect(fs.existsSync(path.join(EMAIL, 'html', `${name}.ftl`)), `html/${name}.ftl`).toBe(true);
      expect(fs.existsSync(path.join(EMAIL, 'text', `${name}.ftl`)), `text/${name}.ftl`).toBe(true);
    }
    const extra = [...fs.readdirSync(path.join(EMAIL, 'html')), ...fs.readdirSync(path.join(EMAIL, 'text'))]
      .map((f) => f.replace(/\.ftl$/, ''))
      .filter((n) => n !== 'template' && !KEYCLOAK_EMAILS.includes(n));
    expect(extra).toEqual([]);
  });

  it('declares both languages and a Spanish default, like the login theme', () => {
    const p = read('theme.properties');
    expect(p).toMatch(/^locales=es,en$/m);
    expect(p).toMatch(/^defaultLocale=es$/m);
  });
});

describe('Keycloak e-mail templates: static rules', () => {
  const files = [
    ...fs.readdirSync(path.join(EMAIL, 'html')).map((f) => `html/${f}`),
    ...fs.readdirSync(path.join(EMAIL, 'text')).map((f) => `text/${f}`),
  ];

  it.each(files)('%s: no external CSS/JS/URLs, no un-escaping, right output format', (f) => {
    const src = fs.readFileSync(path.join(EMAIL, f), 'utf8').replace(/<#--[\s\S]*?-->/g, ''); // FTL comments may talk about <link>
    expect(src).not.toMatch(/<link\b|<script\b|@import|<img\b|<iframe\b|<form\b/i);
    expect(src).not.toMatch(/url\(/i);
    expect(src).not.toMatch(/https?:\/\//i); // no hard-coded address; links come from Keycloak
    expect(src).not.toMatch(/\?no_esc|kcSanitize|<#noautoesc|<#outputformat|\?noEsc/);
    expect(src.startsWith(f.startsWith('html/') ? '<#ftl output_format="HTML">' : '<#ftl output_format="plainText">')).toBe(true);
  });

  it('the html layout has the structural pieces the design promises', () => {
    const t = read('html', 'template.ftl');
    expect(t).toContain('<meta name="color-scheme" content="light dark">');
    expect(t).toContain('@media (prefers-color-scheme:dark)');
    expect(t).toContain('display:none;max-height:0;overflow:hidden;mso-hide:all'); // preheader
    expect(t).toContain('role="presentation"');
    expect(t).toMatch(/max-width:\$\{jp\.maxWidth\?c\}px/);
    expect(t).toContain('bgcolor="${L.button}"'); // bulletproof button
  });

  it('every template imports its layout and the html ones set a preheader', () => {
    for (const name of KEYCLOAK_EMAILS) {
      const html = read('html', `${name}.ftl`);
      const text = read('text', `${name}.ftl`);
      expect(html, name).toContain('<#import "template.ftl" as layout>');
      expect(text, name).toContain('<#import "template.ftl" as layout>');
      expect(html, name).toMatch(/<@layout\.emailLayout preheader=/);
    }
  });

  it('the text part carries every link / code the html part carries', () => {
    for (const name of KEYCLOAK_EMAILS) {
      const html = read('html', `${name}.ftl`);
      const text = read('text', `${name}.ftl`);
      if (/layout\.button href=link|layout\.linkLine href=link/.test(html)) expect(text, name).toContain('${link}');
      if (/layout\.code code=code/.test(html)) expect(text, name).toContain('${code}');
    }
  });
});

describe('Keycloak e-mail messages', () => {
  it('en and es define the same keys', () => {
    expect([...es.keys()].sort()).toEqual([...en.keys()].sort());
  });

  it('en and es use the same {n} placeholders in every message', () => {
    const slots = (v: string) => [...new Set([...v.matchAll(/\{(\d+)[,}]/g)].map((m) => m[1]))].sort();
    for (const [k, v] of en) expect(slots(es.get(k)!), k).toEqual(slots(v));
  });

  it('messages are plain text: no markup, no lone apostrophe (MessageFormat would drop it)', () => {
    for (const [lang, m] of [['en', en], ['es', es]] as const) {
      for (const [k, v] of m) {
        expect(v, `${lang}.${k}`).not.toMatch(/<\/?[a-z!][^>]*>/i);
        expect(v, `${lang}.${k}`).not.toMatch(/(?<!')'(?!')/);
        expect(v.trim(), `${lang}.${k}`).not.toBe('');
      }
    }
  });

  it('every message key the templates use exists (both languages)', () => {
    const used = new Set<string>();
    for (const f of [...fs.readdirSync(path.join(EMAIL, 'html')).map((n) => `html/${n}`), ...fs.readdirSync(path.join(EMAIL, 'text')).map((n) => `text/${n}`)]) {
      for (const m of read(f).matchAll(/msg\("([A-Za-z0-9_.-]+)"/g)) used.add(m[1]!);
    }
    expect(used.size).toBeGreaterThan(40);
    for (const k of [...used].filter((u) => !u.endsWith('.'))) { // requiredAction. is completed at run time
      expect(en.has(k), `en ${k}`).toBe(true);
      expect(es.has(k), `es ${k}`).toBe(true);
    }
  });

  it('every mail has a subject, title, preheader and body in both languages', () => {
    for (const name of KEYCLOAK_EMAILS) {
      if (name === 'workflow-notification') continue; // keys are chosen by Keycloak (subjectKey/messageKey)
      const key = name
        .replace(/^email-verification-with-code$/, 'email-verification-code')
        .replace(/[-_](\w)/g, (_m, c: string) => c.toUpperCase());
      for (const suffix of ['Subject', 'Preheader', 'Title']) {
        expect(en.has(key + suffix), `en ${key}${suffix}`).toBe(true);
      }
      expect(en.has(`${key}Intro`) || en.has(`${key}Note`), `${key} body`).toBe(true);
    }
    for (const k of ['accountNotification', 'accountDisableNotification', 'accountDeleteNotification']) {
      expect(en.has(`${k}Subject`) && en.has(`${k}Body`) && es.has(`${k}Subject`) && es.has(`${k}Body`), k).toBe(true);
    }
  });

  it('every required action Keycloak can list has a label (en + es)', () => {
    for (const a of ['CONFIGURE_TOTP', 'TERMS_AND_CONDITIONS', 'UPDATE_PASSWORD', 'UPDATE_PROFILE', 'VERIFY_EMAIL', 'CONFIGURE_RECOVERY_AUTHN_CODES', 'webauthn-register-passwordless']) {
      expect(en.has(`requiredAction.${a}`) && es.has(`requiredAction.${a}`), a).toBe(true);
    }
  });

  it('the link-lifetime unit labels exist (seconds..days, en + es)', () => {
    for (const u of ['seconds', 'minutes', 'hours', 'days']) {
      expect(en.has(`linkExpirationFormatter.timePeriodUnit.${u}`) && es.has(`linkExpirationFormatter.timePeriodUnit.${u}`), u).toBe(true);
    }
  });
});
});
