import type { CatalogValue } from '../types';

/**
 * English, area `mapcanvas`: the words of the map as a canvas in the trip editor (docs/design/MAP-CANVAS.md,
 * pages/trip-edit/ui/mapCanvas.ts), loaded with that lazy chunk when VITE_FEATURE_MAP_CANVAS is on. Keys are flat,
 * `mapcanvas.element`; `{name}` placeholders. Add a key here first, then its Spanish in `../es/mapcanvas.ts`.
 */
export const en = {
  'mapcanvas.days': 'Day shown on the map',
  'mapcanvas.allDays': 'All',
  'mapcanvas.sheetLooking': 'Point on the map',
  'mapcanvas.looking': 'Looking up the name of this place...',
  'mapcanvas.found': 'Name found: {name}.',
  'mapcanvas.noName': 'No name found here: it is added as "{name}" and you can rename it in the list.',
  'mapcanvas.addTo': 'Add to {day}',
  'mapcanvas.saveIdea': 'Save as idea',
  'mapcanvas.noDays': 'This city has no days yet: set its dates in City details to add places to a day.',
  'mapcanvas.idea': 'Idea: {name}',
  'mapcanvas.ideaNoDay': 'Idea without a day',
  'mapcanvas.result': 'Search result: {name}',
  'mapcanvas.help': 'To add a place from the map: press and hold a point (touch), right-click it, or press the context-menu key or Shift+F10 to add the centre of the map. The add box in the plan does the same without the map.',
} as const satisfies Record<string, CatalogValue>;
