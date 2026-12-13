import { describe, expect, it } from 'vitest';
import { buildPasskeyRemovedMessage, buildPasswordChangedMessage, describeDevice, humanUtc, isoUtc, maskIp } from './security-notice';
import { recoverPageUrl } from '../auth/security-notice';

// PWD-NOTIFY-01: the "your password was changed" e-mail. Pure functions, no I/O.

const AT = new Date('2026-10-15T14:03:12.456Z');
const RECOVER = 'https://manudubo.github.io/tplan/recover.html';

describe('time', () => {
  it('ISO UTC without milliseconds', () => expect(isoUtc(AT)).toBe('2026-10-15T14:03:12Z'));
  it('human UTC in the mail language, whatever the server time zone', () => {
    expect(humanUtc(AT, 'es')).toBe('15 de octubre de 2026, 14:03 UTC');
    expect(humanUtc(AT, 'en')).toBe('15 October 2026, 14:03 UTC');
    expect(humanUtc(new Date('2026-03-01T00:05:00Z'), 'en')).toBe('1 March 2026, 00:05 UTC');
  });
});

describe('maskIp', () => {
  it('keeps the first two numbers of an IPv4 address', () => {
    expect(maskIp('203.0.113.77')).toBe('203.0.x.x');
    expect(maskIp('::ffff:198.51.100.9')).toBe('198.51.x.x');
    expect(maskIp('[203.0.113.77]:5000')).toBe('203.0.x.x');
  });
  it('keeps the first two groups of an IPv6 address', () => {
    expect(maskIp('2001:db8:85a3::8a2e:370:7334')).toBe('2001:db8:x:x:x:x:x:x');
    expect(maskIp('2a02:6b8::1')).toBe('2a02:6b8:x:x:x:x:x:x');
  });
  it('shows nothing for private, loopback, link-local or unparsable addresses', () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '172.20.0.5', '192.168.0.9', '169.254.1.1', '100.64.0.1', '::1', '::', 'fd00::1', 'fe80::1', 'unknown', '', null, undefined]) {
      expect(maskIp(ip), String(ip)).toBeNull();
    }
  });
  it('never returns more than the masked prefix', () => {
    expect(maskIp('203.0.113.77')).not.toContain('113');
    expect(maskIp('2001:db8:85a3::1')).not.toContain('85a3');
  });
});

describe('describeDevice', () => {
  it('names only a fixed browser and OS, never the header', () => {
    expect(describeDevice('Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0')).toBe('Firefox (Linux)');
    expect(describeDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0')).toBe('Edge (Windows)');
    expect(describeDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36')).toBe('Chrome (Android)');
    expect(describeDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1')).toBe('Safari (iOS)');
    expect(describeDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15')).toBe('Safari (macOS)');
  });
  it('is null when nothing is recognised, and an injected payload is never echoed', () => {
    expect(describeDevice('curl/8.5.0')).toBeNull();
    expect(describeDevice('')).toBeNull();
    expect(describeDevice(undefined)).toBeNull();
    const hostile = describeDevice('<script>alert(1)</script> Firefox/1 Linux "quoted"');
    expect(hostile).toBe('Firefox (Linux)');
  });
});

describe.each([['es' as const], ['en' as const]])('buildPasswordChangedMessage (%s)', (lang) => {
  const change = buildPasswordChangedMessage({ kind: 'change', lang, at: AT, sessions: 'ended', recoverUrl: RECOVER });
  const recovery = buildPasswordChangedMessage({ kind: 'recovery', lang, at: AT, sessions: 'not_applicable', recoverUrl: RECOVER });

  it('has a short plain subject that names the product, carries no digits and differs per kind', () => {
    for (const m of [change, recovery]) {
      expect(m.subject).toContain('TPlan');
      expect(m.subject.length).toBeLessThanOrEqual(80);
      expect(m.subject).not.toMatch(/\d/);
    }
    expect(change.subject).not.toBe(recovery.subject);
  });

  it('says when, in a machine and a human form, in both parts', () => {
    expect(change.text).toContain(humanUtc(AT, lang));
    expect(change.text).toContain('2026-10-15T14:03:12Z');
    expect(change.html).toContain(humanUtc(AT, lang));
  });

  it('tells what to do if it was not them, with the recover page as button, link and plain text line', () => {
    expect(change.text).toContain(RECOVER);
    expect(change.html.match(new RegExp(`href="${RECOVER}"`, 'g'))).toHaveLength(2);
    expect(change.html).toContain('class="jp-btn-text"');
  });

  it('has a plain-text part without markup, and the footer lines', () => {
    expect(change.text.startsWith('TPlan\n\n')).toBe(true);
    expect(change.text).not.toMatch(/<[a-z/!]/i);
    expect(change.text).toContain('\n--\n');
  });

  it('claims the sessions were ended only when told so; recovery claims nothing about them', () => {
    const ended = lang === 'es' ? 'Se cerraron todas tus otras sesiones' : 'All your other sessions were signed out';
    const unsure = lang === 'es' ? 'No pudimos confirmar' : 'We could not confirm';
    expect(change.text).toContain(ended);
    expect(recovery.text).not.toContain(ended);
    expect(recovery.text).not.toContain(unsure);
    const unknown = buildPasswordChangedMessage({ kind: 'change', lang, at: AT, sessions: 'unknown', recoverUrl: RECOVER });
    expect(unknown.text).toContain(unsure);
    expect(unknown.text).not.toContain(ended);
  });

  it('shows the origin only when there is one, with how it was derived', () => {
    expect(change.text).not.toMatch(/Origen|origin/i);
    const withOrigin = buildPasswordChangedMessage({ kind: 'change', lang, at: AT, network: '203.0.x.x', device: 'Firefox (Linux)', recoverUrl: RECOVER });
    expect(withOrigin.text).toContain('203.0.x.x');
    expect(withOrigin.text).toContain('Firefox (Linux)');
    expect(withOrigin.text).toMatch(lang === 'es' ? /proxies/ : /proxy chain/);
    const deviceOnly = buildPasswordChangedMessage({ kind: 'change', lang, at: AT, device: 'Firefox (Linux)', recoverUrl: RECOVER });
    expect(deviceOnly.text).toContain('Firefox (Linux)');
    expect(deviceOnly.text).not.toMatch(/red |network /);
  });

  it('degrades without a recover URL: no button, the page is named instead', () => {
    const m = buildPasswordChangedMessage({ kind: 'change', lang, at: AT, recoverUrl: null });
    expect(m.html).not.toContain('class="jp-btn-text"');
    expect(m.html).not.toMatch(/href=/);
    expect(m.text).toContain(lang === 'es' ? 'Recuperar mi cuenta' : 'Recover my account');
  });

  it('contains nothing to enter or click except the recover page: no code, no remote resources', () => {
    for (const m of [change, recovery]) {
      expect(m.text).not.toMatch(/\b\d{6}\b/);
      expect(m.html).not.toMatch(/<link\b|<script\b|@import|<img\b|url\(|<iframe\b/i);
      const urls = new Set([...m.html.matchAll(/https?:\/\/[^"<\s]+/g)].map((x) => x[0]));
      expect([...urls]).toEqual([RECOVER]);
    }
  });

  it('refuses a recover URL that is not http(s), instead of printing it into an href', () => {
    expect(() => buildPasswordChangedMessage({ kind: 'change', lang, at: AT, recoverUrl: 'javascript:alert(1)' })).toThrow();
    expect(() => buildPasswordChangedMessage({ kind: 'change', lang, at: AT, recoverUrl: 'https://x.test/"><script>' })).toThrow();
  });
});

describe('recoverPageUrl', () => {
  it('defaults to the Pages origin and the app base path', () => {
    expect(recoverPageUrl({})).toBe(RECOVER);
  });
  it('uses the first configured origin', () => {
    expect(recoverPageUrl({ ALLOWED_ORIGINS: 'https://trip.example.org,https://other.example.org' })).toBe('https://trip.example.org/tplan/recover.html');
  });
  it('APP_BASE_PATH moves the page (the self-hosted frontend is served at the root)', () => {
    expect(recoverPageUrl({ ALLOWED_ORIGINS: 'https://box.ts.net', APP_BASE_PATH: '/' })).toBe('https://box.ts.net/recover.html');
    expect(recoverPageUrl({ ALLOWED_ORIGINS: 'https://box.ts.net', APP_BASE_PATH: '/app/' })).toBe('https://box.ts.net/app/recover.html');
  });
  it('an invalid APP_BASE_PATH falls back to the default instead of a broken link', () => {
    expect(recoverPageUrl({ APP_BASE_PATH: 'no-slashes' })).toBe(RECOVER);
    expect(recoverPageUrl({ APP_BASE_PATH: '/../x/' })).toBe(RECOVER);
    expect(recoverPageUrl({ APP_BASE_PATH: ' ' })).toBe(RECOVER);
  });
  it('has none when no origin is allowed, and ignores a development origin in production', () => {
    expect(recoverPageUrl({ ENVIRONMENT: 'production', ALLOWED_ORIGINS: '' })).toBeNull();
    expect(recoverPageUrl({ ENVIRONMENT: 'production', ALLOWED_ORIGINS: 'http://localhost:3000' })).toBeNull();
  });
});

describe('buildPasskeyRemovedMessage (ID-D05)', () => {
  const base = { at: AT, recoverUrl: RECOVER, network: '203.0.x.x', device: 'Firefox (Linux)', remaining: 1 };

  it('English: what happened, when, what is left, what to do, and the recover link', () => {
    const m = buildPasskeyRemovedMessage({ ...base, lang: 'en' });
    expect(m.subject).toBe('A passkey was removed from your TPlan account');
    for (const part of [m.text, m.html]) {
      expect(part).toContain('A passkey was just removed');
      expect(part).toContain('15 October 2026, 14:03 UTC');
      expect(part).toContain('2026-10-15T14:03:12Z');
      expect(part).toContain('1 passkey is left on the account.');
      expect(part).toContain('If this was not you, act now:');
      expect(part).toContain(RECOVER);
    }
    expect(m.text).toContain('Approximate origin: network 203.0.x.x, Firefox (Linux).');
  });

  it('Spanish, with the vos', () => {
    const m = buildPasskeyRemovedMessage({ ...base, lang: 'es', remaining: 0 });
    expect(m.subject).toBe('Se quitó una passkey de tu cuenta de TPlan');
    expect(m.text).toContain('15 de octubre de 2026, 14:03 UTC');
    expect(m.text).toContain('No quedan passkeys en la cuenta.');
    expect(m.text).toContain('Si no fuiste vos, actuá ahora:');
    expect(m.text).toContain('Recuperá tu cuenta');
  });

  it('names the page when there is no link, and leaves out what is not known', () => {
    const m = buildPasskeyRemovedMessage({ at: AT, lang: 'en' });
    expect(m.text).toContain('use "Recover my account" on the sign-in page');
    expect(m.text).not.toContain('Approximate origin');
    expect(m.text).not.toContain('left on the account');
  });

  it('carries no credential id, label or token (it never receives one)', () => {
    const m = buildPasskeyRemovedMessage({ ...base, lang: 'en' });
    expect(`${m.subject}${m.text}${m.html}`).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i);
  });
});
