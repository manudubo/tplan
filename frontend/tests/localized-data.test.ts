// DS-13: data shown to the user follows the app's language and its Intl tags (en-GB / es-ES), never the browser's
// default or a fixed en-US.
import { describe, expect, it } from 'vitest';
import { dateLocale } from '@/i18n';
import { setLocale } from '@/i18n/locale';
import { formatDate } from '@/modules/utils';
import { searchCountries } from '@/modules/countries';
import { VECTOR_TILE_PROVIDER } from '@/data/tiles';

describe('dates and times use the app locale in English too', () => {
  it('dateLocale is the app tag, not undefined (the browser default)', () => {
    expect(dateLocale()).toBe('en-GB');
    setLocale('es');
    expect(dateLocale()).toBe('es-ES');
  });

  it('news dates read like the rest of the app (day first in English)', () => {
    expect(formatDate('2026-02-22')).toBe('22 Feb');
    setLocale('es');
    expect(formatDate('2026-02-22')).toBe('22 feb');
  });
});

describe('country picker order follows the language of the names shown', () => {
  it('Spanish: "Chequia" sorts among the "Ch" names, not after "Chipre" as Czechia does in English', () => {
    setLocale('es');
    const codes = searchCountries('ch', [], 10).map((c) => c.code);
    expect(codes.indexOf('CZ')).toBeLessThan(codes.indexOf('CL'));
    expect(codes.indexOf('CY')).toBeGreaterThan(codes.indexOf('CN'));
  });
});

describe('map attribution has no untranslated sentence', () => {
  it('the vector provider uses the same notice as the raster one', () => {
    expect(VECTOR_TILE_PROVIDER.attribution).not.toContain('Data from');
    expect(VECTOR_TILE_PROVIDER.attribution).toContain('OpenStreetMap</a> contributors');
  });
});
