// Step-up with ACR for the account deletion (docs/design/roadmap/03-step-up-acr-borrado.md, docs/design/STEPUP-AND-CLIENT-SET.md).
//
// Off (the default, and anything but "true" or "1"): the deletion asks only for a recent sign-in (auth_time, as before).
// On: it also asks for an `acr` of the level the account can reach (design decision 1, taken 2026-12-17):
//   - an account with a passkey needs LoA 2, a passkey step (the realm's LoA flow, terraform/keycloak/stepup-flow.tf);
//   - an account with only a password needs LoA 1 and a fresh sign-in, that is: its password typed again within
//     REAUTH_MAX_AGE_S. It has no stronger factor, asking for one would only lock it out of deleting (the right to
//     erasure holds for every account, also on a device without WebAuthn), and Keycloak 26 has no "user has no passkey"
//     condition to express this in the flow: a skipped conditional subflow counts as passed. So the backend decides from
//     the account's credentials, and the realm only has to put the right level in the token.
// The same rule guards removing a passkey (routes/users.ts): otherwise a stolen password could remove the passkeys first
// and then delete the account as a password-only one.
// Without the realm part every passkey account would be refused, so the owner turns this on only after the LoA flow
// (browser-passkey-v2) is live: docs/security/stepup-acr-runbook.md.

import { REAUTH_MAX_AGE_S } from './deletion';

/** The environment variable that turns the ACR step-up on. */
export const STEPUP_ACR_FLAG = 'STEPUP_REQUIRE_ACR';

/** The Level of Authentication of a passkey step: 2 in the realm's acr.loa.map. */
export const STEPUP_ACR_LEVEL = 2;

/** The level of a password sign-in. */
export const PASSWORD_ACR_LEVEL = 1;

/**
 * The realm's `acr.loa.map` (terraform/keycloak/stepup-flow.tf, local.acr_loa_map; a test keeps both equal). With the map
 * set, Keycloak writes the map's name for the level into the token (`passkey`), not the digits.
 */
export const ACR_LOA_MAP: Readonly<Record<string, number>> = Object.freeze({ password: 1, passkey: 2 });

export function stepUpAcrRequired(env: { STEPUP_REQUIRE_ACR?: string | undefined } | undefined): boolean {
  const v = env?.STEPUP_REQUIRE_ACR?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

/**
 * The level the token's `acr` stands for: a string of digits ("0" for an SSO cookie sign-in, "1", "2") or a name of the
 * realm's map. Anything else (missing, another name, a URI, a negative or non-integer number) is null: it proves nothing.
 */
export function acrLevel(acr: unknown): number | null {
  const text = typeof acr === 'number' && Number.isInteger(acr) ? String(acr) : acr;
  if (typeof text !== 'string') return null;
  if (/^\d{1,3}$/.test(text)) return Number(text);
  return Object.prototype.hasOwnProperty.call(ACR_LOA_MAP, text) ? ACR_LOA_MAP[text]! : null;
}

/** Does the token's `acr` reach the level? Fail closed on anything acrLevel does not know. */
export function hasStepUpAcr(acr: unknown, level: number = STEPUP_ACR_LEVEL): boolean {
  const reached = acrLevel(acr);
  return reached !== null && reached >= level;
}

/** Decision 1: the level an account must show, from whether it holds a passkey. */
export function requiredStepUpLevel(hasPasskey: boolean): number {
  return hasPasskey ? STEPUP_ACR_LEVEL : PASSWORD_ACR_LEVEL;
}

/**
 * The extension members of the 403 `step_up_required` problem: what the page passes to the sign-in (OIDC `acr_values`
 * and `max_age`), the same pair RFC 9470 carries in `WWW-Authenticate` for its 401. Digits, not the map's name: Keycloak
 * reads a number in acr_values as the level whether or not the realm has a map.
 */
export function stepUpChallenge(level: number = STEPUP_ACR_LEVEL): { acr_values: string; max_age: number } {
  return { acr_values: String(level), max_age: REAUTH_MAX_AGE_S };
}
