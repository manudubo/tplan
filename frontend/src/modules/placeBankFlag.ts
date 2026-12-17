/**
 * Build-time switch of the place bank in the trip editor (docs/design/PLACE-BANK.md): ideas without a day, kept in the
 * trip (backend table bank_places, migration 0039), moved to a day with "Pasar a un día..." or spread over the days in one go.
 *
 * Opt-in: VITE_FEATURE_PLACE_BANK=true|1|on|yes turns it on; unset or anything else means off, and then the editor is the
 * one it always was (a place is added straight to the selected day). Pure and dependency-free, like handoffFlag.ts.
 */
export function isPlaceBankEnabled(
  flag: string | undefined = import.meta.env.VITE_FEATURE_PLACE_BANK as string | undefined,
): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}
