// IDP-03 v2 (docs/security/api-audience-and-scopes.md): with the v2 account roles the SPA token keeps view-profile only, so
// the profile page reads the account's passkeys from the backend (GET /api/users/me/passkeys) when the backend serves them,
// and from Keycloak's Account REST API when it answers 404 (PASSKEYS_FROM_BACKEND off, the default).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('mock-token'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  login: vi.fn().mockResolvedValue(undefined),
  revalidateSession: vi.fn().mockResolvedValue(true),
  expireSession: vi.fn(),
  getAuthStatus: vi.fn().mockReturnValue('authenticated'),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));

import { listMyPasskeyIds, listMyPasskeys, type ApiPasskey } from '@/api/client';
import { __resetPasskeySourceForTests, passkeyListFromBackend, readAccountPasskeys } from '@/modules/passkeySource';
import type { PasskeyCredential } from '@/modules/passkeyList';

const problem = (status: number, code: string) =>
  new Response(JSON.stringify({ type: 'about:blank', title: 'x', status, code, success: false, error: code }), {
    status, headers: { 'Content-Type': 'application/problem+json' },
  });

beforeEach(() => __resetPasskeySourceForTests());
afterEach(() => vi.restoreAllMocks());

describe('listMyPasskeys (GET /users/me/passkeys)', () => {
  it('returns the list the backend serves', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      success: true, data: [{ id: 'a', type: 'webauthn-passwordless', userLabel: 'Phone', createdDate: 5 }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await expect(listMyPasskeys()).resolves.toEqual([{ id: 'a', type: 'webauthn-passwordless', userLabel: 'Phone', createdDate: 5 }]);
    expect(String(fetchSpy.mock.calls[0]![0])).toMatch(/\/users\/me\/passkeys$/);
  });

  it('null on 404 (the backend does not serve the list), and any other failure throws', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(problem(404, 'not_found'));
    await expect(listMyPasskeys()).resolves.toBeNull();
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(problem(503, 'try_again_later'));
    await expect(listMyPasskeys()).rejects.toMatchObject({ status: 503 });
  });
});

describe('readAccountPasskeys: the profile page list', () => {
  const kcList: PasskeyCredential[] = [{ id: 'kc', type: 'webauthn-passwordless', userLabel: 'From Keycloak' }];

  it('uses the backend when it serves the list, and never asks Keycloak then', async () => {
    const readKeycloak = vi.fn(async () => kcList);
    const backend: ApiPasskey[] = [
      { id: 'a', type: 'webauthn-passwordless', userLabel: 'Phone', createdDate: 1_760_000_000_000 },
      { id: 'b', type: 'webauthn-passwordless', userLabel: null, createdDate: null },
    ];
    const list = await readAccountPasskeys(readKeycloak, async () => backend);
    expect(list).toEqual([
      { id: 'a', type: 'webauthn-passwordless', userLabel: 'Phone', createdDate: 1_760_000_000_000 },
      { id: 'b', type: 'webauthn-passwordless' },
    ]);
    expect(readKeycloak).not.toHaveBeenCalled();
  });

  it('a 404 means Keycloak, and the backend is not asked again on the same page', async () => {
    const readKeycloak = vi.fn(async () => kcList);
    const readBackend = vi.fn(async () => null);
    expect(await readAccountPasskeys(readKeycloak, readBackend)).toEqual(kcList);
    expect(await readAccountPasskeys(readKeycloak, readBackend)).toEqual(kcList);
    expect(readBackend).toHaveBeenCalledTimes(1);
    expect(readKeycloak).toHaveBeenCalledTimes(2);
  });

  it('a backend that serves the list but fails now is an error, not a silent switch to Keycloak', async () => {
    const readKeycloak = vi.fn(async () => kcList);
    await expect(readAccountPasskeys(readKeycloak, async () => { throw new Error('503'); })).rejects.toThrow('503');
    expect(readKeycloak).not.toHaveBeenCalled();
  });

  it('the profile page reads its list through readAccountPasskeys', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const src = readFileSync(resolve(__dirname, '../src/pages/profile.ts'), 'utf8');
    expect(src).toMatch(/return readAccountPasskeys\(fetchPasskeysFromKeycloak\)/);
  });
});

// Roadmap 02: the accepted list of the Signal API is asked for only when the list on screen is the backend's.
describe('passkeyListFromBackend and listMyPasskeyIds (roadmap 02)', () => {
  it('null before any list, true after the backend served it, false after a 404 sent the page to Keycloak', async () => {
    expect(passkeyListFromBackend()).toBeNull();
    await readAccountPasskeys(async () => [], async () => []);
    expect(passkeyListFromBackend()).toBe(true);
    __resetPasskeySourceForTests();
    await readAccountPasskeys(async () => [], async () => null);
    expect(passkeyListFromBackend()).toBe(false);
  });

  it('listMyPasskeyIds: the answer when well formed, null on 404 or a malformed body, throws otherwise', async () => {
    const ok = { userId: 'YWJj', credentialIds: ['AAECAwQFBgcICQoLDA0ODw'], complete: true };
    const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValueOnce(json(ok));
    await expect(listMyPasskeyIds()).resolves.toEqual(ok);
    expect(String(fetchSpy.mock.calls[0]![0])).toMatch(/\/users\/me\/passkeys\/ids$/);
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(problem(404, 'not_found'));
    await expect(listMyPasskeyIds()).resolves.toBeNull();
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(json({ userId: 'YWJj', credentialIds: [1], complete: true }));
    await expect(listMyPasskeyIds()).resolves.toBeNull();
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(problem(503, 'try_again_later'));
    await expect(listMyPasskeyIds()).rejects.toMatchObject({ status: 503 });
  });
});
