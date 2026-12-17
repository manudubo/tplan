// The landing page and the demo city pages in Spanish (I18N-01 step 4, the rest), and the same pieces in English, which must read
// exactly as before. City and hotel names are never translated; place names and notes follow the language since P-01
// (data/demoText.ts, tests/demo-text-i18n.test.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { initI18n } from '@/i18n';
import { setLocale } from '@/i18n/locale';
import { ITINERARY } from '@/data/itinerary';
import { createHotelPopup, createPopupContent } from '@/modules/map';
import { applyDemoDates } from '@/modules/demoTripDates';
import { applyDemoTripName, demoCityDates, demoDayLabel, demoTripName, demoTripYear } from '@/modules/demoLabels';
import { buildDemoEntries } from '@/modules/search';
import { initWidgets } from '@/modules/widgets';

const text = (el: Element | null | undefined): string => (el?.textContent ?? '').trim();
const page = (name: string): string => {
  const html = readFileSync(resolve(__dirname, '..', name), 'utf8');
  return html.slice(html.indexOf('<head>'), html.indexOf('</html>'));
};
const CITIES = ['tokyo', 'nagoya', 'takayama', 'kyoto', 'osaka', 'naoshima', 'hakone', 'tokyo2'];

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.lang = 'en';
  vi.unstubAllGlobals();
});

describe('index.html', () => {
  it('in Spanish: hero, demo, countdown, overview and city cards', () => {
    setLocale('es');
    document.documentElement.innerHTML = page('index.html');
    applyDemoDates(); // main.ts: the city cards' dates come from the itinerary (UX-13), no longer from the catalog
    initI18n();
    expect(document.documentElement.lang).toBe('es');
    expect(document.title).toBe('TPlan');
    expect(document.querySelector('meta[name="description"]')?.getAttribute('content')).toContain('Planificá');
    expect(text(document.querySelector('.landing-title'))).toBe('Tu próximo viaje, perfectamente planificado.');
    expect(text(document.getElementById('landing-signup-btn'))).toBe('Crear cuenta');
    expect(text(document.getElementById('landing-login-btn'))).toBe('Iniciar sesión');
    expect(text(document.getElementById('landing-demo-link'))).toBe('Ver un itinerario de ejemplo');
    expect(text(document.querySelector('.demo-section-title'))).toBe('Viaje de ejemplo: Japan 2026');
    expect(document.getElementById('demo')?.getAttribute('aria-label')).toBe('Viaje de ejemplo: Japan 2026');
    expect(text(document.getElementById('demo-countdown-title'))).toBe('Hasta el viaje');
    expect([...document.querySelectorAll('.countdown-label')].map(text)).toEqual(['días', 'horas', 'min']);
    expect(document.getElementById('map')?.getAttribute('aria-label')).toBe('Mapa del viaje Japan 2026');
    expect(text(document.getElementById('overview-cities-title'))).toBe('Ciudades');
    const cards = [...document.querySelectorAll('#overview-cities small')].map(text);
    expect(cards[0]).toBe('22 feb – 1 mar');
    expect(cards[1]).toBe('2–3 mar');
    expect(text(document.querySelector('.city-card strong .sr-only'))).toBe('(regreso)');
    expect(text(document.querySelectorAll('#overview-cities strong')[0])).toBe('Tokyo');
  });

  it('in English: the HTML fallback text is what the catalog says', () => {
    document.documentElement.innerHTML = page('index.html');
    const before = document.body.innerHTML;
    initI18n();
    document.querySelectorAll('.language-switch').forEach((el) => el.remove()); // the footer selectors (language, theme) are added on purpose (language-switch.test.ts, theme-switch.test.ts)
    expect(document.body.innerHTML).toBe(before);
  });
});

describe('city pages', () => {
  it.each(CITIES)('%s in Spanish: description, dates, labels and legend', (key) => {
    setLocale('es');
    document.documentElement.innerHTML = page(`${key}.html`);
    applyDemoDates(); // main.ts: the date line comes from the itinerary (UX-13), no longer from the catalog
    initI18n();
    expect(document.documentElement.lang).toBe('es');
    expect(document.querySelector('meta[name="description"]')?.getAttribute('content')).toMatch(/^Itinerario de /);
    expect(text(document.querySelector('.header p'))).toMatch(/ 2026 · \d días$/);
    expect(text(document.querySelector('.legend h2'))).toBe('Actividades');
    expect(document.getElementById('hotel-btn')?.getAttribute('title')).toBe('Ir al hotel');
    expect(document.getElementById('map')?.getAttribute('aria-label')).toMatch(/^Mapa de /);
  });

  it.each(CITIES)('%s in English is unchanged by initI18n', (key) => {
    document.documentElement.innerHTML = page(`${key}.html`);
    const before = document.documentElement.innerHTML;
    initI18n();
    document.querySelectorAll('.language-switch').forEach((el) => el.remove()); // the footer selectors (language, theme) are added on purpose (language-switch.test.ts, theme-switch.test.ts)
    expect(document.documentElement.innerHTML).toBe(before);
  });
});

describe('demo labels, map popups and search entries', () => {
  const day = ITINERARY['tokyo']!.days['2026-02-22']!;
  const activity = { name: 'Ginza', coords: [35.67, 139.76] as [number, number], notes: null, optional: 'A' };

  it('English keeps the labels of the data', () => {
    expect(demoDayLabel('2026-02-22', day.label)).toBe('Sun 22');
    expect(demoCityDates(ITINERARY['tokyo']!)).toBe('22 Feb – 1 Mar 2026');
    const popup = createPopupContent(activity, day, 'https://maps.example/x');
    expect(popup).toContain('Option A');
    expect(popup).toContain('View on Maps');
    expect(popup).toContain('Directions');
    expect(createHotelPopup({ name: 'Hotel X', coords: [35, 139] }, null)).toContain('Accommodation');
    const hotel = buildDemoEntries().find((e) => e.type === 'hotel');
    expect(hotel?.subtitle).toBe('Hotel in Tokyo');
  });

  it('Spanish builds the date labels with Intl and translates the interface around the data', () => {
    setLocale('es');
    expect(demoDayLabel('2026-02-22', day.label)).toBe('Dom 22');
    expect(demoCityDates(ITINERARY['tokyo']!)).toBe('22 feb – 1 mar 2026');
    expect(demoCityDates(ITINERARY['nagoya']!)).toBe('2–3 mar 2026');
    const popup = createPopupContent(activity, day, 'https://maps.example/x', demoDayLabel('2026-02-22', day.label));
    expect(popup).toContain('Opción A');
    expect(popup).toContain('Ver en Maps');
    expect(popup).toContain('Cómo llegar');
    expect(popup).toContain('Ginza'); // data
    expect(createHotelPopup({ name: 'Hotel X', coords: [35, 139] }, null)).toContain('Alojamiento');
    const entries = buildDemoEntries();
    expect(entries.find((e) => e.type === 'hotel')?.subtitle).toBe('Hotel en Tokyo');
    expect(entries.find((e) => e.type === 'day')?.title).toBe('Dom 22 - Tokyo');
  });
});

describe('demo dates and year come from the itinerary keys, in every language (DS-13)', () => {
  it('English builds the labels from the ISO keys too, not from the hand-written text of the data', () => {
    const stale = { ...ITINERARY['nagoya']!, dates: '1 Jan 1999' };
    expect(demoCityDates(stale)).toBe('2–3 Mar 2026');
    expect(demoDayLabel('2026-03-02', 'Sat 99')).toBe('Mon 2');
    expect(demoDayLabel('not-a-date', 'Free day')).toBe('Free day');
  });

  it('one demo year, from the itinerary; the trip name follows the language', () => {
    expect(demoTripYear()).toBe(2026);
    expect(demoTripName()).toBe('Japan 2026');
    setLocale('es');
    expect(demoTripName()).toBe('Japón 2026');
    document.documentElement.innerHTML = page('index.html');
    applyDemoTripName();
    initI18n();
    expect(text(document.querySelector('.demo-section-title'))).toBe('Viaje de ejemplo: Japón 2026');
    expect(document.getElementById('map')?.getAttribute('aria-label')).toBe('Mapa del viaje Japón 2026');
  });

  it('English landing reads as before once the name is applied', () => {
    document.documentElement.innerHTML = page('index.html');
    const before = document.getElementById('demo')!.outerHTML;
    applyDemoTripName();
    expect(document.getElementById('demo')!.outerHTML).toBe(before);
  });
});

describe('widgets', () => {
  function mountWidgets(): void {
    vi.stubGlobal('IntersectionObserver', class { observe(): void {} disconnect(): void {} });
    document.body.innerHTML = '<div class="page-card"></div>';
    initWidgets('tokyo');
  }

  it('English section is unchanged', () => {
    mountWidgets();
    const section = document.querySelector('.widgets-section')!;
    expect(section.getAttribute('aria-label')).toBe('Local information for Tokyo');
    expect(text(section.querySelector('.widgets-title'))).toBe('Local Information: Tokyo');
    expect([...section.querySelectorAll('h4')].map(text)).toEqual(['Weather & Forecast', 'News', 'Events']);
    expect(text(section.querySelector('#widget-weather .sr-only'))).toBe('Loading weather...');
  });

  it('Spanish section speaks Spanish and keeps the city as data', () => {
    setLocale('es');
    mountWidgets();
    const section = document.querySelector('.widgets-section')!;
    expect(section.getAttribute('aria-label')).toBe('Información local de Tokyo');
    expect(text(section.querySelector('.widgets-title'))).toBe('Información local: Tokyo');
    expect([...section.querySelectorAll('h4')].map(text)).toEqual(['Clima y pronóstico', 'Noticias', 'Eventos']);
    expect(text(section.querySelector('#widget-events .sr-only'))).toBe('Cargando eventos...');
  });
});
