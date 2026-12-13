/**
 * Build-time switch of the ACR step-up for the account deletion (docs/design/roadmap/03-step-up-acr-borrado.md), the
 * page half of the backend's STEPUP_REQUIRE_ACR.
 *
 * Opt-in: VITE_STEPUP_ACR=true|1|on|yes turns it on; unset or anything else means off, and then the page behaves as
 * before (a 403 `step_up_required` it never expects reads as an unknown failure). On, the sign-in before a deletion asks
 * Keycloak for `acr_values` STEPUP_ACR_VALUES and the server's 403 `step_up_required` offers that sign-in again.
 * Pure and dependency-free, like the other *Flag.ts modules.
 */
export function isStepUpAcrEnabled(flag: string | undefined = import.meta.env.VITE_STEPUP_ACR as string | undefined): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}

/** The Level of Authentication the server asks for (backend account/stepup.ts STEPUP_ACR_LEVEL): 2 = passkey. */
export const STEPUP_ACR_VALUES = '2';

/** The extra keycloak-js login options of the sign-in before a deletion: none while the switch is off. */
export function stepUpLoginOptions(enabled: boolean = isStepUpAcrEnabled()): { acrValues?: string } {
  return enabled ? { acrValues: STEPUP_ACR_VALUES } : {};
}
