import type { CatalogOf } from '../types';
import type { en } from '../en/mapText';

/** Spanish (voseo), area `map`. Typed against the English area: a missing key is a compile error. */
export const es: CatalogOf<typeof en> = {
  // Countdown, countries
  'countdown.hours': { one: '{n} hora', other: '{n} horas' },
  'countdown.minutes': { one: '{n} minuto', other: '{n} minutos' },
  'countdown.spoken': '{days}, {hours} y {minutes} para el viaje',

  // Map and weather helpers
  'map.imageryFailed': 'No se pudieron cargar las imágenes del mapa. Los marcadores y los enlaces siguen funcionando.',
  // Tile credit around the OpenStreetMap link (modules/baseMap.ts tileAttribution); {osm} is the link.
  'map.osmCredit': 'colaboradores de {osm}',
  'map.viewItinerary': 'Ver itinerario',
  'map.markerLabel': '{number}. {label} – ver detalles',
  'map.markerLabelDates': '{number}. {label}, {dates} – ver detalles',
  'map.overviewLoaded': 'Mapa general cargado con {n} ciudades',
  'map.loadFailed': 'No se pudo cargar el mapa. Revisá tu conexión e intentá de nuevo.',
  'map.loadFailedAgain': 'El mapa sigue sin cargar. Recargá la página para pedirlo de nuevo.',
  'map.reload': 'Recargar la página',
  'map.loading': 'Cargando…',
  'map.focusOpened': '{name}, {day}. Abierto en el mapa.',
  'map.focusNoLocation': '{name}, {day}. Este lugar no tiene ubicación en el mapa.',
  'map.gesture.wheel': 'Usá Ctrl + desplazamiento para hacer zoom en el mapa',
  'map.gesture.wheelMac': 'Usá Cmd + desplazamiento para hacer zoom en el mapa',
  'map.gesture.touch': 'Usá dos dedos para mover el mapa',
  'map.zoomIn': 'Acercar',
  'map.zoomOut': 'Alejar',
  'map.showingOne': 'Mostrando {day}',
  'map.dayLabel': '{label}',
  'map.help': 'Los marcadores numerados corresponden a las actividades de la lista debajo del mapa. Usá los botones de zoom o la lista para moverte.',
  'map.expand': 'Expandir mapa',
  'map.collapse': 'Cerrar mapa',
  'map.allDays': 'Todos los días',
  'map.action.map': 'Mapa',
  'map.action.directions': 'Cómo llegar',
  'map.action.mapFor': 'Mapa – {name}',
  'map.action.directionsFor': 'Cómo llegar – {name}',
  'map.noLocation': 'Sin ubicación',
  'map.areaOnly': 'Solo la zona',
  'landing.overview.return': '(regreso)',
  'weather.condition.0': 'Despejado',
  'weather.condition.1': 'Mayormente despejado',
  'weather.condition.2': 'Parcialmente nublado',
  'weather.condition.3': 'Nublado',
  'weather.condition.45': 'Niebla',
  'weather.condition.51': 'Llovizna',
  'weather.condition.61': 'Lluvia',
  'weather.condition.71': 'Nieve',
  'weather.condition.95': 'Tormenta',
  'weather.condition.other': 'Variable',
};
