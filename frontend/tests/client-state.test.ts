// Per-account browser state and what logout forgets (SESS-AUDIT-09). The keys are written by the real
// modules (passkey campaign store, e-mail verification signal and cooldown), so a renamed key or a new
// prefix that clientState.ts does not know fails here instead of surviving sign-out unnoticed.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { PASSKEY_NUDGE_COOKIE_PREFIX, USER_STORAGE_PREFIXES, clearUserStorage, passkeyNudgeCookie } from '@/auth/clientState';
import { createPrefsStore, LOCAL_KEY_PREFIX } from '@/modules/passkeyCampaign';
import { VERIFIED_SIGNAL_PREFIX } from '@/auth/verifyEmail';
import { createCooldown } from '@/modules/cooldown';

vi.mock('@/auth/keycloak', () => ({ keycloak: {}, hasSessionHint: () => true, loginRedirectUri: () => '', getToken: vi.fn(), keycloakBaseUrl: () => '', KEYCLOAK_REALM: 'r' }));

afterEach(() => {
  localStorage.clear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('clearUserStorage', () => {
  it('removes every key the app writes per account, whoever wrote it', async () => {
    const store = createPrefsStore('sub-1', null, async () => {});
    await store.save({ never: true, snoozeUntil: 0, shown: 1 });
    await createPrefsStore('sub-1', null, async () => {}, 'passwordBackup').save({ never: false, snoozeUntil: 5, shown: 2 });
    localStorage.setItem(`${VERIFIED_SIGNAL_PREFIX}sub-1`, '1');
    createCooldown('email-verify.sub-1').start(30);
    localStorage.setItem(`${LOCAL_KEY_PREFIX}sub-2`, '{}'); // a second account on the same browser
    expect(localStorage.length).toBe(5);

    expect(clearUserStorage()).toBe(5);
    expect(localStorage.length).toBe(0);
  });

  it('leaves everything that is not about an account', () => {
    const keep = ['travelmap.theme', 'travelmap.auth.hint', 'travelmap.cooldown.recover-request', 'kc-callback-abc', 'unrelated'];
    for (const k of keep) localStorage.setItem(k, 'v');
    localStorage.setItem(`${USER_STORAGE_PREFIXES[0]}sub-1`, 'x');
    clearUserStorage();
    expect(Object.keys(localStorage).sort()).toEqual([...keep].sort());
  });

  it('is a no-op on empty storage and survives storage that throws', () => {
    expect(clearUserStorage()).toBe(0);
    vi.spyOn(Storage.prototype, 'key').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    localStorage.setItem(`${USER_STORAGE_PREFIXES[0]}sub-1`, 'x');
    expect(() => clearUserStorage()).not.toThrow();
  });
});

describe('passkeyNudgeCookie', () => {
  it('names the account, lasts 30 days, is Strict and carries an explicit Path', () => {
    expect(passkeyNudgeCookie('sub-1')).toBe('pnk_sub-1=1; max-age=2592000; Path=/; SameSite=Strict');
    expect(passkeyNudgeCookie('sub-1').startsWith(PASSKEY_NUDGE_COOKIE_PREFIX)).toBe(true);
  });

  it('is scoped to the app base path, not to the directory of the page', () => {
    vi.stubEnv('BASE_URL', '/tplan');
    expect(passkeyNudgeCookie('sub-1')).toContain('Path=/tplan/;');
    vi.stubEnv('BASE_URL', '/tplan/');
    expect(passkeyNudgeCookie('sub-1')).toContain('Path=/tplan/;');
  });

  it('is not Secure over plain http (a Secure cookie could not be stored on http://localhost)', () => {
    expect(window.location.protocol).toBe('http:');
    expect(passkeyNudgeCookie('sub-1')).not.toContain('Secure');
    document.cookie = passkeyNudgeCookie('sub-http');
    expect(document.cookie).toContain('pnk_sub-http=1');
    document.cookie = 'pnk_sub-http=; max-age=0; Path=/';
  });
});
