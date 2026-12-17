import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import '@/i18n/areas/mapText';
import '@/i18n/areas/site';
import { ITINERARY } from '@/data/itinerary';
import { demoText } from '@/modules/demoCity';
import { applyCityDeepLink, renderCityShell } from '@/modules/cityPage';

/**
 * City pages (CLS 0.3 -> 0.05): the day buttons are in the HTML, the activity list is drawn without Leaflet, and the
 * head carries the hints that start the map and the fonts early.
 */
const root = resolve(__dirname, '..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');
const cities = ['tokyo', 'nagoya', 'takayama', 'kyoto', 'osaka', 'naoshima', 'hakone', 'tokyo2'];

describe.each(cities)('%s.html', (city) => {
  const html = read(`${city}.html`);
  const doc = new DOMParser().parseFromString(html, 'text/html');

  it('ships one day button per itinerary day, in order, with the data label', () => {
    const buttons = [...doc.querySelectorAll<HTMLElement>('#day-selector .day-btn')];
    const days = Object.entries(ITINERARY[city]!.days);
    expect(buttons.map((b) => b.dataset['day'])).toEqual(days.map(([k]) => k));
    expect(buttons.map((b) => b.textContent)).toEqual(days.map(([, d]) => d.label));
    expect(buttons.every((b) => b.getAttribute('role') === 'tab' && b.getAttribute('aria-selected') === 'false')).toBe(true);
  });

  it('offers a way back to the whole-trip demo without the browser back button', () => {
    const back = doc.querySelector<HTMLAnchorElement>('header.header a.city-back');
    expect(back?.getAttribute('href')).toBe('index.html?home#demo');
    expect(back?.dataset['i18n']).toBe('city.backToTrip');
  });

  it('labels the map as a group and describes it with the help text', () => {
    const map = doc.getElementById('map')!;
    expect(map.getAttribute('role')).toBe('group');
    expect(doc.getElementById(map.getAttribute('aria-describedby')!)).not.toBeNull();
  });

  it('preconnects to the weather API and the tile server, and never preloads a tile', () => {
    expect(html).toContain('<link rel="preconnect" href="https://api.open-meteo.com" crossorigin>');
    expect(html).toContain('<link rel="preconnect" href="https://tile.openstreetmap.org">');
    expect(html).not.toMatch(/rel="(preload|prefetch|modulepreload)"[^>]*tile\.openstreetmap/);
    expect(html).toMatch(/rel="preload" as="font" type="font\/woff2"[^>]*inter-latin-400[^>]*crossorigin/);
    expect(html).toMatch(/rel="preload" as="font" type="font\/woff2"[^>]*inter-latin-600[^>]*crossorigin/);
  });

  it('starts the map code early without changing the entry script the area test follows', () => {
    expect(html).toMatch(/<script type="module" src="\/src\/main\.ts"><\/script>\s*<script type="module" async src="\/src\/modules\/mapEarly\.ts">/);
  });
});

describe('renderCityShell', () => {
  beforeEach(() => {
    document.body.innerHTML = `<div class="legend"><div id="legend-grid"></div><div id="hotel-info"></div></div>
      <div id="day-selector"></div>`;
  });

  it('draws buttons, list and hotel without Leaflet, and is idempotent', () => {
    const shell = renderCityShell('kyoto')!;
    const days = Object.keys(ITINERARY['kyoto']!.days);
    expect(document.querySelectorAll('.day-btn')).toHaveLength(days.length);
    expect(document.querySelectorAll('.day-group')).toHaveLength(days.length);
    expect(document.querySelector('.legend')!.firstElementChild!.id).toBe('hotel-info');
    expect(renderCityShell('kyoto')).toBe(shell);
    expect(document.querySelectorAll('.day-btn')).toHaveLength(days.length);
  });

  it('gives each action a visible word and an accessible name that starts with it', () => {
    renderCityShell('kyoto');
    const link = document.querySelector<HTMLAnchorElement>('.legend-action-btn:not(.directions)')!;
    expect(link.querySelector('.legend-action-label')!.textContent).toBe('Map');
    expect(link.getAttribute('aria-label')).toMatch(/^Map – /);
    expect(link.querySelector('svg')).not.toBeNull();
  });

  it('gives every stop either its buttons or a worded "No location" / "Area only", never an unfinished row', () => {
    renderCityShell('tokyo');
    const rows = [...document.querySelectorAll<HTMLElement>('.legend-item')];
    expect(rows.length).toBeGreaterThan(10);
    for (const row of rows) {
      const hasActions = row.querySelector('.legend-actions') !== null;
      const note = row.querySelector('.legend-nolocation');
      expect(hasActions !== (note !== null)).toBe(true);
      if (note) expect(['No location', 'Area only']).toContain(note.textContent);
    }
    expect(document.querySelectorAll('.legend-nolocation').length).toBeGreaterThan(0);
  });

  it('filters the list by day on click and tells the map through onDayChange', () => {
    const shell = renderCityShell('kyoto')!;
    const seen: Array<string | null> = [];
    shell.onDayChange((d) => seen.push(d));
    const [first, second] = [...document.querySelectorAll<HTMLElement>('.day-btn')];
    first!.click();
    expect(shell.activeDay()).toBe(first!.dataset['day']);
    expect(first!.getAttribute('aria-selected')).toBe('true');
    const shown = [...document.querySelectorAll<HTMLElement>('.day-group')].filter((g) => g.style.display === 'block');
    expect(shown).toHaveLength(1);
    second!.click();
    second!.click();
    expect(shell.activeDay()).toBeNull();
    expect(seen).toEqual([first!.dataset['day'], second!.dataset['day'], null]);
  });

  it('applies a ?day=&activity= deep link without any map: day selected, row highlighted', () => {
    const shell = renderCityShell('kyoto')!;
    const [dayKey, day] = Object.entries(ITINERARY['kyoto']!.days)[1]!;
    const name = day.activities[0]!.name;
    document.querySelector('.legend-item')!.scrollIntoView = () => undefined;
    HTMLElement.prototype.scrollIntoView = () => undefined;
    expect(applyCityDeepLink(shell, `?day=${dayKey}&activity=${encodeURIComponent(name)}`)).toBe(true);
    expect(shell.activeDay()).toBe(dayKey);
    const row = document.querySelector(`#day-${dayKey} .legend-item.is-focused`);
    // The link carries the stable key; the row shows the name in the app's language (P-01).
    expect(row?.textContent).toContain(demoText(name));
  });

  it('ignores a link without a day and an activity', () => {
    const shell = renderCityShell('kyoto')!;
    expect(applyCityDeepLink(shell, '?day=2026-03-09')).toBe(false);
    expect(shell.activeDay()).toBeNull();
  });
});
