import type { CatalogValue } from '../types';

/**
 * English, area `map`: Maps, weather conditions and the countdown, shared by the demo pages, the trip page and the editor.
 * Keys are flat, `area.element.detail`; `{name}` placeholders, plural messages `{ one, other }`.
 * Add a key here first, then its Spanish in `../es/map.ts` (the compiler insists).
 */
export const en = {
  // Countdown (modules/countdown.ts), countries (modules/countries.ts)
  'countdown.hours': { one: '{n} hour', other: '{n} hours' },
  'countdown.minutes': { one: '{n} minute', other: '{n} minutes' },
  'countdown.spoken': '{days}, {hours} and {minutes} until the trip',

  // Map and weather helpers shared with the demo pages
  'map.imageryFailed': 'Map imagery could not load. Markers and links still work.',
  // Tile credit around the OpenStreetMap link (modules/baseMap.ts tileAttribution); {osm} is the link.
  'map.osmCredit': '{osm} contributors',
  'map.viewItinerary': 'View itinerary',
  'map.markerLabel': '{number}. {label} – show details',
  'map.markerLabelDates': '{number}. {label}, {dates} – show details',
  'map.overviewLoaded': 'Overview map loaded with {n} cities',
  'map.loadFailed': 'The map could not be loaded. Check your connection and try again.',
  'map.loadFailedAgain': 'The map still could not be loaded. Reload the page to fetch it again.',
  'map.reload': 'Reload page',
  'map.loading': 'Loading…',
  'map.focusOpened': '{name}, {day}. Opened on the map.',
  'map.focusNoLocation': '{name}, {day}. This place has no location on the map.',
  'map.gesture.wheel': 'Use Ctrl + scroll to zoom the map',
  'map.gesture.wheelMac': 'Use Cmd + scroll to zoom the map',
  'map.gesture.touch': 'Use two fingers to move the map',
  'map.zoomIn': 'Zoom in',
  'map.zoomOut': 'Zoom out',
  'map.showingOne': 'Showing {day}',
  'map.dayLabel': '{label}',
  'map.help': 'Numbered markers match the activities listed below the map. Use the zoom buttons or the list to move around.',
  'map.expand': 'Expand map',
  'map.collapse': 'Close map',
  'map.allDays': 'All days',
  'map.action.map': 'Map',
  'map.action.directions': 'Directions',
  'map.action.mapFor': 'Map – {name}',
  'map.action.directionsFor': 'Directions – {name}',
  'map.noLocation': 'No location',
  'map.areaOnly': 'Area only',
  'landing.overview.return': '(return)',
  'weather.condition.0': 'Clear',
  'weather.condition.1': 'Mostly clear',
  'weather.condition.2': 'Partly cloudy',
  'weather.condition.3': 'Cloudy',
  'weather.condition.45': 'Fog',
  'weather.condition.51': 'Drizzle',
  'weather.condition.61': 'Rain',
  'weather.condition.71': 'Snow',
  'weather.condition.95': 'Thunderstorm',
  'weather.condition.other': 'Variable',
} as const satisfies Record<string, CatalogValue>;
