// Roadmap 02 (docs/design/roadmap/02-passkeys-signal-api.md): the WebAuthn Signal API from the app, behind VITE_PASSKEY_SIGNAL.
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isPasskeySignalEnabled } from '@/modules/passkeySignalFlag';
import {
  base64UrlOfUtf8,
  markerHash,
  SIGNAL_ACCEPTED_KEY,
  SIGNAL_SENT_KEY,
  signalAllAcceptedCredentials,
  signalCurrentUserDetails,
  signalUnknownCredential,
  type AcceptedIds,
  type SignalEnv,
} from '@/modules/passkeySignal';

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

const ID_A = 'AAECAwQFBgcICQoLDA0ODw'; // 16 bytes, base64url
const ID_B = '__79_Pv6-fj39vX08_Lx8O_u7ew'; // 20 bytes, base64url
const ACCEPTED: AcceptedIds = { userId: base64UrlOfUtf8(USER.id), credentialIds: [ID_A, ID_B], complete: true };

function allApis() {
  const details = vi.fn(async () => {});
  const accepted = vi.fn(async () => {});
  const unknown = vi.fn(async () => {});
  return { details, accepted, unknown, api: { signalCurrentUserDetails: details, signalAllAcceptedCredentials: accepted, signalUnknownCredential: unknown } };
}

describe('signalCurrentUserDetails: again only when the name or e-mail changed (per browser)', () => {
  it('first time sent, same details skipped, a changed e-mail (user name) sent', () => {
    const lasting = memory();
    const e = env({ storage: memory(), lasting });
    expect(signalCurrentUserDetails(USER, 1, e.keycloakUrl, e)).toBe('sent');
    // A new tab of the same browser: a fresh sessionStorage, the same localStorage.
    const next = env({ storage: memory(), lasting, api: e.api });
    expect(signalCurrentUserDetails(USER, 1, next.keycloakUrl, next)).toBe('already_sent');
    expect(signalCurrentUserDetails({ ...USER, username: 'ana.perez@example.com' }, 1, next.keycloakUrl, next)).toBe('sent');
    expect(e.spy).toHaveBeenCalledTimes(2);
    expect(e.spy.mock.calls[1]![0]).toMatchObject({ name: 'ana.perez@example.com' });
  });

  it('keeps a hash, never the names in clear', () => {
    const lasting = memory();
    const e = env({ lasting });
    signalCurrentUserDetails(USER, 1, e.keycloakUrl, e);
    const stored = lasting.map.get(SIGNAL_SENT_KEY)!;
    expect(stored).toMatch(/^[0-9a-f]{8}$/);
    expect(stored).not.toContain('ana');
    expect(markerHash('a')).not.toBe(markerHash('b'));
  });
});

describe('signalAllAcceptedCredentials (after the profile lists the passkeys)', () => {
  it('sends the rpId, the user handle and every accepted id', () => {
    const a = allApis();
    const e = env({ api: a.api });
    expect(signalAllAcceptedCredentials(ACCEPTED, 2, USER.id, e.keycloakUrl, e)).toBe('sent');
    expect(a.accepted).toHaveBeenCalledWith({ rpId: 'trips.example.org', userId: base64UrlOfUtf8(USER.id), allAcceptedCredentialIds: [ID_A, ID_B] });
  });

  it.each([
    ['the backend does not serve the ids (PASSKEYS_FROM_BACKEND off)', null, 2, 'not_served'],
    ['an empty list (never: it would hide every passkey)', { ...ACCEPTED, credentialIds: [] }, 1, 'no_passkeys'],
    ['no passkey on screen', ACCEPTED, 0, 'no_passkeys'],
    ['the server could not read one id', { ...ACCEPTED, complete: false }, 2, 'incomplete'],
    ['fewer ids than passkeys on screen', { ...ACCEPTED, credentialIds: [ID_A] }, 2, 'shorter_than_listed'],
    ["another account's user handle", { ...ACCEPTED, userId: base64UrlOfUtf8('someone-else') }, 2, 'other_user'],
    ['an id that is not base64url', { ...ACCEPTED, credentialIds: [ID_A, 'not+base64/url=='] }, 2, 'bad_id'],
  ] as Array<[string, AcceptedIds | null, number, string]>)('sends nothing when %s', (_l, accepted, listed, outcome) => {
    const a = allApis();
    const e = env({ api: a.api });
    expect(signalAllAcceptedCredentials(accepted, listed, USER.id, e.keycloakUrl, e)).toBe(outcome);
    expect(a.accepted).not.toHaveBeenCalled();
  });

  it('no Signal API, or only the other two methods: nothing happens (feature detection)', () => {
    expect(signalAllAcceptedCredentials(ACCEPTED, 2, USER.id, 'https://trips.example.org/auth', env({ api: undefined }))).toBe('unsupported');
    expect(signalAllAcceptedCredentials(ACCEPTED, 2, USER.id, 'https://trips.example.org/auth', env())).toBe('unsupported');
  });

  it('never from another origin', () => {
    const a = allApis();
    const e = env({ api: a.api, pageUrl: 'https://manudubo.github.io/tplan/profile.html', keycloakUrl: 'https://auth.example.org/auth' });
    expect(signalAllAcceptedCredentials(ACCEPTED, 2, USER.id, e.keycloakUrl, e)).toBe('other_origin');
    expect(a.accepted).not.toHaveBeenCalled();
  });

  it('once per tab for the same list, again after it changed; a repeated id is sent once', () => {
    const a = allApis();
    const e = env({ api: a.api });
    expect(signalAllAcceptedCredentials({ ...ACCEPTED, credentialIds: [ID_A, ID_B, ID_A] }, 2, USER.id, e.keycloakUrl, e)).toBe('sent');
    expect((a.accepted.mock.calls[0] as unknown[])[0]).toMatchObject({ allAcceptedCredentialIds: [ID_A, ID_B] });
    expect(signalAllAcceptedCredentials({ ...ACCEPTED, credentialIds: [ID_B, ID_A] }, 2, USER.id, e.keycloakUrl, e)).toBe('already_sent');
    expect(signalAllAcceptedCredentials({ ...ACCEPTED, credentialIds: [ID_A] }, 1, USER.id, e.keycloakUrl, e)).toBe('sent');
    expect(a.accepted).toHaveBeenCalledTimes(2);
    expect((e.storage as ReturnType<typeof memory>).map.get(SIGNAL_ACCEPTED_KEY)).toMatch(/^[0-9a-f]{8}$/);
  });

  it('swallows a throw and a rejection', async () => {
    const throwing = env({ api: { signalAllAcceptedCredentials: () => { throw new DOMException('x', 'SecurityError'); } } });
    expect(() => signalAllAcceptedCredentials(ACCEPTED, 2, USER.id, throwing.keycloakUrl, throwing)).not.toThrow();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const rejecting = env({ api: { signalAllAcceptedCredentials: () => Promise.reject(new Error('nope')) } });
    signalAllAcceptedCredentials(ACCEPTED, 2, USER.id, rejecting.keycloakUrl, rejecting);
    await new Promise((r) => setTimeout(r, 0));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('signalUnknownCredential (after the backend deleted a passkey)', () => {
  it('sends the rpId and the WebAuthn id the DELETE answered', () => {
    const a = allApis();
    const e = env({ api: a.api });
    expect(signalUnknownCredential(ID_A, e.keycloakUrl, e)).toBe('sent');
    expect(a.unknown).toHaveBeenCalledWith({ rpId: 'trips.example.org', credentialId: ID_A });
  });

  it.each([[undefined], [''], ['short'], ['has+plus/and=pad'], [42]])('nothing for a missing or malformed id %j', (id) => {
    const a = allApis();
    const e = env({ api: a.api });
    expect(signalUnknownCredential(id, e.keycloakUrl, e)).toBe('bad_id');
    expect(a.unknown).not.toHaveBeenCalled();
  });

  it('no Signal API (Firefox, older Safari): nothing happens; another origin: nothing either', () => {
    expect(signalUnknownCredential(ID_A, 'https://trips.example.org/auth', env({ api: {} }))).toBe('unsupported');
    const a = allApis();
    const other = env({ api: a.api, pageUrl: 'https://manudubo.github.io/tplan/profile.html', keycloakUrl: 'https://auth.example.org/auth' });
    expect(signalUnknownCredential(ID_A, other.keycloakUrl, other)).toBe('other_origin');
    expect(a.unknown).not.toHaveBeenCalled();
  });

  it('swallows a rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const e = env({ api: { signalUnknownCredential: () => Promise.reject(new DOMException('x', 'NotAllowedError')) } });
    expect(signalUnknownCredential(ID_A, e.keycloakUrl, e)).toBe('sent');
    await new Promise((r) => setTimeout(r, 0));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('call sites in the profile page (behind VITE_PASSKEY_SIGNAL, loaded on demand)', () => {
  const src = readFileSync(resolve(__dirname, '../src/pages/profile.ts'), 'utf8');
  it('the accepted list only when the list on screen came from the backend (PASSKEYS_FROM_BACKEND)', () => {
    expect(src).toContain('const fromBackend = passkeyListFromBackend() === true;');
    expect(src).toContain('if (fromBackend) m.signalAllAcceptedCredentials(await listMyPasskeyIds(), count, info.id, KEYCLOAK_URL);');
  });
  it('the unknown credential right after a successful delete, with the id the server answered, only behind the switch', () => {
    expect(src).toMatch(/const deleted = await deleteMyPasskey\(credentialId\);\s*signalDeletedPasskey\(deleted\?\.credentialId\);/);
    expect(src).toMatch(/function signalDeletedPasskey[\s\S]{0,120}if \(!isPasskeySignalEnabled\(\) \|\| !credentialId\) return;/);
    expect(src).toContain('.then((m) => m.signalUnknownCredential(credentialId, KEYCLOAK_URL))');
  });
});
