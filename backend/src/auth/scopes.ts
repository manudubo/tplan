import type { Env, KeycloakJwtPayload } from '../types';
import { allowedAuthorizedParties } from './keycloak';

/**
 * IDP-03 / AI-10 (audit 2026-12-12): scopes for clients other than the first-party SPA.
 *
 * Today the only accepted client (`ALLOWED_AZP`) is the SPA, and it keeps full access: per-trip roles (owner, editor,
 * viewer) authorize what it may do. The day another client is accepted (an agent, the read-only MCP server of
 * docs/design, an integration), it must be given LESS than everything. Such a client is listed in `ALLOWED_AZP` but
 * not in `FULL_ACCESS_AZP`, and its token must carry the scope the request needs:
 *
 *   tplan:read     GET, HEAD and OPTIONS on the API
 *   tplan:write    any other method
 *   tplan:account  anything under /users and /auth (the account itself: profile, deletion, recovery, password)
 *
 * The scopes are optional client scopes in Keycloak (terraform/keycloak, prepared, not applied).
 */
export const SCOPES = { read: 'tplan:read', write: 'tplan:write', account: 'tplan:account' } as const;
export type TplanScope = (typeof SCOPES)[keyof typeof SCOPES];

function csv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/** Clients that keep full access without scopes. Defaults to every accepted client, which is today's behaviour. */
export function fullAccessParties(env: Pick<Env, 'FULL_ACCESS_AZP' | 'ALLOWED_AZP' | 'VALID_AUDIENCES'>): string[] {
  const explicit = csv(env.FULL_ACCESS_AZP);
  return explicit.length > 0 ? explicit : allowedAuthorizedParties(env);
}

/** The scope a request needs. `path` is the request path (with or without the /api prefix). */
export function requiredScope(method: string, path: string): TplanScope {
  const rest = path.replace(/^(?:\/[^/]+)*?\/api(?=\/)/, '');
  if (/^\/(?:users|auth)(?:\/|$)/.test(rest)) return SCOPES.account;
  const m = method.toUpperCase();
  return m === 'GET' || m === 'HEAD' || m === 'OPTIONS' ? SCOPES.read : SCOPES.write;
}

export function grantedScopes(payload: Pick<KeycloakJwtPayload, 'scope'>): Set<string> {
  return new Set(typeof payload.scope === 'string' ? payload.scope.split(' ').filter((s) => s !== '') : []);
}

/** null when the token may make this request, else the scope it lacks. */
export function missingScope(
  payload: Pick<KeycloakJwtPayload, 'azp' | 'scope'>,
  env: Pick<Env, 'FULL_ACCESS_AZP' | 'ALLOWED_AZP' | 'VALID_AUDIENCES'>,
  method: string,
  path: string,
): TplanScope | null {
  if (typeof payload.azp === 'string' && fullAccessParties(env).includes(payload.azp)) return null;
  const needed = requiredScope(method, path);
  return grantedScopes(payload).has(needed) ? null : needed;
}
