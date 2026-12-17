import type { CatalogOf } from '../types';
import type { en } from '../en/dashboard';

/** Spanish (voseo), area `dashboard`. Typed against the English area: a missing key is a compile error. */
export const es: CatalogOf<typeof en> = {
  'dashboard.metaDescription': 'Mis viajes – Itinerario de viaje interactivo',
  'dashboard.greeting': 'Hola, {name}',
  'dashboard.newTrip': 'Nuevo viaje',
  'dashboard.signedOut.prompt': 'Iniciá sesión para ver y administrar tus viajes, o creá una cuenta para empezar a planificar.',
  'dashboard.signedOut.signUp': 'Crear cuenta',
  'dashboard.signedOut.signIn': 'Iniciar sesión',
  'dashboard.signedOut.recover': '¿No podés usar tu passkey? Recuperá tu cuenta',

  // "Happening now" / "Next trip" card
  'today.inProgress': 'En curso',
  'today.activeTitle': '{name} está en marcha',
  'today.currentlyIn': 'Ahora mismo estás en {city}',
  'today.tripInProgress': 'Viaje en curso',
  'today.open': 'Abrir itinerario',
  'today.upcoming': 'Próximo',
  'today.nextTrip': 'Próximo viaje: {name}',
  'today.departing': 'Salís en {countdown}, el {date}',
  'today.view': 'Ver itinerario',

  // Create-trip dialog
  'sharedWithMe.heading': 'Compartidos conmigo',
  'sharedWithMe.invitations': 'Invitaciones',
  'create.dates': 'Fechas (opcional)',
  'create.aiLink': 'Redactarlo con IA en su lugar (necesita tu propia clave de IA)',
  'create.title': 'Crear un viaje nuevo',
  'create.name': 'Nombre del viaje *',
  'create.namePlaceholder': 'p. ej., Verano en Portugal',
  'create.description': 'Descripción',
  'create.descriptionPlaceholder': 'Descripción opcional',
  'create.descriptionAdd': 'Agregar una descripción',
  'create.start': 'Fecha de inicio',
  'create.end': 'Fecha de fin',
  'create.submit': 'Crear viaje',
  'create.checkFields': 'Revisá el nombre y las fechas.',

  // Crear un viaje empezando por el destino (auditoría 2026-12-12 REF-03, pages/createTripDestination.ts; VITE_FEATURE_DEST_FIRST)
  'createDest.label': '¿A dónde vas?',
  'createDest.placeholder': 'Una ciudad o una región',
  'createDest.listLabel': 'Lugares encontrados',
  'createDest.searching': 'Buscando',
  'createDest.results': { one: 'Encontramos {n} lugar. Elegilo de la lista.', other: 'Encontramos {n} lugares. Elegí uno de la lista.' },
  'createDest.empty': 'No encontramos un lugar con ese nombre. Revisá cómo está escrito, o probá con la ciudad.',
  'createDest.searchFailed': 'La búsqueda de lugares no funciona en este momento. Apretá Enter para intentar de nuevo, o poné un nombre al viaje más abajo.',
  'createDest.keepTyping': 'Seguí escribiendo para ver lugares.',
  'createDest.pressEnter': 'Apretá Enter para buscar.',
  'createDest.chosen': 'Elegido: {place}',
  'createDest.required': 'Elegí a dónde vas, o escribí un nombre para el viaje.',
  'createDest.pickFromList': 'Elegí el lugar de la lista, así el viaje lo muestra en el mapa.',
  'createDest.name': 'Nombre del viaje',
  'createDest.autoName': '{city}, {month}',
  'createPopular.title': 'Populares en {city}',

  // Trip cards and list states
  'cards.public': 'Público',
  'cards.progress': 'Progreso de {name}',
  'cards.edit': 'Editar',
  'cards.editNamed': 'Editar {name}',
  'cards.loading': 'Cargando tus viajes',
  'cards.loaded': { one: '{n} viaje cargado', other: '{n} viajes cargados' },
  'cards.slow': 'Tus viajes siguen cargando. El servidor está tardando más de lo habitual. Podés esperar o volver a intentar.',
  'cards.empty.title': 'Planificá tu primer viaje',
  'cards.empty.body':
    'Todavía no tenés viajes guardados. Agregá las ciudades que vas a visitar y miralas en un mapa, día por día, igual que en la demo.',
  'cards.empty.demo': 'Ver la demo',
  'cards.noOwn': 'Todavía no tenés viajes propios. Acá se muestran los viajes y las invitaciones de otras personas.',
  'cards.error.title': 'No pudimos cargar tus viajes',
  'cards.error.safe': 'Tus viajes están a salvo.',
  'cards.conflict.title': 'Esta dirección ya tiene una cuenta',
  'cards.conflict.body':
    'Esta dirección de e-mail pertenece a una cuenta con otro inicio de sesión, así que tus viajes no se pueden mostrar acá. Volver a intentar no lo va a cambiar. Contactá a la persona que administra este sitio.',

  // Email-code dialog for devices without passkeys
  'otp.banner': 'Tu dispositivo no admite passkeys. Verificá tu correo para crear una contraseña.',
  'otp.sendCode': 'Enviar código',
  'otp.title': 'Verificá tu correo',
  'otp.description': 'Revisá tu correo: te enviamos un código de 6 dígitos.',
  'otp.label': 'Código de 6 dígitos',
  'otp.resend': 'Reenviar',
  'otp.resendIn': 'Reenviar ({s} s)',
  'otp.verify': 'Verificar',
  'otp.enterSix': 'Escribí un código de 6 dígitos',
  'otp.tooMany': 'Demasiados intentos. Pedí un código nuevo.',
  'otp.expired': 'El código venció. Pedí uno nuevo.',
  'otp.incorrect': 'Código incorrecto. Intentá de nuevo.',
  'otp.failed': 'No se pudo verificar. Intentá de nuevo.',
  'cards.more': 'Más',
  'cards.moreNamed': 'Más acciones para {name}',
};
