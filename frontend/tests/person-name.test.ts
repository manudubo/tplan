// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { cleanPersonName } from '@/modules/personName';

describe('cleanPersonName', () => {
  it.each([
    ['Manu -', 'Manu'],
    ['Manu - ', 'Manu'],
    ['- Perez', 'Perez'],
    ['Manu - Perez', 'Manu - Perez'],
    ['  Ana   Maria  Lopez ', 'Ana Maria Lopez'],
    ['Jean-Luc', 'Jean-Luc'],
    ['Manu,', 'Manu'],
    ['-', ''],
    ['  ', ''],
  ])('%j becomes %j', (input, out) => {
    expect(cleanPersonName(input)).toBe(out);
  });

  it('is empty for a missing name', () => {
    expect(cleanPersonName(null)).toBe('');
    expect(cleanPersonName(undefined)).toBe('');
  });
});
