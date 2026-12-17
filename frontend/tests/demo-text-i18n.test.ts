import { afterEach, describe, expect, it } from 'vitest';
import { ITINERARY } from '@/data/itinerary';
import { DEMO_TEXT_EN } from '@/data/demoText';
import { DEMO_TEXT_ES } from '@/data/demoText.es';
import { getMapsUrl } from '@/data/maps';
import { setLocale, type Locale } from '@/i18n/locale';
import { demoCity, demoText, placeKey } from '@/modules/demoCity';
import { applyCityDeepLink, renderCityShell } from '@/modules/cityPage';
import { buildSearchIndex, search } from '@/modules/search';
import { resolveFocusTarget } from '@/modules/focusTarget';

/**
 * P-01 (production, 2026-12-17): the public demo mixed languages. With the app in English the Kyoto page showed
 * "Parque Maruyama", "Santuario Yasaka", "Templo Komyo-in", "Templo Tenryu-ji", "Mercado Nishiki" and "Puente Shijo";
 * in Spanish it showed "Pontocho Alley", "Kamo River", "Free day", "To be defined", "Recommended at night",
 * "Traditional geisha street" and "Very crowded". The demo now follows the app language through data/demoText.ts,
 * while the strings of data/itinerary.ts stay the stable keys of maps.ts, the seed and the deep links.
 */

/** Every name and note of the demo data, with the place it comes from. */
function sources(): { text: string; where: string; hotel: boolean }[] {
  const out: { text: string; where: string; hotel: boolean }[] = [];
  for (const [cityKey, city] of Object.entries(ITINERARY)) {
    out.push({ text: city.hotel.name, where: `${cityKey} hotel`, hotel: true });
    for (const [dateKey, day] of Object.entries(city.days)) {
      for (const a of day.activities) {
        out.push({ text: a.name, where: `${cityKey} ${dateKey}`, hotel: false });
        if (a.notes !== null) out.push({ text: a.notes, where: `${cityKey} ${dateKey} note of ${a.name}`, hotel: false });
      }
    }
  }
  return out;
}

// A short, curated list of words that only one of the two languages uses in this data (word boundaries, any case).
// Not a language detector: a proper name that happens to contain one of these words would be listed here on purpose.
const ENGLISH_ONLY = [
  'shrine', 'temple', 'park', 'market', 'bridge', 'river', 'alley', 'garden', 'gardens', 'forest', 'island', 'museum',
  'museums', 'street', 'free', 'day', 'defined', 'recommended', 'night', 'very', 'crowded', 'buy', 'reserved',
  'reservation', 'ticket', 'tickets', 'with', 'from', 'explore', 'walking', 'village', 'ropeway', 'palace', 'falls',
  'building', 'beautiful', 'sunset', 'leave', 'bags', 'views', 'early', 'own', 'pace', 'full', 'confirmed', 'shopping',
];
const SPANISH_ONLY = [
  'parque', 'santuario', 'templo', 'mercado', 'puente', 'río', 'callejón', 'jardín', 'jardines', 'bosque', 'isla',
  'museo', 'museos', 'calle', 'día', 'libre', 'definir', 'recomendado', 'noche', 'muy', 'concurrido', 'comprar',
  'reservado', 'reserva', 'entrada', 'con', 'desde', 'explorar', 'recorrer', 'recorrido', 'palacio', 'cascada', 'esquí',
  'teleférico', 'aldea', 'edificio', 'lindo', 'atardecer', 'dejar', 'equipaje', 'vistas', 'temprano', 'ritmo',
  'completo', 'confirmada', 'compras', 'paseo', 'último', 'pasajes', 'excursiones', 'pistas', 'equipo', 'salida',
];

function telltales(text: string, words: readonly string[]): string[] {
  const tokens = text.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u);
  return words.filter((w) => tokens.includes(w));
}

/** Every name and note the demo shows in `forLocale`. */
function shown(forLocale: Locale): string[] {
  const out: string[] = [];
  for (const cityKey of Object.keys(ITINERARY)) {
    const city = demoCity(cityKey, forLocale)!;
    out.push(city.hotel.name);
    for (const day of Object.values(city.days)) {
      for (const a of day.activities) {
        out.push(a.name);
        if (a.notes) out.push(a.notes);
      }
    }
  }
  return out;
}

afterEach(() => {
  setLocale(null);
});

describe('the demo names and notes have both languages (P-01)', () => {
  it('every name, hotel and note of the demo has its Spanish, and its English when the key is not English', () => {
    const missing = sources()
      .filter(({ text }) => !Object.prototype.hasOwnProperty.call(DEMO_TEXT_ES, text) || !DEMO_TEXT_ES[text]!.trim())
      .map(({ text, where }) => `${where}: ${text}`);
    expect(missing).toEqual([]);
    expect([...DEMO_TEXT_EN.values()].filter((v) => !v.trim())).toEqual([]);
  });

  it('the tables have no entry the demo does not use, and English lists only what differs from the key', () => {
    const used = new Set(sources().map((s) => s.text));
    expect(Object.keys(DEMO_TEXT_ES).filter((k) => !used.has(k))).toEqual([]);
    expect([...DEMO_TEXT_EN.keys()].filter((k) => !used.has(k))).toEqual([]);
    expect([...DEMO_TEXT_EN].filter(([k, v]) => k === v)).toEqual([]);
  });

  it('hotel names are proper names, the same in both languages (the maps table is keyed by them)', () => {
    const changed = sources()
      .filter((s) => s.hotel)
      .filter(({ text }) => DEMO_TEXT_EN.has(text) || DEMO_TEXT_ES[text] !== text);
    expect(changed).toEqual([]);
  });

  it('no Spanish word shows in the English demo', () => {
    const found = shown('en').flatMap((text) => telltales(text, SPANISH_ONLY).map((w) => `${text} (${w})`));
    expect(found).toEqual([]);
  });

  it('no English word shows in the Spanish demo', () => {
    const found = shown('es').flatMap((text) => telltales(text, ENGLISH_ONLY).map((w) => `${text} (${w})`));
    expect(found).toEqual([]);
  });

  it('Kyoto reads as observed in production should have read, in each language', () => {
    const names = (l: Locale) => Object.values(demoCity('kyoto', l)!.days).flatMap((d) => d.activities.flatMap((a) => [a.name, a.notes]));
    const en = names('en');
    const es = names('es');
    expect(en).toEqual(expect.arrayContaining(['Maruyama Park', 'Yasaka Shrine', 'Komyo-in Temple', 'Tenryu-ji Temple', 'Nishiki Market', 'Shijo Bridge', 'Pontocho Alley']));
    expect(en).not.toContain('Parque Maruyama');
    expect(es).toEqual(expect.arrayContaining(['Callejón Pontocho', 'Río Kamo', 'Día libre', 'A definir', 'Recomendado a la noche', 'Calle tradicional de geishas', 'Muy concurrido', 'Parque Maruyama']));
    expect(es).not.toContain('Pontocho Alley');
    // Proper names that read the same stay as they are.
    expect(en).toContain('Gion');
    expect(es).toContain('Gion');
    expect(es).toContain('Kiyomizu-dera');
  });
});

describe('the stable key of a demo place keeps maps and deep links working in both languages (P-01)', () => {
  it('the localized city has the same days and order, each place keeps its key, and the maps link is found by it', () => {
    for (const l of ['en', 'es'] as const) {
      for (const [cityKey, raw] of Object.entries(ITINERARY)) {
        const city = demoCity(cityKey, l)!;
        expect(Object.keys(city.days)).toEqual(Object.keys(raw.days));
        for (const [dateKey, day] of Object.entries(raw.days)) {
          const shownDay = city.days[dateKey]!;
          expect(shownDay.activities.map((a) => placeKey(a))).toEqual(day.activities.map((a) => a.name));
          for (const a of shownDay.activities) {
            if (!a.isGeneric) expect(getMapsUrl(placeKey(a)), `${cityKey} ${placeKey(a)}`).not.toBeNull();
          }
        }
        expect(getMapsUrl(city.hotel.name)).not.toBeNull();
      }
    }
  });

  it('a deep link with the key opens the place on the city page in either language', () => {
    for (const l of ['en', 'es'] as const) {
      setLocale(l);
      document.body.innerHTML = '<div id="day-selector"></div><div class="legend"><div id="legend-grid"></div><div id="hotel-info"></div></div>';
      HTMLElement.prototype.scrollIntoView = () => undefined;
      const shell = renderCityShell('kyoto')!;
      expect(applyCityDeepLink(shell, '?day=2026-03-09&activity=Parque%20Maruyama')).toBe(true);
      expect(document.querySelector('#day-2026-03-09 .legend-item.is-focused strong')?.textContent).toBe(l === 'en' ? 'Maruyama Park' : 'Parque Maruyama');
      // The name shown in that language works too (a link copied from the page).
      expect(resolveFocusTarget(demoCity('kyoto', l)!, { day: '2026-03-09', activity: demoText('Pontocho Alley', l) })?.activityIndex).toBe(3);
      document.body.innerHTML = '';
    }
  });
});

describe('the demo search finds places in both languages (P-01)', () => {
  function firstActivity(query: string) {
    return search(query).find((r) => r.type === 'activity');
  }

  it('English: shows the English name and links with the stable key', () => {
    setLocale('en');
    buildSearchIndex();
    const hit = firstActivity('Maruyama Park');
    expect(hit?.title).toBe('Maruyama Park');
    expect(hit?.url).toBe('kyoto.html?day=2026-03-09&activity=Parque+Maruyama');
    expect(firstActivity('Pontocho')?.title).toBe('Pontocho Alley');
  });

  it('Spanish: shows the Spanish name, and the English name still finds it', () => {
    setLocale('es');
    buildSearchIndex();
    expect(firstActivity('Parque Maruyama')?.title).toBe('Parque Maruyama');
    expect(firstActivity('Callejón Pontocho')?.title).toBe('Callejón Pontocho');
    const viaEnglish = firstActivity('Pontocho Alley');
    expect(viaEnglish?.title).toBe('Callejón Pontocho');
    expect(viaEnglish?.url).toBe('kyoto.html?day=2026-03-09&activity=Pontocho+Alley');
    expect(firstActivity('Kamo River')?.title).toBe('Río Kamo');
  });

  it('English: the Spanish name still finds the place', () => {
    setLocale('en');
    buildSearchIndex();
    expect(firstActivity('Santuario Yasaka')?.title).toBe('Yasaka Shrine');
  });
});
