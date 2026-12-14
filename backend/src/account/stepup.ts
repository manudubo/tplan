// Step-up with ACR for the account deletion (docs/design/roadmap/03-step-up-acr-borrado.md, docs/design/STEPUP-AND-CLIENT-SET.md).
//
// Off (the default, and anything but "true" or "1"): the deletion asks only for a recent sign-in (auth_time, as before).
// On: it also asks for an `acr` of at least STEPUP_ACR_LEVEL, the Level of Authentication Keycloak puts in the token when
// the realm maps the passkey step to it (`acr.loa.map` = {"passkey":"2","password":"1"}). Without the realm part every
// deletion would be refused, so the owner turns this on only after the LoA flow (a -vN clone) is live.

import { REAUTH_MAX_AGE_S } from './deletion';

/** The environment variable that turns the ACR step-up on. */
export const STEPUP_ACR_FLAG = 'STEPUP_REQUIRE_ACR';

/** The Level of Authentication a deletion needs: 2 = passkey in the realm's acr.loa.map. */
export const STEPUP_ACR_LEVEL = 2;

export function stepUpAcrRequired(env: { STEPUP_REQUIRE_ACR?: string | undefined } | undefined): boolean {
  const v = env?.STEPUP_REQUIRE_ACR?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

/**
 * Does the token's `acr` reach the level? Keycloak sends the level as a string of digits ("0" for an SSO cookie sign-in,
 * "1", "2"). Anything else (missing, a name, a URI, a negative or non-integer number) proves nothing: fail closed.
 */
export function hasStepUpAcr(acr: unknown, level: number = STEPUP_ACR_LEVEL): boolean {
  const text = typeof acr === 'number' && Number.isInteger(acr) ? String(acr) : acr;
  if (typeof text !== 'string' || !/^\d{1,3}$/.test(text)) return false;
  return Number(text) >= level;
}

/**
 * The extension members of the 403 `step_up_required` problem: what the page passes to the sign-in (OIDC `acr_values`
 * and `max_age`), the same pair RFC 9470 carries in `WWW-Authenticate` for its 401.
 */
export function stepUpChallenge(): { acr_values: string; max_age: number } {
  return { acr_values: String(STEPUP_ACR_LEVEL), max_age: REAUTH_MAX_AGE_S };
}
