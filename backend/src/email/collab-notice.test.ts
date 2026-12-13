import { describe, it, expect } from 'vitest';
import { buildCollabMessage, mailSafeName } from './collab-notice';
import { TOKENS } from './layout';

// Pure: no database. The sending, the switch and the caps are in routes/collab-notice.test.ts.

const URL = 'https://app.example/tplan/dashboard.html';
const base = { person: 'Maria', trip: 'Kyoto 2026', role: 'editor' as const, dashboardUrl: URL };

describe('the collaborator e-mails', () => {
  for (const lang of ['en', 'es'] as const) {
    for (const kind of ['invited', 'accepted'] as const) {
      it(`${kind} (${lang}): square, no remote content, one link to the dashboard, how to stop them, no name in the subject`, () => {
        const m = buildCollabMessage({ ...base, kind, lang });
        expect(TOKENS.radius).toBe(0);
        expect(m.html).not.toMatch(/border-radius:\s*[1-9]/);
        expect(m.html).not.toMatch(/<link\b|<script\b|@import|<img\b|url\(|<iframe\b|<form\b/i);
        const hrefs = [...m.html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
        expect(new Set(hrefs)).toEqual(new Set([URL]));
        expect(m.subject).not.toMatch(/Maria|Kyoto/);
        expect(m.subject).toContain(TOKENS.brand);
        expect(m.text).toContain('Maria');
        expect(m.text).toContain('Kyoto 2026');
        expect(m.text).toContain(URL);
        expect(m.text).toMatch(lang === 'en' ? /Invitation settings/ : /Ajustes de invitaciones/);
        expect(m.html).toContain(`lang="${lang}"`);
      });
    }
  }

  it('says what the role allows in the invitation, and not in the acceptance', () => {
    expect(buildCollabMessage({ ...base, kind: 'invited', lang: 'en' }).text).toMatch(/editor role/);
    expect(buildCollabMessage({ ...base, kind: 'invited', lang: 'en', role: 'viewer' }).text).toMatch(/viewer role/);
    expect(buildCollabMessage({ ...base, kind: 'accepted', lang: 'en' }).text).not.toMatch(/offered you/);
  });

  it('the acceptance, which goes to the inviter, does not offer to stop being invited, and does not say "Someone"', () => {
    for (const lang of ['en', 'es'] as const) {
      const m = buildCollabMessage({ ...base, kind: 'accepted', lang });
      expect(m.text).not.toMatch(/stop being invited|no te inviten|Someone|Alguien/);
    }
  });

  it('escapes hostile names and cuts them to 60 characters', () => {
    const m = buildCollabMessage({ ...base, kind: 'invited', lang: 'en', person: '<img src=x onerror=alert(1)>', trip: '"><script>alert(1)</script>' + 'x'.repeat(200) });
    expect(m.html).not.toMatch(/<img src|<script>alert/);
    expect(m.html).toContain('&lt;img src=x');
    expect(m.text.split('\n').find((l) => l.includes('invited you'))!.length).toBeLessThan(260);
  });

  it('names fall back to words, and control characters and line breaks never survive', () => {
    expect(mailSafeName('', 'Someone')).toBe('Someone');
    expect(mailSafeName('  \n\t ', 'Someone')).toBe('Someone');
    expect(mailSafeName('a\r\nBcc: x@y.z\u0000b‮c', 'n')).toBe('a Bcc: x@y.z b c');
    expect(mailSafeName('x'.repeat(100), 'n')).toHaveLength(60);
  });

  it('without a configured origin the message names the page instead of linking it', () => {
    const m = buildCollabMessage({ ...base, kind: 'invited', lang: 'en', dashboardUrl: null });
    expect(m.html).not.toMatch(/href=/);
    expect(m.text).toMatch(/go to your dashboard/);
  });

  it('refuses a link that is not http(s)', () => {
    expect(() => buildCollabMessage({ ...base, kind: 'invited', dashboardUrl: 'javascript:alert(1)' })).toThrow();
  });
});
