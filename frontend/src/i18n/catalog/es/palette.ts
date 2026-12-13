import type { CatalogOf } from '../types';
import type { en } from '../en/palette';

/** Spanish (voseo), area `palette`. Typed against the English area: a missing key is a compile error. */
export const es: CatalogOf<typeof en> = {
  'palette.title': 'Paleta de comandos',
  'palette.label': 'Escribí un comando o un nombre',
  'palette.placeholder': 'Escribí un comando o un nombre',
  'palette.help': 'Arriba y Abajo eligen un comando, Enter lo ejecuta, Escape cierra.',
  'palette.listLabel': 'Comandos',
  'palette.count': { one: '{n} comando disponible', other: '{n} comandos disponibles' },
  'palette.current': 'Actual',
  'palette.cmd.trips': 'Ir a Mis viajes',
  'palette.kw.trips': 'panel inicio viajes lista dashboard',
  'palette.cmd.newTrip': 'Nuevo viaje',
  'palette.kw.newTrip': 'crear agregar planear empezar',
  'palette.cmd.profile': 'Perfil y cuenta',
  'palette.kw.profile': 'cuenta ajustes perfil yo',
  'palette.cmd.theme': 'Tema: {name}',
  'palette.kw.themeLight': 'apariencia modo claro dia',
  'palette.kw.themeDark': 'apariencia modo oscuro noche',
  'palette.kw.themeSystem': 'apariencia automatico auto dispositivo sistema',
  'palette.cmd.language': 'Idioma: {name}',
  'palette.kw.language': 'idioma language ingles espanol',
  'palette.cmd.overview': 'Resumen del viaje',
  'palette.kw.overview': 'viaje mapa todas ciudades destinos',
  'palette.cmd.goTo': 'Ir a {name}',
  'palette.kw.goTo': 'destino ciudad parada saltar',
  'palette.cmd.search': 'Buscar lugares y notas: "{q}"',
};
