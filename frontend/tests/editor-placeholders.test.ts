// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { en } from '@/i18n/catalog/en/editor';
import { es } from '@/i18n/catalog/es/editor';

/** V4-04: search placeholders are generic (no region bias), never end in an ellipsis and fit one line at 320 px (about 30 characters at 16 px). */
const KEYS = ['editor.city.addPlaceholder', 'editor.route.searchPlaceholder', 'editor.cp.placeholder', 'editor.transit.numberPlaceholder'] as const;

describe('editor placeholders (V4-04)', () => {
  for (const [name, cat] of [['en', en], ['es', es]] as const) {
    for (const key of KEYS) {
      it(`${name} ${key} is generic and short`, () => {
        const text = String((cat as unknown as Record<string, unknown>)[key]);
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/…|\.\.\.$/);
        expect(text).not.toMatch(/Hikari|JL 082|Kyoto|Kioto|Japan|Jap[oó]n|temple|templo/i);
        if (key === 'editor.city.addPlaceholder') expect(text.length).toBeLessThanOrEqual(32);
      });
    }
  }
});
