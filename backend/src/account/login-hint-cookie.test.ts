import { describe, it, expect } from 'vitest';
import { expireLoginHintCookies, LOGIN_HINT_COOKIE } from './login-hint-cookie';

// PRD-02: what the deletion response sends to forget Keycloak's login hint (KEYCLOAK_REMEMBER_ME).
const env = (over: Record<string, string> = {}) => ({ KEYCLOAK_URL: 'https://host.example.org/auth', KEYCLOAK_REALM: 'japan-trip', ...over });

describe('expireLoginHintCookies (PRD-02)', () => {
  it('single host under /auth: expires the cookie on the realm path Keycloak uses, Secure over https, with no value', () => {
    const cookies = expireLoginHintCookies(env());
    expect(cookies).toEqual([
      'KEYCLOAK_REMEMBER_ME=; Path=/auth/realms/japan-trip/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None',
      'KEYCLOAK_REMEMBER_ME=; Path=/auth/realms/japan-trip; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None',
    ]);
    expect(LOGIN_HINT_COOKIE).toBe('KEYCLOAK_REMEMBER_ME');
  });

  it('Keycloak at the root of its host, and an explicit public issuer, give the right path', () => {
    expect(expireLoginHintCookies(env({ KEYCLOAK_URL: 'https://auth.example.org/' }))[0]).toContain('Path=/realms/japan-trip/;');
    expect(expireLoginHintCookies(env({ KEYCLOAK_ISSUER: 'https://app.example.org/sso/realms/other' }))[0]).toContain('Path=/sso/realms/other/;');
  });

  it('plain http (local development) is not marked Secure, or the browser would refuse it', () => {
    const [first] = expireLoginHintCookies(env({ KEYCLOAK_URL: 'http://localhost:8080' }));
    expect(first).toContain('Path=/realms/japan-trip/;');
    expect(first).not.toContain('Secure');
  });

  it.each([
    ['no Keycloak URL', { KEYCLOAK_URL: '' }],
    ['a URL that is not one', { KEYCLOAK_URL: 'not a url' }],
    ['another scheme', { KEYCLOAK_URL: 'ftp://host/auth' }],
    ['a path with a header break', { KEYCLOAK_ISSUER: 'https://host/realms/a;Domain=evil.example' }],
  ])('sends nothing with %s', (_label, over) => {
    expect(expireLoginHintCookies(env(over))).toEqual([]);
  });
});
