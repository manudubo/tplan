import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  __CATALOGS_FOR_TESTS as CATALOGS,
  applyI18n,
  formatDateTime,
  formatDay,
  formatList,
  formatNumber,
  formatRelativeDays,
  isMessageKey,
  plural,
  t,
  tNodes,
  type MessageKey,
  type PluralKey,
} from '@/i18n';
import { __resetLocaleForTests, setLocale } from '@/i18n/locale';

const FRONTEND = resolve(__dirname, '..');
const SRC = join(FRONTEND, 'src');

const EN = CATALOGS.en;
const ES = CATALOGS.es;
const KEYS = Object.keys(EN);

/** Spanish may equal English only for a brand, a symbol or a loanword, and only if listed here with the reason. */
const SAME_IN_BOTH: ReadonlySet<string> = new Set<string>([
  'todayNow.clockOnly', // only the place name and a formatted time: "{place} {time}"
  'ai.review.counts', // counts joined by commas, the same in both languages
  'ai.review.countsRange', // only a formatted range and a full stop
  'ai.review.dayHead', // a formatted date, a colon and the day label
  'map.dayLabel', // a day label that is already localised data (demoDayLabel), passed through as {label}
  'search.type.hotel', // "hotel" is the same word in both languages
  'profile.passkeys.title', // "passkeys" is the product word in both languages
  'profile.passkeys.default',
  'profile.passkeys.numbered',
  'tripPage.unit.min', // the abbreviation is the same
  'todayNow.diffH', // "8 h" and "30 min": the abbreviations are the same
  'todayNow.diffHM',
  'todayNow.diffMin',
  'collab.role.editor', // "Editor" is the same word
  'transit.mode.ferry',
  'weather.condition.other', // "Variable" is the same word
  'calendar.google', // product names
  'calendar.apple',
  'site.brand', // the product name
  'nav.brand', // the product name
  'landing.countdown.minutes', // "min" is the same abbreviation
  'demoTrip.pageTitle', // only the city, a dash and the trip name, both already in the page's language
  'editor.tabs.plan', // "Plan" is the same word
  'editor.bank.toggle', // "Ideas ({n})": "Ideas" is the same word (place bank, docs/design/PLACE-BANK.md)
  'editor.count.hotels', // "{n} hotel" (singular form)
  'editor.place.hotel',
  'editor.city.hotel',
  'editor.budget.total',
  'editor.budget.barLabel', // only placeholders and punctuation
  'ai.failure.joinHint', // only placeholders and punctuation
  'createDest.autoName', // only placeholders and punctuation ("Kyoto, March 2027" / "Kioto, marzo de 2027")
  'quick.time.placeholder', // HH:MM is the same in both languages
  'ai.questions.status',
  'ai.cities.status',
  'ai.hotel.areaPrefix',
  'ai.build.cityNote',
  'ai.build.summary',
  'ai.build.hotel', // "Hotel: " is the same word
  'ai.review.hotel',
  'ai.review.hotelLine',
  'ai.tech.seconds', // "{n} s" is the same abbreviation
  'ai.tech.http', // "HTTP" is the protocol name
]);

const holes = (s: string): string[] => (s.match(/\{\w+\}/g) ?? []).sort();
const forms = (v: string | { one: string; other: string }): string[] => (typeof v === 'string' ? [v] : [v.one, v.other]);

afterEach(() => {
  vi.restoreAllMocks();
  __resetLocaleForTests();
});

describe('catalog parity (the compiler checks the keys; this checks the values)', () => {
  it('has the same keys in both languages', () => {
    expect(Object.keys(ES).sort()).toEqual([...KEYS].sort());
  });

  it.each(KEYS)('%s: same shape, not empty, same placeholders, translated', (key) => {
    const en = EN[key]!;
    const es = ES[key]!;
    expect(typeof es, `${key}: es must have the same shape as en`).toBe(typeof en);
    const enForms = forms(en);
    const esForms = forms(es);
    expect(esForms.length).toBe(enForms.length);
    enForms.forEach((enText, i) => {
      const esText = esForms[i]!;
      expect(enText.trim(), `${key}: empty English`).not.toBe('');
      expect(esText.trim(), `${key}: empty Spanish`).not.toBe('');
      expect(holes(esText), `${key}: placeholders must survive translation`).toEqual(holes(enText));
      if (!SAME_IN_BOTH.has(key)) expect(esText, `${key}: Spanish equals English`).not.toBe(enText);
    });
  });

  it('plural messages carry {n} in both forms', () => {
    for (const key of KEYS) {
      const v = EN[key]!;
      if (typeof v === 'string') continue;
      expect(v.one, key).toContain('{n}');
      expect(v.other, key).toContain('{n}');
    }
  });
});

describe('t()', () => {
  it('returns the message of the active language (English by default)', () => {
    expect(t('common.dismiss')).toBe('Dismiss');
    expect(t('common.dismiss', undefined, 'es')).toBe('Cerrar');
  });

  it('follows the saved language', () => {
    setLocale('es');
    expect(t('common.dismiss')).toBe('Cerrar');
  });

  it('fills placeholders and leaves unknown ones visible', () => {
    const table = CATALOGS.en as Record<string, unknown>;
    table['test.greeting'] = 'Hello, {name} {surname}';
    try {
      expect(t('test.greeting' as MessageKey, { name: 'Ana' })).toBe('Hello, Ana {surname}');
      expect(t('test.greeting' as MessageKey, { name: 'Ana', surname: 7 })).toBe('Hello, Ana 7');
    } finally {
      delete table['test.greeting'];
    }
  });

  it('missing key: English is the fallback when Spanish lacks it, the key itself when nobody has it', () => {
    const en = CATALOGS.en as Record<string, unknown>;
    en['test.onlyEnglish'] = 'Only in English';
    try {
      expect(t('test.onlyEnglish' as MessageKey, undefined, 'es')).toBe('Only in English');
    } finally {
      delete en['test.onlyEnglish'];
    }
    expect(t('test.nobody' as MessageKey)).toBe('test.nobody');
    expect(t('test.nobody' as MessageKey, undefined, 'es')).toBe('test.nobody');
  });

  it('asking a plural key as a plain message shows the key, not [object Object]', () => {
    const en = CATALOGS.en as Record<string, unknown>;
    en['test.things'] = { one: '{n} thing', other: '{n} things' };
    try {
      expect(t('test.things' as MessageKey)).toBe('test.things');
    } finally {
      delete en['test.things'];
    }
  });
});

describe('plural()', () => {
  function withPlural<T>(run: () => T): T {
    const en = CATALOGS.en as Record<string, unknown>;
    const es = CATALOGS.es as Record<string, unknown>;
    en['test.things'] = { one: '{n} thing', other: '{n} things' };
    es['test.things'] = { one: '{n} cosa', other: '{n} cosas' };
    try {
      return run();
    } finally {
      delete en['test.things'];
      delete es['test.things'];
    }
  }
  const key = 'test.things' as PluralKey;

  it('chooses one and other with Intl.PluralRules, in each language', () => {
    withPlural(() => {
      expect(plural(key, 1)).toBe('1 thing');
      expect(plural(key, 0)).toBe('0 things');
      expect(plural(key, 2)).toBe('2 things');
      expect(plural(key, 1, undefined, 'es')).toBe('1 cosa');
      expect(plural(key, 5, undefined, 'es')).toBe('5 cosas');
    });
  });

  it('formats the number for the language', () => {
    withPlural(() => {
      expect(plural(key, 1234567)).toBe('1,234,567 things');
      expect(plural(key, 1234567, undefined, 'es')).toBe('1.234.567 cosas');
    });
  });

  it('falls back to other for a category the catalog does not spell out', () => {
    withPlural(() => {
      // Spanish "many" (1 000 000 in recent ICU) is not a form here: it must still read well.
      expect(plural(key, 1_000_000, undefined, 'es')).toMatch(/cosas$/);
    });
  });

  it('shows the key for a missing key or a plain message', () => {
    expect(plural('test.missing' as PluralKey, 3)).toBe('test.missing');
    expect(plural('common.dismiss' as unknown as PluralKey, 3)).toBe('common.dismiss');
  });
});

describe('tNodes()', () => {
  it('puts nodes and text where the placeholders are', () => {
    const en = CATALOGS.en as Record<string, unknown>;
    en['test.in'] = 'Currently in {city}, since {when}.';
    try {
      const strong = document.createElement('strong');
      strong.textContent = 'Kyoto';
      const host = document.createElement('p');
      host.append(...tNodes('test.in' as MessageKey, { city: strong, when: 'Monday' }));
      expect(host.innerHTML).toBe('Currently in <strong>Kyoto</strong>, since Monday.');
    } finally {
      delete en['test.in'];
    }
  });

  it('never parses markup from a part given as text', () => {
    const en = CATALOGS.en as Record<string, unknown>;
    en['test.in'] = 'In {city}';
    try {
      const host = document.createElement('p');
      host.append(...tNodes('test.in' as MessageKey, { city: '<img src=x onerror=alert(1)>' }));
      expect(host.querySelector('img')).toBeNull();
      expect(host.textContent).toBe('In <img src=x onerror=alert(1)>');
    } finally {
      delete en['test.in'];
    }
  });
});

describe('applyI18n()', () => {
  it('fills data-i18n text and data-i18n-attr attributes, and leaves unknown keys alone', () => {
    setLocale('es');
    document.body.innerHTML = `
      <button id="a" data-i18n="common.dismiss">Dismiss</button>
      <p id="b" data-i18n="no.such.key">Stay</p>
      <input id="c" aria-label="x" title="y" data-i18n-attr="aria-label:common.notifications; title:common.dismiss; alt:no.such.key">`;
    applyI18n(document);
    expect(document.getElementById('a')?.textContent).toBe('Cerrar');
    expect(document.getElementById('b')?.textContent).toBe('Stay');
    expect(document.getElementById('c')?.getAttribute('aria-label')).toBe('Notificaciones');
    expect(document.getElementById('c')?.getAttribute('title')).toBe('Cerrar');
    expect(document.getElementById('c')?.hasAttribute('alt')).toBe(false);
    document.body.innerHTML = '';
  });

  it('isMessageKey is true only for plain messages', () => {
    expect(isMessageKey('common.dismiss')).toBe(true);
    expect(isMessageKey('nope')).toBe(false);
  });
});

describe('formatting helpers use Intl with the active language', () => {
  it('numbers', () => {
    expect(formatNumber(1234.5)).toBe('1,234.5');
    setLocale('es');
    expect(formatNumber(1234.5)).toBe('1234,5');
    expect(formatNumber(12345.5)).toBe('12.345,5');
  });

  it('calendar days stay on the local day', () => {
    expect(formatDay('2027-02-22', { day: 'numeric', month: 'short', year: 'numeric' })).toBe('22 Feb 2027');
    setLocale('es');
    expect(formatDay('2027-02-22', { day: 'numeric', month: 'long', year: 'numeric' })).toBe('22 de febrero de 2027');
    expect(formatDay('nonsense', { day: 'numeric' })).toBe('');
  });

  it('moments, lists and relative days', () => {
    const moment = new Date(2027, 1, 22, 9, 5);
    expect(formatDateTime(moment, { weekday: 'long' })).toBe('Monday');
    expect(formatList(['a', 'b', 'c'])).toBe('a, b and c');
    expect(formatRelativeDays(1)).toBe('tomorrow');
    setLocale('es');
    expect(formatDateTime(moment, { weekday: 'long' })).toBe('lunes');
    expect(formatList(['a', 'b', 'c'])).toBe('a, b y c');
    expect(formatRelativeDays(1)).toBe('mañana');
    expect(formatRelativeDays(3)).toBe('dentro de 3 días');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Key hygiene: every key used exists, no key rots
// ---------------------------------------------------------------------------------------------------------------

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === 'i18n' ? [] : walk(p);
    return /\.ts$/.test(name) && !/\.(test|d)\.ts$/.test(name) ? [p] : [];
  });
}

const HTML_FILES = readdirSync(FRONTEND).filter((n) => n.endsWith('.html')).map((n) => join(FRONTEND, n));
const SOURCES = [...walk(SRC), ...HTML_FILES].map((p) => ({ file: relative(FRONTEND, p), text: readFileSync(p, 'utf8') }));

describe('key hygiene', () => {
  it('every key used with t(), plural() or tNodes() exists in the English catalog', () => {
    const missing: string[] = [];
    for (const { file, text } of SOURCES.filter((s) => s.text.includes("from '@/i18n'"))) {
      for (const m of text.matchAll(/\b(?:t|plural|tNodes)\(\s*'([a-z][\w.]*)'/g)) {
        if (!(m[1]! in EN)) missing.push(`${file}: ${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('every data-i18n and data-i18n-attr key in the HTML pages exists, and the English fallback matches the catalog', () => {
    const problems: string[] = [];
    for (const { file, text } of SOURCES.filter((s) => s.file.endsWith('.html'))) {
      for (const m of text.matchAll(/<([a-z0-9]+)\b([^>]*\bdata-i18n="([^"]+)"[^>]*)>([\s\S]*?)<\/\1>/gi)) {
        const key = m[3]!;
        if (!(key in EN)) { problems.push(`${file}: unknown key ${key}`); continue; }
        const shown = m[4]!.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
        // data-i18n-vars carries the values of the {placeholders} (data that is not translated, such as a trip name).
        const vars = JSON.parse(/data-i18n-vars='([^']*)'/.exec(m[2]!)?.[1] ?? '{}') as Record<string, string>;
        const en = typeof EN[key] === 'string' ? (EN[key] as string).replace(/\{(\w+)\}/g, (_x, name: string) => vars[name] ?? `{${name}}`) : EN[key]!;
        if (typeof en === 'string' && shown !== en) problems.push(`${file}: ${key} says "${shown}" in HTML but "${en}" in the catalog`);
      }
      for (const m of text.matchAll(/data-i18n-attr="([^"]+)"/g)) {
        for (const pair of m[1]!.split(';')) {
          const key = pair.split(':')[1]?.trim();
          if (key && !(key in EN)) problems.push(`${file}: unknown key ${key}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('no key of the English catalog is unused (catalogs must not rot)', () => {
    const unused = KEYS.filter(
      (key) => !SOURCES.some(({ text }) => text.includes(`'${key}'`) || text.includes(`"${key}"`) || text.includes(`:${key}`)),
    );
    expect(unused, 'delete these keys from en.ts and es.ts, or use them').toEqual([]);
  });

  it('no emoji in the catalogs (owner rule: SVG icons or words)', () => {
    const emoji = /(?![©®™])[\p{Extended_Pictographic}\p{Emoji_Presentation}\u{FE0F}\u{20E3}]/u;
    for (const [locale, table] of Object.entries(CATALOGS)) {
      for (const [key, value] of Object.entries(table)) {
        for (const text of forms(value)) expect(emoji.test(text), `${locale}.${key}`).toBe(false);
      }
    }
  });
});

describe('the Spanish catalog is fetched only for a Spanish page', () => {
  it('a fresh English page never loads it, a fresh Spanish page has it before the first t()', async () => {
    vi.resetModules();
    const english = await import('@/i18n');
    expect(Object.keys(english.__CATALOGS_FOR_TESTS.es)).toEqual([]);
    expect(english.t('common.dismiss', undefined, 'es')).toBe('Dismiss'); // falls back to English until registered

    vi.resetModules();
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['es-AR']);
    const spanish = await import('@/i18n');
    expect(spanish.t('common.dismiss')).toBe('Cerrar');
    expect(Object.keys(spanish.__CATALOGS_FOR_TESTS.es).length).toBe(Object.keys(spanish.__CATALOGS_FOR_TESTS.en).length);
  });
});
