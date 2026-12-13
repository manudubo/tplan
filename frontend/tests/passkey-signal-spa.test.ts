// Roadmap 02 (docs/design/roadmap/02-passkeys-signal-api.md): signalCurrentUserDetails from the app, behind VITE_PASSKEY_SIGNAL.
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isPasskeySignalEnabled } from '@/modules/passkeySignalFlag';
import { base64UrlOfUtf8, SIGNAL_SENT_KEY, signalCurrentUserDetails, type SignalEnv } from '@/modules/passkeySignal';

const USER = { id: 'b7f3c0de-1234-4abc-9def-0123456789ab', username: 'ana@example.com', displayName: 'Ana Pérez' };

function memory(): Pick<Storage, 'getItem' | 'setItem'> & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

function env(over: Partial<SignalEnv> = {}): SignalEnv & { spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(async () => {});
  return {
    keycloakUrl: 'https://trips.example.org/auth',
    pageUrl: 'https://trips.example.org/profile.html',
    api: { signalCurrentUserDetails: spy },
    storage: memory(),
    spy,
    ...over,
  };
}

describe('VITE_PASSKEY_SIGNAL', () => {
  it.each([[undefined], [''], ['false'], ['0'], ['nope']])('is off for %j (the default)', (v) => expect(isPasskeySignalEnabled(v)).toBe(false));
  it.each([['true'], ['1'], ['on'], ['YES']])('is on for %j', (v) => expect(isPasskeySignalEnabled(v)).toBe(true));
  it('is off in this build (nothing sets it)', () => expect(isPasskeySignalEnabled()).toBe(false));
  it('the profile calls the module only behind the switch, and only with a passkey in the list', () => {
    const src = readFileSync(resolve(__dirname, '../src/pages/profile.ts'), 'utf8');
    expect(src).toContain('if (isPasskeySignalEnabled() && credentials.length > 0) signalPasskeyDetails(credentials.length);');
    expect(src).toContain("import('@/modules/passkeySignal')");
    expect(src).not.toMatch(/from '@\/modules\/passkeySignal'/); // loaded on demand, never in the page's own chunk
  });
});

describe('signalCurrentUserDetails', () => {
  it('sends the rpId (Keycloak host), the user handle and the names', () => {
    const e = env();
    expect(signalCurrentUserDetails(USER, 2, e.keycloakUrl, e)).toBe('sent');
    expect(e.spy).toHaveBeenCalledWith({
      rpId: 'trips.example.org',
      userId: base64UrlOfUtf8(USER.id),
      name: 'ana@example.com',
      displayName: 'Ana Pérez',
    });
  });

  it('a root-relative Keycloak URL (the self-hosted build) resolves against the page', () => {
    const e = env({ keycloakUrl: '/auth' });
    expect(signalCurrentUserDetails(USER, 1, e.keycloakUrl, e)).toBe('sent');
    expect(e.spy.mock.calls[0]![0]).toMatchObject({ rpId: 'trips.example.org' });
  });

  it('never from another origin (GitHub Pages): the browser would throw SecurityError', () => {
    const e = env({ pageUrl: 'https://manudubo.github.io/tplan/profile.html', keycloakUrl: 'https://auth.example.org/auth' });
    expect(signalCurrentUserDetails(USER, 1, e.keycloakUrl, e)).toBe('other_origin');
    expect(e.spy).not.toHaveBeenCalled();
  });

  it.each([
    ['no passkeys', 0, USER, 'no_passkeys'],
    ['no user id', 1, { ...USER, id: ' ' }, 'no_user'],
    ['no user name', 1, { ...USER, username: '' }, 'no_user'],
  ] as const)('skips with %s', (_l, count, user, outcome) => {
    const e = env();
    expect(signalCurrentUserDetails(user, count, e.keycloakUrl, e)).toBe(outcome);
    expect(e.spy).not.toHaveBeenCalled();
  });

  it('skips when the browser has no Signal API (feature detection, no throw)', () => {
    const e = env({ api: {} });
    expect(signalCurrentUserDetails(USER, 1, e.keycloakUrl, e)).toBe('unsupported');
    expect(signalCurrentUserDetails(USER, 1, e.keycloakUrl, env({ api: undefined }))).toBe('unsupported');
  });

  it('the display name falls back to the user name', () => {
    const e = env();
    signalCurrentUserDetails({ ...USER, displayName: '  ' }, 1, e.keycloakUrl, e);
    expect(e.spy.mock.calls[0]![0]).toMatchObject({ displayName: 'ana@example.com' });
  });

  it('once per tab for the same details; again when they change', () => {
    const e = env();
    expect(signalCurrentUserDetails(USER, 1, e.keycloakUrl, e)).toBe('sent');
    expect(signalCurrentUserDetails(USER, 1, e.keycloakUrl, e)).toBe('already_sent');
    expect(signalCurrentUserDetails({ ...USER, displayName: 'Ana P.' }, 1, e.keycloakUrl, e)).toBe('sent');
    expect(e.spy).toHaveBeenCalledTimes(2);
    expect((e.storage as ReturnType<typeof memory>).map.has(SIGNAL_SENT_KEY)).toBe(true);
  });

  it('swallows a synchronous throw and a rejected promise (nothing unhandled)', async () => {
    const throwing = env({ api: { signalCurrentUserDetails: () => { throw new DOMException('x', 'SecurityError'); } } });
    expect(() => signalCurrentUserDetails(USER, 1, throwing.keycloakUrl, throwing)).not.toThrow();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const rejecting = env({ api: { signalCurrentUserDetails: () => Promise.reject(new Error('nope')) } });
    signalCurrentUserDetails(USER, 1, rejecting.keycloakUrl, rejecting);
    await new Promise((r) => setTimeout(r, 0));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('works without storage (private mode that throws)', () => {
    const e = env({ storage: { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } } });
    expect(signalCurrentUserDetails(USER, 1, e.keycloakUrl, e)).toBe('sent');
  });
});

describe('base64UrlOfUtf8', () => {
  it('encodes the UTF-8 bytes without padding', () => {
    expect(base64UrlOfUtf8('abc')).toBe('YWJj');
    expect(base64UrlOfUtf8('ñ?>')).toBe('w7E_Pg');
    expect(base64UrlOfUtf8('')).toBe('');
  });
});
