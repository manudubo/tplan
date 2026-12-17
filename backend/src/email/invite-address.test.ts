import { describe, it, expect } from 'vitest';
import { buildAddressInviteMessage } from './invite-address';
import { TOKENS } from './layout';

// Pure: no database. The sending, the switch, the gap and the caps are in routes/invite-email.test.ts.

const URL = 'https://app.example/tplan/dashboard.html';
const base = { person: 'Maria', trip: 'Kyoto 2026', role: 'editor' as const, days: 14, appUrl: URL };

describe('the invitation e-mail to an address with no account', () => {
  for (const lang of ['en', 'es'] as const) {
    it(`(${lang}) is square, has no remote content, one link to the app, no name in the subject, no emoji`, () => {
      const m = buildAddressInviteMessage({ ...base, lang });
      expect(TOKENS.radius).toBe(0);
      expect(m.html).not.toMatch(/border-radius:\s*[1-9]/);
      expect(m.html).not.toMatch(/<link\b|<script\b|@import|<img\b|url\(|<iframe\b|<form\b/i);
      const hrefs = [...m.html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
      expect(new Set(hrefs)).toEqual(new Set([URL]));
      expect(m.subject).not.toMatch(/Maria|Kyoto/);
      expect(m.subject).toContain(TOKENS.brand);
      expect(m.text).toContain('Maria');
      expect(m.text).toContain('Kyoto 2026');
      expect(m.text).toContain('14');
      expect(m.text).toMatch(lang === 'en' ? /Create my account/ : /Crear mi cuenta/);
      expect(m.html).toContain(`lang="${lang}"`);
      expect(`${m.subject}${m.text}`).not.toMatch(/\p{Extended_Pictographic}/u);
    });
  }

  it('says what each role allows', () => {
    expect(buildAddressInviteMessage({ ...base, lang: 'es' }).text).toMatch(/rol de edición/);
    expect(buildAddressInviteMessage({ ...base, lang: 'es', role: 'viewer' }).text).toMatch(/rol de lectura/);
  });

  it('user text is one line, shortened and escaped; an empty name says "Alguien"', () => {
    const m = buildAddressInviteMessage({ ...base, lang: 'es', person: '', trip: '<b>x</b>\nsecond line' });
    expect(m.text).toContain('Alguien te invitó');
    expect(m.html).not.toContain('<b>x</b>');
    expect(m.text).not.toMatch(/x<\/b>\nsecond/);
  });

  it('without a configured origin there is no link, and the mail says where to go', () => {
    const m = buildAddressInviteMessage({ ...base, lang: 'es', appUrl: null });
    expect(m.html).not.toMatch(/href=/);
    expect(m.text).toMatch(/Abrí TPlan y creá tu cuenta/);
  });
});
