import type { CatalogValue } from '../types';

/**
 * English, area `profile`: The profile page and the account deletion dialogs.
 * Keys are flat, `area.element.detail`; `{name}` placeholders, plural messages `{ one, other }`.
 * Add a key here first, then its Spanish in `../es/profile.ts` (the compiler insists).
 */
export const en = {
  // Shared again
  'common.delete': 'Delete',
  'common.deleting': 'Deleting…',

  // Profile page (profile.html, pages/profile.ts, modules/passkeyList.ts, modules/passkeyDelete.ts)
  'profile.title': 'My Profile',
  'profile.metaDescription': 'My Profile – TPlan',
  'profile.info.title': 'Account Information',
  'profile.info.name': 'Name',
  'profile.info.username': 'Username',
  'profile.info.password': 'Password',
  'profile.info.changePassword': 'Change password',
  'profile.passkeys.title': 'Passkeys',
  'profile.passkeys.note': 'Passkeys let you sign in without a password using your fingerprint, Face ID, or security key.',
  'profile.passkeys.loading': 'Loading passkeys…',
  'profile.passkeys.add': 'Add passkey',
  'profile.passkeys.empty': "You don't have any passkeys registered yet.",
  'profile.passkeys.default': 'Passkey',
  'profile.passkeys.numbered': 'Passkey {n}',
  'profile.passkeys.registered': 'Registered: {date}',
  'profile.passkeys.loadError': 'Could not load passkey list.',
  'profile.passkeys.registerError': 'Error starting passkey registration.',
  'profile.passkeys.deleteTitle': 'Delete passkey?',
  'profile.passkeys.deleteNote': 'This action cannot be undone.',
  'profile.passkeys.registerFirst': 'Register another passkey first',
  'profile.passkeys.last': 'You must register another passkey on another device before deleting this one.',
  'profile.passkeys.gone': 'That passkey was already removed. The list has been refreshed.',
  'profile.passkeys.busy': 'Another change to your passkeys is in progress. Try again in a moment.',
  'profile.passkeys.deleteFailed': 'Could not delete the passkey just now, so nothing was changed. Try again in a moment.',
  'profile.passkeys.notFresh': 'The sign-in was not completed, so the passkey was not deleted. Choose Delete to try again.',
  'profile.passkeys.deleted': 'Passkey deleted.',
  'profile.passkeys.confirming': 'Confirm it is you…',
  'profile.data.title': 'Your data',
  'profile.data.export': 'Download my data',
  'profile.data.exportNote': 'Your profile and all your trips as one JSON file. Passkeys and passwords cannot be exported.',
  'profile.data.delete': 'Delete my account',
  'profile.data.deleteNote':
    'Erases your trips and your sign-in right away. You will be asked to sign in again first. Backups keep a copy for up to 14 days.',
  'profile.data.deleteButton': 'Delete my account…',
  'profile.data.notFresh':
    'The sign-in was not completed, so your account was not deleted. Choose Delete my account to try again.',
  'profile.language.title': 'Language',
  'profile.language.note': 'Choose the language of the app. The page reloads to apply it.',
  'profile.appearance.title': 'Appearance',
  'profile.appearance.note': 'Choose light, dark, or follow your device. It applies at once.',
  'profile.session.signOutNote': 'Signs you out on this device.',

  // Delete-account dialogs (modules/accountDeleteDialog.ts, accountDeleteMessages.ts)
  'accountDelete.intro.title': 'Delete your account?',
  'accountDelete.intro.lead': 'This erases your account right away. It cannot be undone.',
  'accountDelete.intro.erasedTitle': 'Erased now',
  'accountDelete.intro.erased.trips': 'Your trips, destinations, days and places',
  'accountDelete.intro.erased.links': 'The links of shared trips',
  'accountDelete.intro.erased.signIn': 'Your sign-in (password and passkeys)',
  'accountDelete.intro.staysTitle': 'What stays for a while',
  'accountDelete.intro.stays.backups':
    'Encrypted backups made before today keep a copy for up to 14 days and are not read for any purpose; if one is restored, your deletion is applied again.',
  'accountDelete.intro.stays.logs': 'Server logs hold no e-mail address and rotate out by themselves.',
  'accountDelete.intro.stays.mail': 'E-mails already sent stay with the mail provider.',
  'accountDelete.intro.next':
    'Download your data first if you want to keep it. Next we will ask you to sign in again, then to type your e-mail address.',
  'accountDelete.intro.export': 'Download my data (JSON)',
  'accountDelete.intro.continue': 'Continue to sign in again',
  'accountDelete.signInFailed': 'Could not start the sign-in. Nothing was deleted. Try again.',
  'accountDelete.confirm.title': 'Confirm: delete your account for good',
  'accountDelete.confirm.bodyEmail':
    'To confirm, type your e-mail address below. Your account and everything in it will be erased right now.',
  'accountDelete.confirm.bodyWord':
    'To confirm, type the word below. Your account and everything in it will be erased right now.',
  'accountDelete.confirm.labelWord': 'Type {wanted}',
  'accountDelete.confirm.labelEmail': 'Your e-mail address',
  'accountDelete.confirm.hint': 'Expected: {wanted}',
  'accountDelete.confirm.submit': 'Delete my account permanently',
  'accountDelete.confirm.signInAgain': 'Sign in again',
  'accountDelete.failure.reauth': 'Your sign-in is too old to delete an account. Nothing was deleted. Sign in again to continue.',
  'accountDelete.failure.stepup': 'Deleting an account needs a sign-in with your passkey. Nothing was deleted. Sign in again with your passkey to continue.',
  'accountDelete.failure.mismatch': 'That is not the address of this account. Nothing was deleted.',
  'accountDelete.failure.rate': 'Too many attempts. Nothing was deleted. Wait an hour and try again.',
  'accountDelete.failure.unavailable':
    'Deleting accounts is not available right now. Nothing was deleted. Try again later, or ask the person who runs this site.',
  'accountDelete.failure.inProgress':
    'A deletion of this account is already in progress. It cannot be used any more and will be finished by itself.',
  'accountDelete.failure.session': 'Your session has ended. Sign in again, then try again. Nothing was deleted.',
  'accountDelete.failure.network': 'Could not reach the server. Nothing was deleted. Check your connection and try again.',
  'accountDelete.failure.other':
    'Something went wrong. We could not tell whether the account was deleted. Reload the page: if you can still see your trips, nothing was deleted, and you can try again.',
  'accountDelete.export.ok': 'Your data was downloaded as a JSON file.',
  'accountDelete.export.rate': 'Too many exports for now. Wait a while and try again.',
  'accountDelete.export.large': 'Your data is too large to export in one file. Ask the person who runs this site.',
  'accountDelete.export.failed': 'Could not export your data. Try again in a moment.',
  'profile.passkeys.stepUp': 'Deleting a passkey needs a sign-in with one of your passkeys. The passkey was not deleted. Choose Delete to try again.',
  'profile.info.noName': 'No name',
} as const satisfies Record<string, CatalogValue>;
