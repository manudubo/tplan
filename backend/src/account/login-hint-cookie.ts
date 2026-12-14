/**
 * PRD-02 (docs/audits/2026-12-12-auditoria-completa/14-contraste-produccion.md): after an account is deleted, the
 * sign-in page must not greet the next person with the deleted address and a ticked "Remember me".
 *
 * Both come from Keycloak's login-hint cookie, KEYCLOAK_REMEMBER_ME ("username:<email>"), which Keycloak writes on a
 * sign-in with "Remember me" ticked and keeps for a year, HttpOnly, on its own host, with the realm path
 * (`<KC path>/realms/<realm>/`). Deleting the user in Keycloak leaves it in the browser, and page script cannot read or
 * remove an HttpOnly cookie, so the response that confirms the deletion expires it.
 *
 * It reaches the browser only when the API and Keycloak share a host (single-host layout, which the self-hosted
 * frontend requires: docs/design/FRONTEND-SAME-ORIGIN.md); a browser drops a Set-Cookie for another host or a
 * cross-site fetch. With split hosts the login theme's own default (box not ticked, japan-trip-v5) makes the next
 * sign-in expire it. Nothing here names the person: the value is empty and the cookie is only told to expire.
 */
import { keycloakEndpoints } from '../auth/keycloak';
import type { Env } from '../types';

export const LOGIN_HINT_COOKIE = 'KEYCLOAK_REMEMBER_ME';

/**
 * The Set-Cookie values that expire the login-hint cookie, or none when the issuer is not a usable URL. Keycloak uses
 * the realm path with a trailing slash; the form without it is expired too (a browser ignores one that matches nothing).
 */
export function expireLoginHintCookies(env: Pick<Env, 'KEYCLOAK_URL' | 'KEYCLOAK_REALM' | 'KEYCLOAK_ISSUER' | 'KEYCLOAK_JWKS_URL'>): string[] {
  let issuer: URL;
  try {
    issuer = new URL(keycloakEndpoints(env).issuer);
  } catch {
    return [];
  }
  if (issuer.protocol !== 'https:' && issuer.protocol !== 'http:') return [];
  const realmPath = issuer.pathname.replace(/\/+$/, '');
  if (!/^(\/[A-Za-z0-9._~%-]+)*\/realms\/[A-Za-z0-9._~%-]+$/.test(realmPath)) return [];
  // Keycloak marks it Secure (and SameSite=None) over https; an expiry for a Secure cookie must be Secure itself.
  const secure = issuer.protocol === 'https:' ? '; Secure; SameSite=None' : '; SameSite=Lax';
  return [`${realmPath}/`, realmPath].map(
    (path) => `${LOGIN_HINT_COOKIE}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly${secure}`,
  );
}
