/**
 * What the public demo (src/data/itinerary.ts) shows for each place name and note in the app's language (production
 * observation P-01, 2026-12-17: the Kyoto page showed "Parque Maruyama" in English and "Pontocho Alley" in Spanish).
 *
 * The strings of itinerary.ts are stable keys, never shown as they are. They stay exactly as they were, because other
 * things are keyed by them: the Google Maps table (data/maps.ts), the backend seed (backend/src/db/seed.ts, held equal
 * by backend/src/db/seed-demo.test.ts, and its names and notes by seed-notes.test.ts), and the `activity=` parameter of
 * the deep links that search and shared links already carry. modules/demoCity.ts turns a city into its display text.
 *
 * English: this file, only for the keys that are not English already (most are: "Gion", "Pontocho Alley"). Spanish:
 * data/demoText.es.ts, every key, loaded like a Spanish text area (data/demoTextLoad.ts), so an English page carries
 * none of it. Names follow what a traveller recognises in each language: the generic word is translated ("Maruyama
 * Park" / "Parque Maruyama"), the proper name is not ("Gion", "Kiyomizu-dera"), official names of venues and brands
 * stay ("TeamLab Planets"). tests/demo-text-i18n.test.ts fails when a Spanish text is missing or a word of one
 * language shows in the other.
 *
 * One entry per line, with double quotes: the backend test reads this file as text.
 */
/** The app's languages (src/i18n/locale.ts Locale), written out so the E2E fixtures can import this file alone. */
type Locale = 'en' | 'es';

/** The English of the demo keys that are not English already. */
export const DEMO_TEXT_EN: ReadonlyMap<string, string> = new Map(Object.entries({
  "Palacio Imperial (Kōkyo)": "Imperial Palace (Kōkyo)",
  "Santuario Hie": "Hie Shrine",
  "Walking Tour Shibuya": "Shibuya walking tour",
  "Santuario Meiji": "Meiji Shrine",
  "Walking Tour Shinjuku": "Shinjuku walking tour",
  "Explorar Nagoya": "Explore Nagoya",
  "Parque Maruyama": "Maruyama Park",
  "Santuario Yasaka": "Yasaka Shrine",
  "Puente Shijo": "Shijo Bridge",
  "Mercado Nishiki": "Nishiki Market",
  "Templo Komyo-in": "Komyo-in Temple",
  "Arashiyama Park Kameyama": "Kameyama Park, Arashiyama",
  "Templo Tenryu-ji": "Tenryu-ji Temple",
  "Monkey Park Iwatayama": "Iwatayama Monkey Park",
  "Osaka Castle Walking Tour": "Osaka Castle walking tour",
  "Templo Katsuo-ji + Minoh Falls": "Katsuo-ji Temple + Minoh Falls",
  "Museos de Arte": "Art museums",
  "Recorrer Hakone": "Explore Hakone",
}));

/** The Spanish of every demo key, once registered (data/demoTextLoad.ts on a Spanish page; every test). */
const spanish = new Map<string, string>();

export function registerDemoSpanish(table: Readonly<Record<string, string>>): void {
  for (const [key, text] of Object.entries(table)) spanish.set(key, text);
}

/** The text of a demo name or note in `forLocale`; a string without one is shown as it is (the test forbids it). */
export function demoTextIn(source: string, forLocale: Locale): string {
  return (forLocale === 'es' ? spanish.get(source) : DEMO_TEXT_EN.get(source)) ?? source;
}
