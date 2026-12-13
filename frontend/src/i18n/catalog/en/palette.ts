import type { CatalogValue } from '../types';

/**
 * English, area `palette`: the command palette (modules/commandPalette, docs/design/ux-redesign-v4/V5-B-command-palette.md).
 * `palette.kw.*` are space-separated search aliases, never shown: they let "dashboard" find "Go to My trips".
 * Add a key here first, then its Spanish in `../es/palette.ts` (the compiler insists).
 */
export const en = {
  'palette.title': 'Command palette',
  'palette.label': 'Type a command or a name',
  'palette.placeholder': 'Type a command or a name',
  'palette.help': 'Up and Down choose a command, Enter runs it, Escape closes.',
  'palette.listLabel': 'Commands',
  'palette.count': { one: '{n} command available', other: '{n} commands available' },
  'palette.current': 'Current',
  'palette.cmd.trips': 'Go to My trips',
  'palette.kw.trips': 'dashboard home trips list',
  'palette.cmd.newTrip': 'New trip',
  'palette.kw.newTrip': 'create add plan start',
  'palette.cmd.profile': 'Profile and account',
  'palette.kw.profile': 'account settings profile me',
  'palette.cmd.theme': 'Theme: {name}',
  'palette.kw.themeLight': 'appearance light mode day',
  'palette.kw.themeDark': 'appearance dark mode night',
  'palette.kw.themeSystem': 'appearance automatic auto device os',
  'palette.cmd.language': 'Language: {name}',
  'palette.kw.language': 'idioma language english spanish espanol',
  'palette.cmd.overview': 'Trip overview',
  'palette.kw.overview': 'trip map all cities destinations',
  'palette.cmd.goTo': 'Go to {name}',
  'palette.kw.goTo': 'destination city stop jump',
  'palette.cmd.search': 'Search places and notes for "{q}"',
} as const satisfies Record<string, CatalogValue>;
