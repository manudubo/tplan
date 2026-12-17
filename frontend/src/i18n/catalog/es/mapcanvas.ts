import type { CatalogOf } from '../types';
import type { en } from '../en/mapcanvas';

/** Spanish (voseo), area `mapcanvas`. Typed against the English area: a missing key is a compile error. */
export const es: CatalogOf<typeof en> = {
  'mapcanvas.days': 'Día que muestra el mapa',
  'mapcanvas.allDays': 'Todos',
  'mapcanvas.sheetLooking': 'Punto del mapa',
  'mapcanvas.looking': 'Buscando el nombre de este lugar...',
  'mapcanvas.found': 'Nombre encontrado: {name}.',
  'mapcanvas.noName': 'No encontramos un nombre acá: se agrega como "{name}" y lo podés cambiar en la lista.',
  'mapcanvas.addTo': 'Agregar a {day}',
  'mapcanvas.saveIdea': 'Guardar como idea',
  'mapcanvas.noDays': 'Esta ciudad todavía no tiene días: poné sus fechas en Datos de la ciudad para agregar lugares a un día.',
  'mapcanvas.idea': 'Idea: {name}',
  'mapcanvas.ideaNoDay': 'Idea sin día',
  'mapcanvas.result': 'Resultado de la búsqueda: {name}',
  'mapcanvas.help': 'Para agregar un lugar desde el mapa: mantené apretado un punto (táctil), hacé clic derecho, o apretá la tecla de menú contextual o Mayús+F10 para agregar el centro del mapa. El buscador del plan hace lo mismo sin el mapa.',
};
