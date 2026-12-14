/**
 * Build-time switch of "create a trip by where you are going" (audit 2026-12-12, REF-03 and UX-03): the create-trip dialog of
 * the dashboard asks "Where are you going?" first (a place search), fills the trip name from the place and the dates (the name
 * stays editable), and the new trip opens with that destination already in it (POST /trips, then POST /trips/:id/destinations).
 *
 * VITE_FEATURE_DEST_FIRST=false|0|off|no turns it off; unset or anything else means on. Off, the dialog is the name-first form it
 * was before (no destination field, the name required). Pure and dependency-free, like optimisticCreateFlag.ts.
 */
export function isDestFirstEnabled(
  flag: string | undefined = import.meta.env.VITE_FEATURE_DEST_FIRST as string | undefined,
): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return !(f === 'false' || f === '0' || f === 'off' || f === 'no');
}
