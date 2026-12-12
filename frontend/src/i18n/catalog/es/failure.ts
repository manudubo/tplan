import type { CatalogOf } from '../types';
import type { en } from '../en/failure';

/** Spanish (voseo), area `failure`. Typed against the English area: a missing key is a compile error. */
export const es: CatalogOf<typeof en> = {
  'failure.network': 'No pudimos conectar con el servidor. Revisá tu conexión y probá de nuevo.',
  'failure.server': 'El servidor tuvo un problema. Probá de nuevo en un momento.',
  'failure.upstream': 'El servicio externo que consultamos para esto no responde ahora. Todo lo demás funciona. Probá de nuevo en un momento.',
  'failure.rate': {
    one: 'Demasiadas solicitudes. Esperá {n} segundo y probá de nuevo.',
    other: 'Demasiadas solicitudes. Esperá {n} segundos y probá de nuevo.',
  },
  'failure.rateUntil': {
    one: 'Demasiadas solicitudes. Podés probar de nuevo en {n} minuto ({time}).',
    other: 'Demasiadas solicitudes. Podés probar de nuevo en {n} minutos ({time}).',
  },
  'failure.rateNoWait': 'Demasiadas solicitudes. Esperá un momento y probá de nuevo.',
  'failure.session': 'Tu sesión terminó. Iniciá sesión para continuar.',
  'failure.retryIn': 'Reintentar en {n} s',
  'failure.retryInMin': 'Reintentar en {n} min',
  'failure.kept': 'Lo que escribiste se conserva.',
};
