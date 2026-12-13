// UX-13 and the rest of DS-13 (audit 2026-12-12): the landing said "Japan 2026" and counted down to a 2027 start written in
// its markup, while the demo's days are in March 2026; the city pages' date lines were written by hand per language in the
// catalog (city.*.range, city.*.card), and the static <title> said "Japan 2026" in every language.
// Decision: the itinerary is the one source. Its dates stay where they are (a past trip shown as an example); the countdown
// targets its first day, and once that day has come the block says in words when the trip ran.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { initI18n } from '@/i18n';
import { setLocale } from '@/i18n/locale';
import { ITINERARY } from '@/data/itinerary';
import { initCountdown } from '@/modules/countdown';
import { demoTripYear } from '@/modules/demoLabels';
import { applyDemoDates, applyDemoPageTitle, applyDemoTripWhen, demoTripSpan } from '@/modules/demoTripDates';
import { en as siteEn } from '@/i18n/catalog/en/site';
import { es as siteEs } from '@/i18n/catalog/es/site';

const CITIES = ['tokyo', 'nagoya', 'takayama', 'kyoto', 'osaka', 'naoshima', 'hakone', 'tokyo2'];
const file = (name: string): string => readFileSync(resolve(__dirname, '..', name), 'utf8');
const page = (name: string): string => {
  const html = file(name);
  return html.slice(html.indexOf('<head>'), html.indexOf('</html>'));
};
const text = (el: Element | null | undefined): string => (el?.textContent ?? '').trim();

afterEach(() => {
  setLocale('en');
  document.documentElement.innerHTML = '';
  document.documentElement.lang = 'en';
  vi.useRealTimers();
});

describe('city dates come from the itinerary, not from hand-written catalog text', () => {
  it('the catalogs have no hand-written city ranges any more', () => {
    const handWritten = (cat: Record<string, unknown>): string[] => Object.keys(cat).filter((k) => /^city\.[a-z0-9]+\.(range|card)$/.test(k));
    expect(handWritten(siteEn)).toEqual([]);
    expect(handWritten(siteEs)).toEqual([]);
  });

  it.each(CITIES)('%s: the English HTML fallback is what the itinerary gives (nothing changes when the script runs)', (key) => {
    document.documentElement.innerHTML = page(`${key}.html`);
    const line = document.querySelector(`[data-demo-range="${key}"]`)!;
    expect(line).not.toBeNull();
    const before = text(line);
    applyDemoDates();
    expect(text(line)).toBe(before);
    expect(before).toMatch(new RegExp(` ${demoTripYear()} · ${Object.keys(ITINERARY[key]!.days).length} days?$`));
  });

  it('Spanish: city header and landing cards in Spanish, from the same data', () => {
    setLocale('es');
    document.documentElement.innerHTML = page('kyoto.html');
    applyDemoDates();
    expect(text(document.querySelector('[data-demo-range]'))).toBe('8–13 mar 2026 · 6 días');
    document.documentElement.innerHTML = page('index.html');
    applyDemoDates();
    expect([...document.querySelectorAll('[data-demo-card]')].map(text).slice(0, 2)).toEqual(['22 feb – 1 mar', '2–3 mar']);
  });

  it('landing cards: the English fallback equals what the itinerary gives', () => {
    document.documentElement.innerHTML = page('index.html');
    const cards = [...document.querySelectorAll('[data-demo-card]')];
    expect(cards).toHaveLength(8);
    const before = cards.map(text);
    applyDemoDates();
    expect(cards.map(text)).toEqual(before);
  });
});

describe('one demo year everywhere (UX-13)', () => {
  it('every year written in the landing, the city pages and their catalog descriptions is the itinerary year', () => {
    const year = String(demoTripYear());
    const sources: Array<[string, string]> = [['index.html', file('index.html')], ...CITIES.map((c): [string, string] => [`${c}.html`, file(`${c}.html`)])];
    for (const [k, v] of Object.entries(siteEn)) if (k.startsWith('city.') && typeof v === 'string') sources.push([`en ${k}`, v]);
    for (const [k, v] of Object.entries(siteEs)) if (k.startsWith('city.') && typeof v === 'string') sources.push([`es ${k}`, v]);
    const wrong = sources.flatMap(([where, body]) => [...body.matchAll(/\b20[2-3]\d\b/g)].filter((m) => m[0] !== year).map((m) => `${where}: ${m[0]}`));
    expect(wrong).toEqual([]);
  });

  it('the landing has no start date of its own: the countdown takes the itinerary\'s first day', () => {
    expect(file('index.html')).not.toMatch(/data-trip-start/);
    expect(demoTripSpan()).toEqual({ start: '2026-02-22', end: '2026-03-23' });
  });
});

describe('static <title> of the city pages (UX-13)', () => {
  it.each(CITIES)('%s: the static title is the English fallback, with the itinerary year', (key) => {
    document.documentElement.innerHTML = page(`${key}.html`);
    const before = document.title;
    expect(before).toMatch(new RegExp(`– Japan ${demoTripYear()}$`));
    applyDemoPageTitle();
    expect(document.title).toBe(before);
  });

  it('Spanish: city and trip name in Spanish', () => {
    setLocale('es');
    document.documentElement.innerHTML = page('kyoto.html');
    initI18n();
    applyDemoPageTitle();
    expect(document.title).toBe('Kyoto – Japón 2026');
  });

  it('leaves other pages alone', () => {
    document.documentElement.innerHTML = page('index.html');
    applyDemoPageTitle();
    expect(document.title).toBe('TPlan');
  });
});

describe('countdown or when the trip ran (UX-13)', () => {
  const at = (iso: string): number => new Date(iso).getTime();
  const landing = (): void => { document.documentElement.innerHTML = page('index.html'); };

  it('before the first day: the countdown runs to the itinerary start, the line stays hidden', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-20T12:00:00'));
    landing();
    const start = applyDemoTripWhen(Date.now());
    expect(start).toBe('2026-02-22');
    initCountdown(start)();
    expect(document.getElementById('demo-countdown-wrap')!.hidden).toBe(false);
    expect(text(document.getElementById('cd-days'))).toBe('1');
    expect(document.getElementById('demo-trip-when')!.hidden).toBe(true);
  });

  it('during the trip: says it is under way, no countdown', () => {
    landing();
    applyDemoTripWhen(at('2026-03-23T20:00:00'));
    const line = document.getElementById('demo-trip-when')!;
    expect(line.hidden).toBe(false);
    expect(text(line)).toBe('This example trip is under way, from 22 February to 23 March 2026.');
  });

  it('after the trip (today, 12 Dec 2026): says when it ran, in both languages; the countdown block is hidden', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T10:00:00'));
    landing();
    initCountdown(applyDemoTripWhen(Date.now()))();
    expect(document.getElementById('demo-countdown-wrap')!.hidden).toBe(true);
    expect(text(document.getElementById('demo-trip-when'))).toBe('This example trip took place from 22 February to 23 March 2026.');
    setLocale('es');
    landing();
    applyDemoTripWhen(Date.now());
    expect(text(document.getElementById('demo-trip-when'))).toBe('Este viaje de ejemplo fue del 22 de febrero al 23 de marzo de 2026.');
  });

  it('a trip across new year writes both years', () => {
    landing();
    const itinerary = { a: { ...ITINERARY['tokyo']!, days: { '2026-12-30': ITINERARY['tokyo']!.days['2026-02-22']!, '2027-01-02': ITINERARY['tokyo']!.days['2026-02-22']! } } };
    applyDemoTripWhen(at('2027-06-01T10:00:00'), document, itinerary);
    expect(text(document.getElementById('demo-trip-when'))).toBe('This example trip took place from 30 December 2026 to 2 January 2027.');
  });
});
