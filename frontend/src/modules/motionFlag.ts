/**
 * Build-time switch of motion v2 (docs/design/MOTION-SYSTEM.md, "Qué habilita el flag"): same-document View Transitions for
 * the day tabs (city pages, trip page, editor), a stop dropped in a new place in the editor's route, and a sheet or dialog
 * that the person closes. The motion tokens, the rules and the reduced-motion override hold either way.
 *
 * Opt-in: VITE_FEATURE_MOTION_V2=true|1|on|yes turns it on; unset or anything else means off, and then every one of those
 * changes is applied at once, exactly as before. Pure and dependency-free, like handoffFlag.ts.
 */
export function isMotionV2Enabled(
  flag: string | undefined = import.meta.env.VITE_FEATURE_MOTION_V2 as string | undefined,
): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}
