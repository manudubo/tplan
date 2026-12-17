import type { CatalogOf } from '../types';
import type { en } from '../en/profile';

/** Spanish (voseo), area `profile`. Typed against the English area: a missing key is a compile error. */
export const es: CatalogOf<typeof en> = {
  // Shared again
  'common.delete': 'Eliminar',
  'common.deleting': 'Eliminando…',

  // Profile page
  'profile.title': 'Mi perfil',
  'profile.metaDescription': 'Mi perfil – Planificador de viajes',
  'profile.info.title': 'Información de la cuenta',
  'profile.info.name': 'Nombre',
  'profile.info.email': 'Correo electrónico',
  'profile.info.username': 'Nombre de usuario',
  'profile.info.password': 'Contraseña',
  'profile.info.changePassword': 'Cambiar contraseña',
  'profile.passkeys.title': 'Passkeys',
  'profile.passkeys.note': 'Las passkeys te permiten iniciar sesión sin contraseña con tu huella, Face ID o una llave de seguridad.',
  'profile.passkeys.loading': 'Cargando passkeys…',
  'profile.passkeys.add': 'Agregar passkey',
  'profile.passkeys.empty': 'Todavía no tenés ninguna passkey registrada.',
  'profile.passkeys.default': 'Passkey',
  'profile.passkeys.numbered': 'Passkey {n}',
  'profile.passkeys.registered': 'Registrada: {date}',
  'profile.passkeys.loadError': 'No se pudo cargar la lista de passkeys.',
  'profile.passkeys.registerError': 'No se pudo iniciar el registro de la passkey.',
  'profile.passkeys.deleteTitle': '¿Eliminar la passkey?',
  'profile.passkeys.deleteNote': 'Esta acción no se puede deshacer.',
  'profile.passkeys.registerFirst': 'Primero registrá otra passkey',
  'profile.passkeys.last': 'Tenés que registrar otra passkey en otro dispositivo antes de eliminar esta.',
  'profile.passkeys.gone': 'Esa passkey ya se había eliminado. Se actualizó la lista.',
  'profile.passkeys.busy': 'Hay otro cambio en tus passkeys en curso. Intentá de nuevo en un momento.',
  'profile.passkeys.deleteFailed': 'No pudimos eliminar la passkey en este momento, así que no se cambió nada. Intentá de nuevo en un momento.',
  'profile.passkeys.notFresh': 'No se completó el inicio de sesión, así que no se eliminó la passkey. Elegí Eliminar para intentarlo de nuevo.',
  'profile.passkeys.deleted': 'Passkey eliminada.',
  'profile.passkeys.confirming': 'Confirmá que sos vos…',
  'profile.data.title': 'Tus datos',
  'profile.data.export': 'Descargar mis datos',
  'profile.data.exportNote': 'Tu perfil y todos tus viajes en un solo archivo JSON. Las passkeys y las contraseñas no se pueden exportar.',
  'profile.data.delete': 'Eliminar mi cuenta',
  'profile.data.deleteNote':
    'Borra tus viajes y tu acceso de inmediato. Primero te vamos a pedir que vuelvas a iniciar sesión. Las copias de seguridad conservan una copia hasta 14 días.',
  'profile.data.deleteButton': 'Eliminar mi cuenta…',
  'profile.data.notFresh':
    'No se completó el inicio de sesión, así que tu cuenta no se eliminó. Elegí «Eliminar mi cuenta» para intentarlo de nuevo.',
  'profile.language.title': 'Idioma',
  'profile.language.note': 'Elegí el idioma de la app. La página se recarga para aplicarlo.',
  'profile.appearance.title': 'Apariencia',
  'profile.appearance.note': 'Elegí claro, oscuro o el de tu dispositivo. Se aplica al instante.',
  'profile.session.signOutNote': 'Cierra tu sesión en este dispositivo.',

  // Delete-account dialogs
  'accountDelete.intro.title': '¿Eliminar tu cuenta?',
  'accountDelete.intro.lead': 'Esto borra tu cuenta de inmediato. No se puede deshacer.',
  'accountDelete.intro.erasedTitle': 'Se borra ahora',
  'accountDelete.intro.erased.trips': 'Tus viajes, destinos, días y lugares',
  'accountDelete.intro.erased.links': 'Los enlaces de los viajes compartidos',
  'accountDelete.intro.erased.signIn': 'Tu acceso (contraseña y passkeys)',
  'accountDelete.intro.staysTitle': 'Lo que queda por un tiempo',
  'accountDelete.intro.stays.backups':
    'Las copias de seguridad cifradas hechas antes de hoy conservan una copia hasta 14 días y no se leen con ningún fin; si se restaura una, tu eliminación se vuelve a aplicar.',
  'accountDelete.intro.stays.logs': 'Los registros del servidor no guardan ninguna dirección de correo y se renuevan solos.',
  'accountDelete.intro.stays.mail': 'Los correos ya enviados quedan en el proveedor de correo.',
  'accountDelete.intro.next':
    'Descargá tus datos antes si querés conservarlos. Después te vamos a pedir que vuelvas a iniciar sesión y que escribas tu dirección de correo.',
  'accountDelete.intro.export': 'Descargar mis datos (JSON)',
  'accountDelete.intro.continue': 'Continuar y volver a iniciar sesión',
  'accountDelete.signInFailed': 'No se pudo abrir el inicio de sesión. No se eliminó nada. Intentá de nuevo.',
  'accountDelete.confirm.title': 'Confirmá: eliminar tu cuenta para siempre',
  'accountDelete.confirm.bodyEmail':
    'Para confirmar, escribí tu dirección de correo abajo. Tu cuenta y todo lo que tiene se va a borrar ahora mismo.',
  'accountDelete.confirm.bodyWord':
    'Para confirmar, escribí la palabra de abajo. Tu cuenta y todo lo que tiene se va a borrar ahora mismo.',
  'accountDelete.confirm.labelWord': 'Escribí {wanted}',
  'accountDelete.confirm.labelEmail': 'Tu dirección de correo',
  'accountDelete.confirm.hint': 'Se espera: {wanted}',
  'accountDelete.confirm.submit': 'Eliminar mi cuenta definitivamente',
  'accountDelete.confirm.signInAgain': 'Volver a iniciar sesión',
  'accountDelete.failure.reauth': 'Tu inicio de sesión es demasiado viejo para eliminar una cuenta. No se eliminó nada. Volvé a iniciar sesión para continuar.',
  'accountDelete.failure.stepup': 'Para eliminar una cuenta tenés que iniciar sesión con tu passkey. No se eliminó nada. Volvé a iniciar sesión con tu passkey para continuar.',
  'accountDelete.failure.mismatch': 'Esa no es la dirección de esta cuenta. No se eliminó nada.',
  'accountDelete.failure.rate': 'Demasiados intentos. No se eliminó nada. Esperá una hora y probá de nuevo.',
  'accountDelete.failure.unavailable':
    'Eliminar cuentas no está disponible ahora. No se eliminó nada. Probá más tarde, o consultá a quien administra este sitio.',
  'accountDelete.failure.inProgress':
    'Ya hay una eliminación de esta cuenta en curso. La cuenta ya no se puede usar y se va a terminar de eliminar sola.',
  'accountDelete.failure.session': 'Tu sesión terminó. Volvé a iniciar sesión y probá de nuevo. No se eliminó nada.',
  'accountDelete.failure.network': 'No se pudo conectar con el servidor. No se eliminó nada. Revisá tu conexión e intentá de nuevo.',
  'accountDelete.failure.other':
    'Algo salió mal. No pudimos saber si la cuenta se eliminó. Recargá la página: si todavía ves tus viajes, no se eliminó nada y podés intentarlo de nuevo.',
  'accountDelete.export.ok': 'Tus datos se descargaron como un archivo JSON.',
  'accountDelete.export.rate': 'Demasiadas exportaciones por ahora. Esperá un rato y probá de nuevo.',
  'accountDelete.export.large': 'Tus datos son demasiado grandes para exportarlos en un solo archivo. Consultá a quien administra este sitio.',
  'accountDelete.export.failed': 'No pudimos exportar tus datos. Probá de nuevo en un momento.',
  'profile.passkeys.stepUp': 'Para eliminar una passkey tenés que iniciar sesión con una de tus passkeys. No se eliminó la passkey. Elegí Eliminar para intentarlo de nuevo.',
};
