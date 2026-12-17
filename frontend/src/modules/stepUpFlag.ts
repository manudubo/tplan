/**
 * Build-time switch of the ACR step-up for the account deletion (docs/design/roadmap/03-step-up-acr-borrado.md), the
 * page half of the backend's STEPUP_REQUIRE_ACR.
 *
 * Opt-in: VITE_STEPUP_ACR=true|1|on|yes turns it on; unset or anything else means off, and then the page behaves as
 * before (a 403 `step_up_required` it never expects reads as an unknown failure). On, the sign-in before a deletion asks
 * Keycloak for `acr_values`: 2 (passkey) for an account with a passkey and for deleting a passkey, 1 (a fresh
 * password) for an account without one; the server's 403 `step_up_required` names the level and the page asks again.
 * Pure and dependency-free, like the other *Flag.ts modules.
 */
export function isStepUpAcrEnabled(flag: string | undefined = import.meta.env.VITE_STEPUP_ACR as string | undefined): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}

/** The Level of Authentication the server asks for (backend account/stepup.ts STEPUP_ACR_LEVEL): 2 = passkey. */
export const STEPUP_ACR_VALUES = '2';

/** The level of a fresh password sign-in (backend PASSWORD_ACR_LEVEL): enough to delete an account without a passkey. */
export const PASSWORD_ACR_VALUES = '1';

/**
 * The extra keycloak-js login options of the sign-in before a deletion: none while the switch is off. `acrValues` is
 * the level to ask for, normally the one the server named in its 403 `step_up_required`; anything but one digit falls
 * back to the passkey level, the stricter one.
 */
export function stepUpLoginOptions(
  enabled: boolean = isStepUpAcrEnabled(),
  acrValues: string | null | undefined = STEPUP_ACR_VALUES,
): { acrValues?: string } {
  if (!enabled) return {};
  return { acrValues: typeof acrValues === 'string' && /^[1-9]$/.test(acrValues) ? acrValues : STEPUP_ACR_VALUES };
}

/**
 * The level to ask for before deleting the account, before the server has said anything (decision 1 of
 * docs/design/STEPUP-AND-CLIENT-SET.md): the passkey when the profile listed one, else a fresh password. The server
 * decides from Keycloak's own list; if this guess is low (the list did not load), its 403 names the right level and
 * the page asks again with it.
 */
export function deletionAcrValues(listedPasskeys: number): string {
  return listedPasskeys > 0 ? STEPUP_ACR_VALUES : PASSWORD_ACR_VALUES;
}
