// ---------------------------------------------------------------------------
// The notes and place names of the seeded demo trip in the app's language (audit 2026-12-12, pending "Notas del seed
// en el idioma de la app"; names since P-01, 2026-12-17).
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
  'Chichu Art Museum, Benesse House, etc.': 'Museo de Arte Chichu, Benesse House, etc.',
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

/**
 * The place names of the seed data in each language (production observation P-01, 2026-12-17: the demo mixed
 * "Parque Maruyama" with "Pontocho Alley"). The seed's names are the frontend demo's stable keys (seed-demo.test.ts);
 * this table gives what each one reads as in English and in Spanish, the same text as frontend/src/data/demoText.ts
 * (seed-notes.test.ts holds the two equal). A name missing here reads the same in both (a proper name such as "Gion").
 * One entry per line, with double quotes, like the frontend table.
 */
export const SEED_NAMES: Readonly<Record<string, { readonly en: string; readonly es: string }>> = {
  "Palacio Imperial (Kōkyo)": { en: "Imperial Palace (Kōkyo)", es: "Palacio Imperial (Kōkyo)" },
  "Santuario Hie": { en: "Hie Shrine", es: "Santuario Hie" },
  "Akasaka Hikawa Shrine": { en: "Akasaka Hikawa Shrine", es: "Santuario Akasaka Hikawa" },
  "Tsukiji Fish Market": { en: "Tsukiji Fish Market", es: "Mercado de pescado de Tsukiji" },
  "Okuno Building": { en: "Okuno Building", es: "Edificio Okuno" },
  "Hamarikyu Gardens": { en: "Hamarikyu Gardens", es: "Jardines Hamarikyu" },
  "Institute for Nature Study": { en: "Institute for Nature Study", es: "Instituto para el Estudio de la Naturaleza" },
  "Walking Tour Shibuya": { en: "Shibuya walking tour", es: "Recorrido a pie por Shibuya" },
  "Santuario Meiji": { en: "Meiji Shrine", es: "Santuario Meiji" },
  "Yoyogi Park": { en: "Yoyogi Park", es: "Parque Yoyogi" },
  "Hanazono Shrine": { en: "Hanazono Shrine", es: "Santuario Hanazono" },
  "Walking Tour Shinjuku": { en: "Shinjuku walking tour", es: "Recorrido a pie por Shinjuku" },
  "Koishikawa Botanical Garden": { en: "Koishikawa Botanical Garden", es: "Jardín Botánico Koishikawa" },
  "Tokyo City Flea Market": { en: "Tokyo City Flea Market", es: "Mercado de pulgas Tokyo City" },
  "Last tour and shopping": { en: "Last tour and shopping", es: "Último paseo y compras" },
  "Ghibli Park": { en: "Ghibli Park", es: "Parque Ghibli" },
  "Explorar Nagoya": { en: "Explore Nagoya", es: "Recorrer Nagoya" },
  "Hida no Sato Folk Village": { en: "Hida no Sato Folk Village", es: "Aldea folclórica Hida no Sato" },
  "Mont Deus Ski Park": { en: "Mont Deus Ski Park", es: "Centro de esquí Mont Deus" },
  "Hirayu Onsen Ski Area": { en: "Hirayu Onsen Ski Area", es: "Centro de esquí Hirayu Onsen" },
  "Hounokidaira Ski Area": { en: "Hounokidaira Ski Area", es: "Centro de esquí Hounokidaira" },
  "Hounokidaira Ski (day 2)": { en: "Hounokidaira Ski (day 2)", es: "Esquí en Hounokidaira (día 2)" },
  "Shinhotaka Ropeway": { en: "Shinhotaka Ropeway", es: "Teleférico Shinhotaka" },
  "Parque Maruyama": { en: "Maruyama Park", es: "Parque Maruyama" },
  "Santuario Yasaka": { en: "Yasaka Shrine", es: "Santuario Yasaka" },
  "Puente Shijo": { en: "Shijo Bridge", es: "Puente Shijo" },
  "Pontocho Alley": { en: "Pontocho Alley", es: "Callejón Pontocho" },
  "Mercado Nishiki": { en: "Nishiki Market", es: "Mercado Nishiki" },
  "Free day": { en: "Free day", es: "Día libre" },
  "Nintendo Museum": { en: "Nintendo Museum", es: "Museo de Nintendo" },
  "Templo Komyo-in": { en: "Komyo-in Temple", es: "Templo Komyo-in" },
  "Kamo River": { en: "Kamo River", es: "Río Kamo" },
  "Ishibe Alley": { en: "Ishibe Alley", es: "Callejón Ishibe" },
  "Ninenzaka & Sanneizaka": { en: "Ninenzaka & Sanneizaka", es: "Ninenzaka y Sanneizaka" },
  "Kawai Kanjiro's House": { en: "Kawai Kanjiro's House", es: "Casa de Kawai Kanjiro" },
  "Arashiyama Bamboo Forest": { en: "Arashiyama Bamboo Forest", es: "Bosque de bambú de Arashiyama" },
  "Okochi Sanso Garden": { en: "Okochi Sanso Garden", es: "Jardín Okochi Sanso" },
  "Arashiyama Park Kameyama": { en: "Kameyama Park, Arashiyama", es: "Parque Kameyama de Arashiyama" },
  "Templo Tenryu-ji": { en: "Tenryu-ji Temple", es: "Templo Tenryu-ji" },
  "Monkey Park Iwatayama": { en: "Iwatayama Monkey Park", es: "Parque de monos Iwatayama" },
  "Arashiyama East Park": { en: "Arashiyama East Park", es: "Parque Este de Arashiyama" },
  "Hozen-ji Temple": { en: "Hozen-ji Temple", es: "Templo Hozen-ji" },
  "Kuromon Market": { en: "Kuromon Market", es: "Mercado Kuromon" },
  "Namba Yasaka Shrine": { en: "Namba Yasaka Shrine", es: "Santuario Namba Yasaka" },
  "Osaka Castle Walking Tour": { en: "Osaka Castle walking tour", es: "Recorrido a pie por el Castillo de Osaka" },
  "Tenma & Tenmabashi": { en: "Tenma & Tenmabashi", es: "Tenma y Tenmabashi" },
  "Templo Katsuo-ji + Minoh Falls": { en: "Katsuo-ji Temple + Minoh Falls", es: "Templo Katsuo-ji + cascada de Minoh" },
  "Naoshima Island": { en: "Naoshima Island", es: "Isla de Naoshima" },
  "Museos de Arte": { en: "Art museums", es: "Museos de arte" },
  "Recorrer Hakone": { en: "Explore Hakone", es: "Recorrer Hakone" },
};

/** A place name of the seed data (its stable key) in `locale`. */
export function seedName(name: string, locale: SeedLocale): string {
  return Object.prototype.hasOwnProperty.call(SEED_NAMES, name) ? SEED_NAMES[name]![locale] : name;
}
