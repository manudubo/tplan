// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * WP-08: what can be MEASURED about the e-mails' dark mode without a real mail client.
 * Every text/background pair the template draws, light and dark, must reach WCAG AA (4.5:1 for
 * text, 3:1 for the accent bar), and the dark overrides must cover every class the light inline
 * styles use. How Gmail's own inversion and Outlook's Word engine redraw the mail cannot be tested
 * here: see docs/design/EMAIL-TEMPLATES.md ("Mobile clients and dark mode").
 */
const ROOT = resolve(__dirname, '../..');
const mail = JSON.parse(readFileSync(join(ROOT, 'config/email-theme.json'), 'utf8')) as Record<'light' | 'dark', Record<string, string>>;
const THEMES = ['japan-trip', 'japan-trip-v2', 'japan-trip-v3', 'japan-trip-v4', 'japan-trip-v5', 'japan-trip-v6'] as const; // clone-and-version policy: the UI rules cover every theme version

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f((n >> 16) & 255) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
}
const contrast = (a: string, b: string) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

/** [foreground, background] colour keys of everything that is text on a surface. */
const TEXT_PAIRS: [string, string][] = [
  ['text', 'bg'], // wordmark
  ['text', 'card'], // heading, paragraphs
  ['muted', 'card'],
  ['subtle', 'card'], // notes, link line
  ['subtle', 'bg'], // footer
  ['link', 'card'],
  ['text', 'codeBg'], // the one-time code
  ['buttonText', 'button'],
];

describe('e-mail colour contrast (shared tokens)', () => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const [fg, bg] of TEXT_PAIRS) {
      it(`${fg} on ${bg} (${scheme}) is at least 4.5:1`, () => {
        expect(contrast(mail[scheme][fg]!, mail[scheme][bg]!)).toBeGreaterThanOrEqual(4.5);
      });
    }
    it(`the accent bar against the card (${scheme}) is at least 3:1 (WCAG 1.4.11)`, () => {
      expect(contrast(mail[scheme].accent!, mail[scheme].card!)).toBeGreaterThanOrEqual(3);
    });
  }
});

describe.each(THEMES)('e-mail dark mode coverage: %s', (name) => {
  const ftl = readFileSync(join(ROOT, `keycloak/themes/${name}/email/html/template.ftl`), 'utf8');
  const darkBlock = /@media \(prefers-color-scheme:dark\)\{([\s\S]*?)\n\}\n<\/style>/.exec(ftl)?.[1] ?? '';

  it('declares both colour schemes to the client (Apple Mail, iOS Mail honour them)', () => {
    expect(ftl).toContain('<meta name="color-scheme" content="light dark">');
    expect(ftl).toContain('<meta name="supported-color-schemes" content="light dark">');
  });

  it('every jp-* class used in the markup has a dark rule (no light patch left on a dark card)', () => {
    const body = ftl.slice(ftl.indexOf('<body'));
    const used = new Set([...body.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)).filter((c) => /^jp-/.test(c) && !['jp-outer', 'jp-pad'].includes(c)));
    expect(used.size).toBeGreaterThan(5);
    for (const cls of used) expect(darkBlock, `.${cls}`).toContain(`.${cls}{`);
  });

  it('no image, no remote content, nothing rounded (in the markup, not the usage comment)', () => {
    const markup = ftl.slice(ftl.indexOf('<#macro emailLayout'));
    expect(markup).not.toMatch(/<img\b|<link\b|<script\b|url\(|@import/i);
    expect(markup).not.toMatch(/border-radius:\s*[1-9]/);
  });

  it('no subject carries the one-time code (a lock screen shows subjects); a preheader carries it only where it already did', () => {
    for (const lang of ['en', 'es']) {
      const props = readFileSync(join(ROOT, `keycloak/themes/${name}/email/messages/messages_${lang}.properties`), 'utf8');
      expect(props, `${lang} verification-code subject`).toMatch(/^emailVerificationCodeSubject=[^{]*$/m);
      // Existing state, not widened: the verify-with-code mail (not sent by this realm, verify_email=false) puts the code in its preheader.
      const withCode = [...props.matchAll(/^(\w+Preheader)=.*\{0\}/gm)].map((m) => m[1]);
      expect(withCode.filter((k) => /Code/.test(k))).toEqual(['emailVerificationCodePreheader']);
    }
  });
});
