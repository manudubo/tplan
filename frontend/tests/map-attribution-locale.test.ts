import { afterEach, describe, expect, it } from 'vitest';
import { createBaseMap, destroyMap, tileAttribution } from '@/modules/baseMap';
import { setLocale } from '@/i18n';

// P-05 (production, 2026-12-17): the map's credit stayed "© OpenStreetMap contributors" with the app in Spanish.
// The words follow the app's language; the © and the link to the OSM copyright page are what the licence asks for
// and never change.

const LINK = '<a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

describe('map attribution in the app language', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
  });

  it('English: "© OpenStreetMap contributors" with the copyright link', () => {
    setLocale('en');
    expect(tileAttribution()).toBe(`&copy; ${LINK} contributors`);
  });

  it('Spanish: "© colaboradores de OpenStreetMap" with the same link', () => {
    setLocale('es');
    expect(tileAttribution()).toBe(`&copy; colaboradores de ${LINK}`);
  });

  it('the control on a real map shows the Spanish credit and keeps the OSM link', () => {
    setLocale('es');
    const el = document.createElement('div');
    document.body.appendChild(el);
    const { map } = createBaseMap(el, [35, 135], 10);
    const control = el.querySelector('.leaflet-control-attribution')!;
    expect(control.textContent).toContain('colaboradores de OpenStreetMap');
    expect(control.textContent).not.toContain('contributors');
    expect(control.querySelector('a[href="https://www.openstreetmap.org/copyright"]')!.textContent).toBe('OpenStreetMap');
    destroyMap(map);
  });

  it('the same credit when the map opens without tiles (saved trip offline)', () => {
    setLocale('es');
    const el = document.createElement('div');
    document.body.appendChild(el);
    const { map } = createBaseMap(el, [35, 135], 10, {}, { tiles: false });
    expect(el.querySelector('.leaflet-control-attribution')!.textContent).toContain('colaboradores de OpenStreetMap');
    destroyMap(map);
  });
});
