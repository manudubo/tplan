/**
 * The palette's commands: navigation and light actions only, nothing that changes saved data (no delete, no sign out,
 * no save). Built from an `env` so a test can give it a fake page; `palette.ts` gives it the real one.
 */
import { t } from '@/i18n';
import type { Locale } from '@/i18n/locale';
import type { ThemePreference } from '@/modules/theme';
import type { PaletteCommand } from './rank';
import type { TripPaletteContext } from './launcher';

/** What the commands act on. Every effect goes through here. */
export interface PaletteEnv {
  /** Open another page of the app (a file name such as `dashboard.html`, relative to the current page). */
  goTo: (file: string) => void;
  /** Open the existing create-trip flow (the dashboard's form). */
  newTrip: () => void;
  themePreference: () => ThemePreference;
  setTheme: (pref: ThemePreference) => void;
  locale: () => Locale;
  /** False when the build has no Spanish: then there is nothing to switch to. */
  languagesAvailable: boolean;
  setLocale: (next: Locale) => void;
  /** The open trip's destinations, when the trip page has loaded them. */
  trip: () => TripPaletteContext | null;
  /** Hand a query to the global search (the top bar's field). */
  search: (query: string) => void;
}

const THEMES: ReadonlyArray<{
  pref: ThemePreference;
  name: 'theme.light' | 'theme.dark' | 'theme.system';
  aliases: 'palette.kw.themeLight' | 'palette.kw.themeDark' | 'palette.kw.themeSystem';
}> = [
  { pref: 'light', name: 'theme.light', aliases: 'palette.kw.themeLight' },
  { pref: 'dark', name: 'theme.dark', aliases: 'palette.kw.themeDark' },
  { pref: 'system', name: 'theme.system', aliases: 'palette.kw.themeSystem' },
];

/** Each language in its own words, never translated (the same list as the footer selector). */
const LANGUAGES: ReadonlyArray<{ code: Locale; name: string }> = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
];

export function buildCommands(env: PaletteEnv): PaletteCommand[] {
  const out: PaletteCommand[] = [
    { id: 'trips', label: t('palette.cmd.trips'), keywords: t('palette.kw.trips'), run: () => env.goTo('dashboard.html') },
    { id: 'new-trip', label: t('palette.cmd.newTrip'), keywords: t('palette.kw.newTrip'), run: () => env.newTrip() },
    { id: 'profile', label: t('palette.cmd.profile'), keywords: t('palette.kw.profile'), run: () => env.goTo('profile.html') },
  ];

  // The open trip, only when its data is already in the page: the overview, then each stop in visiting order.
  const trip = env.trip();
  if (trip && trip.targets.length > 0) {
    for (const target of trip.targets) {
      out.push(
        target.index === null
          ? { id: 'trip-overview', label: t('palette.cmd.overview'), keywords: t('palette.kw.overview'), run: () => trip.go(null) }
          : {
              id: `trip-stop-${target.index}`,
              label: t('palette.cmd.goTo', { name: target.label }),
              keywords: t('palette.kw.goTo'),
              run: () => trip.go(target.index),
            },
      );
    }
  }

  const current = env.themePreference();
  for (const theme of THEMES) {
    out.push({
      id: `theme-${theme.pref}`,
      label: t('palette.cmd.theme', { name: t(theme.name) }),
      keywords: t(theme.aliases),
      ...(current === theme.pref ? { hint: t('palette.current') } : {}),
      run: () => env.setTheme(theme.pref),
    });
  }

  if (env.languagesAvailable) {
    const now = env.locale();
    for (const lang of LANGUAGES) {
      out.push({
        id: `language-${lang.code}`,
        label: t('palette.cmd.language', { name: lang.name }),
        keywords: t('palette.kw.language'),
        ...(now === lang.code ? { hint: t('palette.current') } : {}),
        run: () => env.setLocale(lang.code),
      });
    }
  }
  return out;
}

/** What the list holds for a query: the matching commands, or, when none matches, the one that searches the query. */
export function searchFallback(query: string, env: Pick<PaletteEnv, 'search'>): PaletteCommand {
  const q = query.trim();
  return { id: 'search', label: t('palette.cmd.search', { q }), run: () => env.search(q) };
}
