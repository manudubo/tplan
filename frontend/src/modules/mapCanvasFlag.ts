/**
 * Build-time switch of "the map as a canvas" in the trip editor (docs/design/MAP-CANVAS.md, roadmap ficha 10 step 4): day chips
 * over the map, "add here" by a long press, a right click or the context-menu key, search results and ideas drawn on the map.
 *
 * Opt-in: VITE_FEATURE_MAP_CANVAS=true|1|on|yes turns it on; unset or anything else means off, and then the editor's map is
 * the one it always was (nothing of the canvas chunk is fetched). Pure and dependency-free, like placeBankFlag.ts.
 */
export function isMapCanvasEnabled(
  flag: string | undefined = import.meta.env.VITE_FEATURE_MAP_CANVAS as string | undefined,
): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}
