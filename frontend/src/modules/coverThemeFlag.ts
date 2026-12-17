/**
 * Build-time switch of the trip colour taken from its cover photo (docs/design/COVER-THEME.md; audit 2026-12-12, annex 03,
 * I-6). On, the dashboard card of a trip, the trip page header and the editor's top bar take their accent from the uploaded
 * cover, with the contrast computed in OKLCH; the app chrome and the sign-in pages never do.
 *
 * Opt-in: VITE_FEATURE_COVER_THEME=true|1|on|yes turns it on; unset or anything else means off, and then nothing is loaded
 * and no element is touched. Pure and dependency-free, like handoffFlag.ts.
 */

import type { CoverDeps, CoverSource } from '@/modules/tripCover';

export function isCoverThemeEnabled(
  flag: string | undefined = import.meta.env.VITE_FEATURE_COVER_THEME as string | undefined,
): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}

/**
 * Give `el` (a trip card, the trip header, the editor bar) the colours of the trip's cover. Off: returns at once and loads
 * nothing. On: the maths and its CSS are their own chunk, loaded the first time a trip with a photo is shown. Never throws.
 */
export function themeFromCover(
  el: HTMLElement | null | undefined,
  source: CoverSource,
  opts: { deps?: CoverDeps; flag?: string; load?: () => Promise<typeof import('@/modules/coverThemeApply')> } = {},
): void {
  if (!el || !isCoverThemeEnabled(opts.flag ?? (import.meta.env.VITE_FEATURE_COVER_THEME as string | undefined))) return;
  const load = opts.load ?? (() => import('@/modules/coverThemeApply'));
  void load()
    .then((m) => m.applyCoverTheme(el, source, opts.deps))
    .catch(() => { /* the default colours stay */ });
}
