// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * WP-06: the IdP's tokens come from ONE file, config/design-tokens.json, and
 * scripts/gen-idp-tokens.mjs writes them into login.css, account.css, the e-mail template and
 * config/email-theme.json. These tests fail when someone edits a generated region by hand (or edits
 * the JSON without regenerating), and pin the owner rules and contrast the tokens must keep.
 *
 *   node scripts/gen-idp-tokens.mjs --write     regenerate after editing config/design-tokens.json
 */
const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/gen-idp-tokens.mjs');
const src = JSON.parse(readFileSync(join(ROOT, 'config/design-tokens.json'), 'utf8')) as {
  radius: string;
  tokens: Record<string, { light: string; dark?: string }>;
  consumers: Record<string, { file: string; tokens: string[]; overrides: Record<string, { light?: string; dark?: string }> }>;
};

function srgb(hex: string): [number, number, number] {
  const n = parseInt(hex.length === 4 ? hex.replace(/#(.)(.)(.)/, '#$1$1$2$2$3$3').slice(1) : hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function luminance(hex: string): number {
  const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = srgb(hex);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
const tok = (name: string, scheme: 'light' | 'dark') => {
  const t = src.tokens[name]!;
  return scheme === 'light' ? t.light : (t.dark ?? t.light);
};

describe('IdP tokens are generated from config/design-tokens.json', () => {
  it('no generated region differs from the source (run gen-idp-tokens.mjs --write)', () => {
    let out = '';
    try {
      out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    } catch (e) {
      out = String((e as { stdout?: string }).stdout ?? e);
    }
    expect(out.trim()).toBe('IdP tokens are up to date');
  });

  it('every consumer token exists and has a dark value unless it is the same in dark', () => {
    for (const [name, c] of Object.entries(src.consumers)) {
      for (const t of c.tokens) {
        expect(src.tokens[t] ?? c.overrides[t], `${name}: ${t}`).toBeTruthy();
      }
    }
    for (const t of src.consumers.login!.tokens) {
      if (/^#|^rgba/.test(src.tokens[t]!.light) && t !== 'white') expect(src.tokens[t], `login ${t} has a dark value`).toHaveProperty('dark');
    }
  });

  it('radius is 0 (owner rule) in the source and the e-mail tokens (stylesheets: ui-square-corners.test.ts)', () => {
    expect(src.radius).toBe('0');
    expect(readFileSync(join(ROOT, 'config/email-theme.json'), 'utf8')).toMatch(/"radius": 0\b/);
  });

  it('the e-mail palette is opaque hex (clients mishandle rgba/var)', () => {
    const mail = JSON.parse(readFileSync(join(ROOT, 'config/email-theme.json'), 'utf8')) as Record<'light' | 'dark', Record<string, string>>;
    for (const scheme of ['light', 'dark'] as const) for (const [k, v] of Object.entries(mail[scheme])) expect(v, `${scheme}.${k}`).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('login theme token contrast (WCAG 2.2 AA)', () => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const surface of ['bg', 'surface']) {
      for (const fg of ['text', 'text-secondary', 'text-tertiary', 'accent-text', 'danger']) {
        it(`${fg} on ${surface} (${scheme}) is at least 4.5:1`, () => {
          expect(contrast(tok(fg, scheme), tok(surface, scheme))).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
    it(`the field edge on the surface (${scheme}) is at least 3:1 (WCAG 1.4.11)`, () => {
      expect(contrast(tok('field-border', scheme), tok('surface', scheme))).toBeGreaterThanOrEqual(3);
    });
    it(`white text on the solid button (${scheme}) is at least 4.5:1`, () => {
      expect(contrast('#ffffff', tok('accent-solid', scheme))).toBeGreaterThanOrEqual(4.5);
    });
  }
});
