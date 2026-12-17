/**
 * Strings for the shared auth UI (sign-in status, sign-up, email verification, passkey
 * onboarding, account recovery), in the two languages the
 * app's audience uses (English UI, Spanish-speaking travellers). The language is the
 * app's (src/i18n/locale.ts); the rendered block carries its own `lang` so screen readers switch voice.
 */

import { locale as appLocale } from '@/i18n/locale';

const MESSAGES = {
  en: {
    unavailableTitle: "Can't reach the sign-in service",
    offlineTitle: "You're offline",
    unavailableBody:
      "This page needs you to be signed in, and the sign-in service isn't responding right now. Check your connection and try again.",
    offlineBody: "You appear to be offline. We'll try again automatically when you're back online.",
    // Shown under the body when the request looks blocked or unreachable (not when offline):
    // Chrome asks permission before a public page may reach an address on the user's own
    // network (Local Network Access), which includes a VPN/tailnet address.
    unavailableLocalNetwork:
      'If your browser asked to access devices on your local network, choose Allow: it is how this browser reaches the sign-in service from here.',
    // Session ended mid-use (refresh failed, signed out in another tab)
    sessionEnded: 'Your session ended. Sign in to continue.',
    // A 401 while the sign-in service did not answer: the session is not known to be over (no connection is not a dead session)
    sessionDoubt: "We can't confirm your session: the sign-in service didn't answer. Check your connection, we'll keep trying.",
    stillUnavailable: 'Still no response from the sign-in service.',
    retry: 'Retry',
    retrying: 'Retrying…',
    home: 'Back to home',
    checking: 'Checking sign-in…',
    notice: "Can't reach the sign-in service right now. You can keep browsing the demo.",
    dismiss: 'Dismiss',
    // Sign-up return notices (src/auth/registration.ts)
    signupIncomplete:
      "Sign-up wasn't completed. If the sign-up page showed an error, new accounts may be closed right now. Try again later, or sign in if you already have an account.",
    signupCancelled: 'Sign-up was cancelled. You can try again whenever you like.',
    signupUnavailable: "Sign-up isn't available right now. Please try again later.",
    // Email verification at sign-up (src/auth/verifyEmail.ts)
    verifyTitle: 'Verify your email',
    verifyBody: 'We sent a 6-digit code to {email}. Enter it below to finish creating your account.',
    verifyBodyNoEmail: 'We sent a 6-digit code to your email address. Enter it below to finish creating your account.',
    codeLegend: 'Verification code',
    codeDigit: 'Digit {n} of 6',
    verifySubmit: 'Verify',
    verifying: 'Verifying…',
    resendCode: 'Resend code',
    resendIn: 'Resend code in {s}s',
    codeSent: 'We sent you a new code.',
    codeWrong: "That code isn't right. Check it and try again.",
    codeWrongAttempts: "That code isn't right. Attempts left: {n}.",
    codeExpired: 'That code has expired. Request a new one.',
    codeLocked: 'Too many attempts. Request a new code.',
    rateLimited: 'Too many requests. Try again in {s}s.',
    networkError: "Couldn't reach the server. Check your connection and try again.",
    genericError: 'Something went wrong. Please try again.',
    codeIncomplete: 'Enter all 6 digits of the code.',
    spamHint: "Didn't get it? Check your spam folder, or resend the code.",
    otherAccount: 'Use a different account',
    verified: 'Email verified. Welcome aboard!',
    // New-user passkey onboarding (src/modules/passkeyCampaign.ts)
    onboardTitle: 'Sign in faster with a passkey',
    onboardBody:
      "A passkey lets you sign in with your fingerprint, face or screen lock, so there's no password to remember or leak.",
    onboardCreate: 'Create a passkey',
    onboardLater: 'Not now',
    onboardNever: "Don't ask again",
    onboardPwTitle: 'Set a password as a backup',
    onboardPwBody:
      "This device can't create a passkey, so a password is how you'll sign in here next time. Set one now, it takes a moment.",
    onboardPwAction: 'Set a password',
    onboardStartFailed: "Couldn't open passkey setup. Please try again.",
    passkeyNotCreated: 'No passkey was created. You can add one anytime from your profile.',
    passkeyCreated: 'Passkey created. Use it next time you sign in.',
    // Account recovery (recover.html, src/pages/recover.ts)
    recoverTitle: 'Recover your access',
    recoverIntro: 'If you did not finish signing up or cannot sign in, get a code by email and set a password.',
    emailLabel: 'Email address',
    sendCode: 'Send code',
    sending: 'Sending…',
    sendCodeIn: 'Send code in {s}s',
    retryIn: 'Try again in {s}s',
    recoverSent:
      'If an account exists for {email}, we sent a 6-digit code to it. Enter it below with your new password.',
    differentEmail: 'Use a different email',
    newPassword: 'New password',
    confirmPassword: 'Confirm new password',
    showPassword: 'Show password',
    hidePassword: 'Hide password',
    rulesHeading: 'Password requirements',
    ruleLength: 'At least 12 characters',
    ruleCharacters: 'Not only spaces or invisible characters',
    ruleNotEmail: 'Not your email address, nor part of it',
    ruleMatch: 'Both passwords match',
    ruleMet: 'met',
    ruleUnmet: 'not met',
    setPassword: 'Set new password',
    saving: 'Saving…',
    recoverDoneTitle: 'Your password is set',
    recoverDoneBody: 'You can now sign in with your email address and your new password.',
    recoverPasskeyTitle: 'Check your email',
    recoverPasskeyBody:
      'Your account signs in with passkeys, not a password, so the password you typed was not saved. We sent you an email with a link to register a new passkey. The link works for 15 minutes.',
    signIn: 'Sign in',
    signInLoadFailed: 'Could not open the sign-in page. Check your connection and try again.',
    invalidEmail: 'Enter a valid email address.',
    passwordUnmet: "Your password doesn't meet the requirements yet.",
    recoverCodeInvalid: "That code isn't valid or has expired. Check it, or request a new one.",
    passwordRejected: "That password can't be used. Choose a different one.",
    // Password backup campaign (profile.html)
    pwBackupTitle: 'Add a password as a backup',
    pwBackupBody: 'If you ever sign in on a device without passkey support, a password still lets you in.',
    pwBackupAction: 'Add a password',
    pwBackupLater: 'Not now',
    pwBackupStartFailed: "Couldn't open password setup. Please try again.",
    // Signed-in password change (src/modules/passwordChangeDialog.ts)
    codeComplete: 'Code complete',
    pwChangeTitle: 'Change password',
    pwSetTitle: 'Set a password',
    pwChangeSent: 'We sent a 6-digit code to {email}. Enter it below with your new password.',
    pwChangeSentNoEmail: 'We sent a 6-digit code to your email address. Enter it below with your new password.',
    pwChangeSending: 'Sending a code to your email…',
    pwChangePending: 'A code was already sent to {email}. Check your inbox and spam folder.',
    pwChangeCodeLabel: '6-digit code',
    pwChangeSubmit: 'Change password',
    pwChangeCancel: 'Cancel',
    pwChangeDone: 'Password changed.',
    pwChangeSendFailed: "We couldn't send the code. Try again in a moment.",
    pwChangeUnavailable: "Changing the password isn't available right now. Please try again later.",
    pwChangeAccount: "Your account can't change its password here. Contact support.",
    pwChangeNotVerified: 'Verify your email address before changing your password.',
  },
  es: {
    unavailableTitle: 'No se puede conectar con el servicio de inicio de sesión',
    offlineTitle: 'Estás sin conexión',
    unavailableBody:
      'Esta página requiere iniciar sesión y el servicio de inicio de sesión no responde en este momento. Revisá tu conexión e intentá de nuevo.',
    offlineBody: 'Parece que no tenés conexión. Volveremos a intentarlo automáticamente cuando vuelvas a estar en línea.',
    unavailableLocalNetwork:
      'Si tu navegador te pidió acceder a dispositivos de tu red local, elegí Permitir: es la forma en que este navegador llega al servicio de inicio de sesión desde aquí.',
    sessionEnded: 'Tu sesión terminó. Iniciá sesión para continuar.',
    sessionDoubt: 'No pudimos confirmar tu sesión: el servicio de acceso no respondió. Revisá tu conexión, seguimos intentando.',
    stillUnavailable: 'El servicio de inicio de sesión sigue sin responder.',
    retry: 'Reintentar',
    retrying: 'Reintentando…',
    home: 'Volver al inicio',
    checking: 'Comprobando la sesión…',
    notice: 'No se puede conectar con el servicio de inicio de sesión. Podés seguir viendo la demo.',
    dismiss: 'Cerrar',
    signupIncomplete:
      'El registro no se completó. Si la página de registro mostró un error, puede que no se estén aceptando cuentas nuevas ahora. Intentalo más tarde, o iniciá sesión si ya tenés una cuenta.',
    signupCancelled: 'Se interrumpió el registro. Podés intentarlo de nuevo cuando quieras.',
    signupUnavailable: 'El registro no está disponible en este momento. Intentalo más tarde.',
    verifyTitle: 'Verificá tu correo',
    verifyBody: 'Enviamos un código de 6 dígitos a {email}. Escribilo abajo para terminar de crear tu cuenta.',
    verifyBodyNoEmail: 'Enviamos un código de 6 dígitos a tu correo. Escribilo abajo para terminar de crear tu cuenta.',
    codeLegend: 'Código de verificación',
    codeDigit: 'Dígito {n} de 6',
    verifySubmit: 'Verificar',
    verifying: 'Verificando…',
    resendCode: 'Reenviar código',
    resendIn: 'Reenviar código en {s} s',
    codeSent: 'Te enviamos un código nuevo.',
    codeWrong: 'Ese código no es correcto. Revisalo e intentá de nuevo.',
    codeWrongAttempts: 'Ese código no es correcto. Intentos restantes: {n}.',
    codeExpired: 'Ese código venció. Pedí uno nuevo.',
    codeLocked: 'Demasiados intentos. Pedí un código nuevo.',
    rateLimited: 'Demasiadas solicitudes. Intentá de nuevo en {s} s.',
    networkError: 'No se pudo conectar con el servidor. Revisá tu conexión e intentá de nuevo.',
    genericError: 'Algo salió mal. Intentá de nuevo.',
    codeIncomplete: 'Escribí los 6 dígitos del código.',
    spamHint: '¿No te llegó? Revisá la carpeta de spam o reenviá el código.',
    otherAccount: 'Usar otra cuenta',
    verified: 'Correo verificado. ¡Bienvenido!',
    onboardTitle: 'Iniciá sesión más rápido con una passkey',
    onboardBody:
      'Una passkey te permite iniciar sesión con tu huella, tu rostro o el bloqueo de pantalla, sin contraseñas que recordar ni filtrar.',
    onboardCreate: 'Crear una passkey',
    onboardLater: 'Ahora no',
    onboardNever: 'No volver a preguntar',
    onboardPwTitle: 'Creá una contraseña de respaldo',
    onboardPwBody:
      'Este dispositivo no puede crear una passkey, así que una contraseña es la forma de entrar aquí la próxima vez. Creala ahora, solo toma un momento.',
    onboardPwAction: 'Crear una contraseña',
    onboardStartFailed: 'No se pudo abrir la configuración de la passkey. Intentá de nuevo.',
    passkeyNotCreated: 'No se creó ninguna passkey. Podés crear una cuando quieras desde tu perfil.',
    passkeyCreated: 'Passkey creada. Usala la próxima vez que inicies sesión.',
    recoverTitle: 'Recuperá el acceso',
    recoverIntro: 'Si no terminaste el registro o no podés ingresar, recibí un código por correo y creá una contraseña.',
    emailLabel: 'Correo electrónico',
    sendCode: 'Enviar código',
    sending: 'Enviando…',
    sendCodeIn: 'Enviar código en {s} s',
    retryIn: 'Intentá de nuevo en {s} s',
    recoverSent:
      'Si existe una cuenta para {email}, le enviamos un código de 6 dígitos. Escribilo abajo junto con tu nueva contraseña.',
    differentEmail: 'Usar otro correo',
    newPassword: 'Nueva contraseña',
    confirmPassword: 'Confirmá la nueva contraseña',
    showPassword: 'Mostrar contraseña',
    hidePassword: 'Ocultar contraseña',
    rulesHeading: 'Requisitos de la contraseña',
    ruleLength: 'Al menos 12 caracteres',
    ruleCharacters: 'No solo espacios ni caracteres invisibles',
    ruleNotEmail: 'Distinta de tu correo y sin contenerlo',
    ruleMatch: 'Las dos contraseñas coinciden',
    ruleMet: 'cumplido',
    ruleUnmet: 'pendiente',
    setPassword: 'Establecer contraseña',
    saving: 'Guardando…',
    recoverDoneTitle: 'Tu contraseña está lista',
    recoverDoneBody: 'Ya podés iniciar sesión con tu correo y tu nueva contraseña.',
    recoverPasskeyTitle: 'Revisá tu correo',
    recoverPasskeyBody:
      'Tu cuenta entra con passkeys, no con contraseña, así que no guardamos la que escribiste. Te mandamos un correo con un enlace para registrar una passkey nueva. El enlace sirve durante 15 minutos.',
    signIn: 'Iniciar sesión',
    signInLoadFailed: 'No pudimos abrir el inicio de sesión. Revisá la conexión y probá de nuevo.',
    invalidEmail: 'Escribí un correo válido.',
    passwordUnmet: 'Tu contraseña todavía no cumple los requisitos.',
    recoverCodeInvalid: 'Ese código no es válido o venció. Revisalo o pedí uno nuevo.',
    passwordRejected: 'Esa contraseña no se puede usar. Elegí otra.',
    pwBackupTitle: 'Creá una contraseña de respaldo',
    pwBackupBody: 'Si alguna vez inicias sesión en un dispositivo sin passkeys, una contraseña te permitirá entrar.',
    pwBackupAction: 'Crear una contraseña',
    pwBackupLater: 'Ahora no',
    pwBackupStartFailed: 'No se pudo abrir la configuración de la contraseña. Intentá de nuevo.',
    codeComplete: 'Código completo',
    pwChangeTitle: 'Cambiar contraseña',
    pwSetTitle: 'Crear una contraseña',
    pwChangeSent: 'Enviamos un código de 6 dígitos a {email}. Escribilo abajo junto con tu nueva contraseña.',
    pwChangeSentNoEmail: 'Enviamos un código de 6 dígitos a tu correo. Escribilo abajo junto con tu nueva contraseña.',
    pwChangeSending: 'Enviando un código a tu correo…',
    pwChangePending: 'Ya enviamos un código a {email}. Revisá tu bandeja de entrada y el spam.',
    pwChangeCodeLabel: 'Código de 6 dígitos',
    pwChangeSubmit: 'Cambiar contraseña',
    pwChangeCancel: 'Volver',
    pwChangeDone: 'Contraseña cambiada.',
    pwChangeSendFailed: 'No pudimos enviar el código. Intentá de nuevo en un momento.',
    pwChangeUnavailable: 'Cambiar la contraseña no está disponible ahora. Intentalo más tarde.',
    pwChangeAccount: 'Tu cuenta no puede cambiar su contraseña aquí. Contactá a soporte.',
    pwChangeNotVerified: 'Verificá tu correo antes de cambiar la contraseña.',
  },
} as const;

export type AuthLocale = keyof typeof MESSAGES;
export type AuthMessageKey = keyof (typeof MESSAGES)['en'];

export const AUTH_LOCALES = Object.keys(MESSAGES) as AuthLocale[];

/** Test-only: the raw table (tests/auth-messages.test.ts checks key parity). */
export const __MESSAGES_FOR_TESTS = MESSAGES;

/**
 * The app's language (saved choice, then the account's `locale` claim, then the browser, else English; see
 * src/i18n/locale.ts). Pass `languages` to apply only the browser rule to that list.
 */
export function authLocale(languages?: readonly string[]): AuthLocale {
  if (!languages) return appLocale();
  for (const tag of languages) {
    const base = tag.toLowerCase().split('-')[0] as AuthLocale;
    if (base in MESSAGES) return base;
  }
  return 'en';
}

export function authText(key: AuthMessageKey, locale: AuthLocale = authLocale()): string {
  return MESSAGES[locale][key];
}

/** authText with `{name}` placeholders filled in. */
export function authFormat(
  key: AuthMessageKey,
  vars: Record<string, string | number>,
  locale: AuthLocale = authLocale(),
): string {
  return authText(key, locale).replace(/\{(\w+)\}/g, (m, name: string) =>
    name in vars ? String(vars[name]) : m,
  );
}
