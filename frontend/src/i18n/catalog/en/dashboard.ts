import type { CatalogValue } from '../types';

/**
 * English, area `dashboard`: The dashboard page.
 * Keys are flat, `area.element.detail`; `{name}` placeholders, plural messages `{ one, other }`.
 * Add a key here first, then its Spanish in `../es/dashboard.ts` (the compiler insists).
 */
export const en = {
  'dashboard.metaDescription': 'My Trips – Interactive travel itinerary',
  'dashboard.greeting': 'Hello, {name}',
  'dashboard.newTrip': 'New Trip',
  'dashboard.signedOut.prompt': 'Sign in to view and manage your trips, or sign up to start planning.',
  'dashboard.signedOut.signUp': 'Sign up',
  'dashboard.signedOut.signIn': 'Sign in',
  'dashboard.signedOut.recover': "Can't use your passkey? Recover your account",

  // "Happening now" / "Next trip" card on the dashboard
  'today.inProgress': 'In progress',
  'today.activeTitle': '{name} is happening now',
  'today.currentlyIn': 'Currently in {city}',
  'today.tripInProgress': 'Trip in progress',
  'today.open': 'Open itinerary',
  'today.upcoming': 'Upcoming',
  'today.nextTrip': 'Next trip: {name}',
  'today.departing': 'Departing in {countdown} on {date}',
  'today.view': 'View itinerary',

  // Create-trip dialog
  'sharedWithMe.heading': 'Shared with me',
  'sharedWithMe.invitations': 'Invitations',
  'create.dates': 'Dates (optional)',
  'create.aiLink': 'Draft it with AI instead (needs your own AI key)',
  'create.title': 'Create New Trip',
  'create.name': 'Trip name *',
  'create.namePlaceholder': 'e.g. Summer in Portugal',
  'create.description': 'Description',
  'create.descriptionPlaceholder': 'Optional description',
  'create.descriptionAdd': 'Add a description',
  'create.start': 'Start date',
  'create.end': 'End date',
  'create.submit': 'Create trip',
  'create.checkFields': 'Check the name and the dates.',

  // Create a trip by where you are going (audit 2026-12-12 REF-03, pages/createTripDestination.ts; VITE_FEATURE_DEST_FIRST)
  'createDest.label': 'Where are you going?',
  'createDest.placeholder': 'A city or a region',
  'createDest.listLabel': 'Places found',
  'createDest.searching': 'Searching',
  'createDest.results': { one: '{n} place found. Choose it from the list.', other: '{n} places found. Choose one from the list.' },
  'createDest.empty': 'No place found with that name. Check the spelling, or try the city.',
  'createDest.searchFailed': 'The place search is not working right now. Press Enter to try again, or give the trip a name below.',
  'createDest.keepTyping': 'Keep typing to see places.',
  'createDest.pressEnter': 'Press Enter to search.',
  'createDest.chosen': 'Chosen: {place}',
  'createDest.required': 'Choose where you are going, or type a name for the trip.',
  'createDest.pickFromList': 'Choose the place from the list, so the trip can show it on the map.',
  'createDest.name': 'Trip name',
  'createDest.autoName': '{city}, {month}',
  'createPopular.title': 'Popular in {city}',

  // Trip cards and list states (pages/tripCards.ts)
  'cards.public': 'Public',
  'cards.progress': 'Progress of {name}',
  'cards.edit': 'Edit',
  'cards.editNamed': 'Edit {name}',
  'cards.loading': 'Loading your trips',
  'cards.loaded': { one: '{n} trip loaded', other: '{n} trips loaded' },
  'cards.slow': 'Still loading your trips. The server is taking longer than usual. You can wait, or try again.',
  'cards.empty.title': 'Plan your first trip',
  'cards.empty.body':
    "You don't have any trips saved yet. Add the cities you will visit and see them on a map, day by day, just like the demo.",
  'cards.empty.demo': 'See the demo',
  'cards.noOwn': 'You have no trips of your own yet. Trips and invitations from other people are shown here.',
  'cards.error.title': "We couldn't load your trips",
  'cards.error.safe': 'Your trips are safe.',
  'cards.conflict.title': 'This address already has an account',
  'cards.conflict.body':
    'This e-mail address belongs to an account with a different sign-in, so your trips cannot be shown here. Trying again will not change that. Contact the person who runs this site.',

  // Email-code dialog for devices without passkeys (pages/dashboard.ts)
  'otp.banner': "Your device doesn't support passkeys. Verify your email to set a password.",
  'otp.sendCode': 'Send code',
  'otp.title': 'Verify your email',
  'otp.description': 'Check your email for a 6-digit code.',
  'otp.label': '6-digit code',
  'otp.resend': 'Resend',
  'otp.resendIn': 'Resend ({s}s)',
  'otp.verify': 'Verify',
  'otp.enterSix': 'Enter a 6-digit code',
  'otp.tooMany': 'Too many attempts. Request a new code.',
  'otp.expired': 'Code expired. Request a new one.',
  'otp.incorrect': 'Incorrect code. Try again.',
  'otp.failed': 'Verification failed. Try again.',
  'cards.more': 'More',
  'cards.moreNamed': 'More actions for {name}',
} as const satisfies Record<string, CatalogValue>;
