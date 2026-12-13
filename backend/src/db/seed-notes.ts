// ---------------------------------------------------------------------------
// The notes of the seeded demo trip in the app's language (audit 2026-12-12, pending "Notas del seed en el idioma de
// la app").
//
// seed.ts reproduces frontend/src/data/itinerary.ts, whose notes are English (the app's default language, DEFAULT_LOCALE
// in frontend/src/i18n/locale.ts). The seed used to write Spanish notes, with a few English ones in the middle ("Free
// day", "Bus info"), whatever language the app was in. Now its data carries the demo's English notes and this table
// gives the Spanish of each one.
//
// No locale reaches the seed: it is a command-line script (npm run db:seed), not a request, and the users table keeps no
// language. So the language is an input of the script, SEED_LOCALE, with the app's two languages (en, es) and the app's
// default (en) when unset. An unknown value stops the script, so a typo never seeds the wrong language in silence.
// ---------------------------------------------------------------------------

export const SEED_LOCALES = ['en', 'es'] as const;
export type SeedLocale = (typeof SEED_LOCALES)[number];

/** The app's default language (frontend/src/i18n/locale.ts, DEFAULT_LOCALE). */
export const DEFAULT_SEED_LOCALE: SeedLocale = 'en';

/** Spanish (voseo, like the app) of every English note of the seed data. A note that reads the same in both is listed too. */
export const SEED_NOTES_ES: Readonly<Record<string, string>> = {
  'Buy ticket at the venue': 'Comprar entrada en el lugar',
  'Reserved 19:00': 'Reservado 19:00',
  '10:00-12:00 · Hachiko Statue, exit A8': '10:00-12:00 · Estatua Hachiko, salida A8',
  'Reservation 10:45': 'Reserva 10:45',
  'Reservation 17:45 · Tochomae, exit A4': 'Reserva 17:45 · Tochomae, salida A4',
  'Buy at the venue · Closed Mondays': 'Comprar en el lugar · No abre lunes',
  'Train from Tokyo 07:00': 'Tren desde Tokyo 07:00',
  'Reserved 11:00': 'Reservado 11:00',
  'Free day': 'Día libre',
  'Buy tickets for daytrips': 'Comprar pasajes para las excursiones',
  'Open-air museum': 'Museo al aire libre',
  'Bus info: nouhibus.co.jp': 'Información de buses: nouhibus.co.jp',
  '14km from Takayama': 'A 14 km de Takayama',
  'Few slopes, low difficulty': 'Pocas pistas, poca dificultad',
  '~75 USD with gear': '~75 USD con equipo',
  'Bus: nouhibus.co.jp': 'Bus: nouhibus.co.jp',
  'Alternative to Shirakawa-go': 'Alternativa a Shirakawa-go',
  'Traditional geisha street': 'Calle tradicional de geishas',
  'To be defined': 'A definir',
  'Reserved 14:00–14:30': 'Reservado 14:00–14:30',
  'Recommended at night': 'Recomendado a la noche',
  'Beautiful at sunset': 'Lindo al atardecer',
  'Very crowded': 'Muy concurrido',
  '09:00 · Lawson S Otemae Rest House': '09:00 · Lawson S Otemae Rest House',
  'Vintage and coffee hopping': 'Ropa vintage y cafés',
  'Full day · Reservation confirmed': 'Día completo · Reserva confirmada',
  'Go early, taxi to Dainichi Parking': 'Ir temprano, taxi a Dainichi Parking',
  'Explore Osaka at your own pace': 'Recorrer Osaka a tu ritmo',
  'Art island': 'Isla del arte',
  'Chichu Art Museum, Benesse House, etc.': 'Chichu Art Museum, Benesse House, etc.',
  'Onsen, views of Fuji': 'Onsen, vistas del Fuji',
  'Check-in 15:00': 'Check-in 15:00',
  'Check-out 10:00 · Leave bags at hotel': 'Check-out 10:00 · Dejar el equipaje en el hotel',
};

/** The language of the seed from its environment: SEED_LOCALE, or the app's default when unset or empty. */
export function seedLocale(env: Record<string, string | undefined> = process.env): SeedLocale {
  const raw = env['SEED_LOCALE']?.trim().toLowerCase();
  if (!raw) return DEFAULT_SEED_LOCALE;
  if ((SEED_LOCALES as readonly string[]).includes(raw)) return raw as SeedLocale;
  throw new Error(`SEED_LOCALE must be one of ${SEED_LOCALES.join(', ')} (got "${raw}")`);
}

/** A note of the seed data (English) in `locale`. A note missing from the table stays in English (the test forbids it). */
export function seedNote(note: string | null, locale: SeedLocale): string | null {
  if (note === null || locale === 'en') return note;
  return SEED_NOTES_ES[note] ?? note;
}
