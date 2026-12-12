// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  convertMinor,
  currencyExponent,
  formatMoney,
  formatPermille,
  formatRate,
  listCurrencies,
  minorToDecimalString,
  parseAmount,
  parseRate,
  sharesPermille,
} from '@/modules/money';
import { currenciesNeedingRate, standing, summarize, type BudgetExpense } from '@/modules/budgetSummary';

describe('currency exponent (ISO 4217 minor units, from the runtime ICU data)', () => {
  it.each([['JPY', 0], ['USD', 2], ['EUR', 2], ['KWD', 3], ['BHD', 3], ['KRW', 0], ['CLP', 0]])('%s has %i decimals', (c, n) => {
    expect(currencyExponent(c as string)).toBe(n);
  });
});

describe('parseAmount', () => {
  it.each([
    ['1500', 'JPY', 'en', 1500],
    ['1,500', 'JPY', 'en', 1500],
    ['12.50', 'USD', 'en', 1250],
    ['12.5', 'USD', 'en', 1250],
    ['12', 'USD', 'en', 1200],
    ['0.05', 'USD', 'en', 5],
    ['1,234,567.89', 'USD', 'en', 123456789],
    ['12,50', 'EUR', 'es', 1250],
    ['1.234,56', 'EUR', 'es', 123456],
    ['1.234,56', 'EUR', 'de', 123456],
    ['1.234', 'KWD', 'en', 1234],
    ['  7  ', 'JPY', 'en', 7],
    ['0', 'USD', 'en', 0],
    ['10000000000.00', 'USD', 'en', 1_000_000_000_000],
  ])('%s %s (%s) -> %i', (text, cur, loc, minor) => {
    expect(parseAmount(text as string, cur as string, loc as string)).toEqual({ ok: true, value: minor });
  });

  it('keeps 12-digit values exact (a float parse would drift)', () => {
    expect(parseAmount('9999999999.99', 'USD', 'en')).toEqual({ ok: true, value: 999999999999 });
  });

  it.each([
    ['', 'USD', 'en', 'empty'],
    ['   ', 'USD', 'en', 'empty'],
    ['abc', 'USD', 'en', 'invalid'],
    ['.5', 'USD', 'en', 'invalid'], // a leading zero is required: "0.5"
    ['1e3', 'USD', 'en', 'invalid'],
    ['-5', 'USD', 'en', 'invalid'],
    ['+5', 'USD', 'en', 'invalid'],
    ['NaN', 'USD', 'en', 'invalid'],
    ['Infinity', 'USD', 'en', 'invalid'],
    ['0x10', 'USD', 'en', 'invalid'],
    ['1 2', 'USD', 'en', 'invalid'],
    ['12,5', 'USD', 'en', 'invalid'], // would be 125 if the group separator were just dropped
    ['1,23', 'USD', 'en', 'invalid'],
    ['1.2.3', 'USD', 'en', 'invalid'],
    ['12.5', 'EUR', 'es', 'invalid'], // ambiguous with a thousands separator in Spanish
    ['12.505', 'USD', 'en', 'too_many_decimals'],
    ['1.5', 'JPY', 'en', 'too_many_decimals'],
    ['1.2345', 'KWD', 'en', 'too_many_decimals'],
    ['10000000000.01', 'USD', 'en', 'too_large'],
  ])('rejects %j %s (%s): %s', (text, cur, loc, reason) => {
    expect(parseAmount(text as string, cur as string, loc as string)).toEqual({ ok: false, reason });
  });
});

describe('parseRate / formatRate', () => {
  it.each([
    ['0.0066', 'en', 660000],
    ['0,0066', 'es', 660000],
    ['150', 'en', 15_000_000_000],
    ['0.00000001', 'en', 1],
    ['1234.56789012', 'en', 123_456_789_012],
    ['0.0061', 'en', 610000],
  ])('%s (%s) -> %i', (text, loc, e8) => {
    expect(parseRate(text as string, loc as string)).toEqual({ ok: true, value: e8 });
  });

  it.each([
    ['', 'empty'],
    ['0', 'not_positive'],
    ['0.00000000', 'not_positive'],
    ['0.000000001', 'too_many_decimals'],
    ['abc', 'invalid'],
    ['-1', 'invalid'],
    ['10000000.00000001', 'too_large'],
  ])('rejects %j: %s', (text, reason) => {
    expect(parseRate(text as string, 'en')).toEqual({ ok: false, reason });
  });

  it('formats without trailing zeros, with the locale separator, and round-trips', () => {
    expect(formatRate(660000, 'en')).toBe('0.0066');
    expect(formatRate(660000, 'es')).toBe('0,0066');
    expect(formatRate(15_000_000_000, 'en')).toBe('150');
    expect(formatRate(1, 'en')).toBe('0.00000001');
    for (const e8 of [1, 660000, 15_000_000_000, 123_456_789_012]) {
      expect(parseRate(formatRate(e8, 'es'), 'es')).toEqual({ ok: true, value: e8 });
    }
  });
});

describe('formatting through Intl with an injected locale', () => {
  it('uses the currency exponent and the locale', () => {
    expect(formatMoney(1500, 'JPY', 'en')).toBe('¥1,500');
    expect(formatMoney(1250, 'USD', 'en')).toBe('$12.50');
    expect(formatMoney(1234, 'KWD', 'en').replace(/\s/g, ' ')).toBe('KWD 1.234');
    expect(formatMoney(123456, 'EUR', 'es').replace(/\s/g, ' ')).toBe('1234,56 €');
    expect(formatMoney(5, 'USD', 'en')).toBe('$0.05');
    expect(formatMoney(0, 'JPY', 'en')).toBe('¥0');
  });
  it('is exact for the largest amount (no float)', () => {
    expect(formatMoney(1_000_000_000_000, 'USD', 'en')).toBe('$10,000,000,000.00');
    expect(formatMoney(999_999_999_999n, 'USD', 'en')).toBe('$9,999,999,999.99');
  });
  it('keeps the sign of a negative amount', () => {
    expect(formatMoney(-1250n, 'USD', 'en')).toBe('-$12.50');
  });
  it('minorToDecimalString pads and signs', () => {
    expect(minorToDecimalString(5, 2)).toBe('0.05');
    expect(minorToDecimalString(1500, 0)).toBe('1500');
    expect(minorToDecimalString(-1005n, 3)).toBe('-1.005');
  });
  it('formats per-mille as a percent with at most one decimal', () => {
    expect(formatPermille(333, 'en')).toBe('33.3%');
    expect(formatPermille(500, 'en')).toBe('50%');
    expect(formatPermille(1000, 'en')).toBe('100%');
    expect(formatPermille(0, 'en')).toBe('0%');
  });
});

describe('convertMinor (integer, half up)', () => {
  it('JPY 1,500 to USD at 0.0066 = $9.90', () => {
    expect(convertMinor(1500, 'JPY', 660000, 'USD')).toBe(990n);
  });
  it('USD 12.50 to JPY at 150 = 1,875 yen (zero-exponent base)', () => {
    expect(convertMinor(1250, 'USD', 15_000_000_000, 'JPY')).toBe(1875n);
  });
  it('rounds an exact half up: 1 JPY at 0.005 USD = 0.5 cent -> 1 cent', () => {
    expect(convertMinor(1, 'JPY', 500000, 'USD')).toBe(1n);
  });
  it('rounds just below a half down: 1 JPY at 0.0049999 = 0.49999 cent -> 0', () => {
    expect(convertMinor(1, 'JPY', 499990, 'USD')).toBe(0n);
  });
  it('rounds just above a half up', () => {
    expect(convertMinor(1, 'JPY', 500010, 'USD')).toBe(1n);
  });
  it('handles a rate with 8 decimals', () => {
    // 1,000,000 JPY at 0.00654321 USD = 6,543.21 USD
    expect(convertMinor(1_000_000, 'JPY', 654321, 'USD')).toBe(654321n);
    // 12.345678 million minor KWD-units at 3.26531234 per KWD into USD: 12345678 * 326531234 * 100 / (1000 * 1e8)
    expect(convertMinor(12_345_678, 'KWD', 326_531_234, 'USD')).toBe(4_031_249n);
  });
  it('handles three-exponent currencies on both sides', () => {
    // 1.000 KWD at 1.225 BHD per KWD = 1.225 BHD
    expect(convertMinor(1000, 'KWD', 122_500_000, 'BHD')).toBe(1225n);
  });
  it('zero stays zero; an identity rate keeps the amount', () => {
    expect(convertMinor(0, 'JPY', 660000, 'USD')).toBe(0n);
    expect(convertMinor(777, 'USD', 100_000_000, 'EUR')).toBe(777n);
  });
  it('is exact at the maximum amount and maximum rate (the product is far beyond 2^53)', () => {
    const r = convertMinor(1_000_000_000_000, 'JPY', 1_000_000_000_000_000, 'USD');
    expect(r).toBe(1_000_000_000_000n * 10_000_000n * 100n);
  });
});

describe('sharesPermille (largest remainder)', () => {
  it('three equal shares of 100 add up to exactly 1000', () => {
    const s = sharesPermille([100, 100, 100]);
    expect(s).toEqual([334, 333, 333]);
    expect(s.reduce((a, b) => a + b, 0)).toBe(1000);
  });
  it('is proportional', () => {
    expect(sharesPermille([1, 1])).toEqual([500, 500]);
    expect(sharesPermille([3, 1])).toEqual([750, 250]);
  });
  it('all zero or empty gives zeros', () => {
    expect(sharesPermille([0, 0, 0])).toEqual([0, 0, 0]);
    expect(sharesPermille([])).toEqual([]);
  });
  it('one non-zero entry takes everything', () => {
    expect(sharesPermille([0, 5, 0])).toEqual([0, 1000, 0]);
  });
  it('always sums to 1000 over many random splits and stays within 1 per-mille of the true share', () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let n = 0; n < 500; n++) {
      const values = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => Math.floor(rnd() * 100000));
      const total = values.reduce((a, b) => a + b, 0);
      const s = sharesPermille(values);
      if (total === 0) { expect(s.every((x) => x === 0)).toBe(true); continue; }
      expect(s.reduce((a, b) => a + b, 0)).toBe(1000);
      values.forEach((v, i) => expect(Math.abs(s[i]! - (v * 1000) / total)).toBeLessThan(1));
    }
  });
  it('handles bigint values beyond 2^53', () => {
    const big = 10n ** 20n;
    expect(sharesPermille([big, big, big, big])).toEqual([250, 250, 250, 250]);
  });
});

const ex = (id: number, over: Partial<BudgetExpense>): BudgetExpense => ({
  id, kind: 'actual', category: 'food', description: 'x', amount_minor: 100, currency: 'USD', paid_on: null, ...over,
});

describe('summarize (totals, per category, planned versus actual)', () => {
  const rates = [{ currency: 'JPY', rate_e8: 660000, as_of: '2026-03-01' }];

  it('sums the rounded lines (not a rounded sum) and keeps same-currency lines untouched', () => {
    // Each 1 JPY = 0.66 cent -> 1 cent per line; three lines -> 3 cents. A rounded sum would give 2.
    const s = summarize('USD', [
      ex(1, { currency: 'JPY', amount_minor: 1 }),
      ex(2, { currency: 'JPY', amount_minor: 1 }),
      ex(3, { currency: 'JPY', amount_minor: 1 }),
      ex(4, { currency: 'USD', amount_minor: 1250 }),
    ], rates);
    expect(s.actual).toBe(3n + 1250n);
    expect([...s.converted.values()]).toEqual([1n, 1n, 1n, 1250n]);
  });

  it('splits planned from actual and by category; the difference is actual minus planned', () => {
    const s = summarize('USD', [
      ex(1, { kind: 'planned', category: 'lodging', amount_minor: 50000 }),
      ex(2, { kind: 'actual', category: 'lodging', amount_minor: 52000 }),
      ex(3, { kind: 'planned', category: 'food', amount_minor: 10000 }),
      ex(4, { kind: 'actual', category: 'food', amount_minor: 8000 }),
      ex(5, { kind: 'actual', category: 'leisure', amount_minor: 1000 }),
    ], []);
    expect(s.planned).toBe(60000n);
    expect(s.actual).toBe(61000n);
    expect(s.difference).toBe(1000n);
    expect(standing(s.difference)).toBe('over');
    const food = s.byCategory.find((c) => c.category === 'food')!;
    expect([food.planned, food.actual]).toEqual([10000n, 8000n]);
    expect(s.byCategory.map((c) => c.category)).toEqual(['lodging', 'transport', 'food', 'leisure', 'other']);
    expect(s.byCategory.reduce((a, c) => a + c.actual, 0n)).toBe(s.actual);
  });

  it('under budget and on budget', () => {
    expect(standing(-1n)).toBe('under');
    expect(standing(0n)).toBe('on');
    const s = summarize('USD', [], []);
    expect([s.planned, s.actual, s.difference]).toEqual([0n, 0n, 0n]);
    expect(s.uncounted).toEqual([]);
  });

  it('leaves out an expense with no rate, never guesses one, and reports it by currency', () => {
    const s = summarize('USD', [
      ex(1, { currency: 'JPY', amount_minor: 1500 }),
      ex(2, { currency: 'EUR', amount_minor: 900 }),
      ex(3, { currency: 'EUR', amount_minor: 100, kind: 'planned' }),
      ex(4, { currency: 'USD', amount_minor: 100 }),
    ], rates);
    expect(s.actual).toBe(990n + 100n);
    expect(s.planned).toBe(0n);
    expect(s.converted.get(2)).toBeNull();
    expect(s.uncounted).toEqual([{ currency: 'EUR', count: 2 }]);
  });

  it('lists the currencies that still need a rate', () => {
    const expenses = [ex(1, { currency: 'JPY' }), ex(2, { currency: 'EUR' }), ex(3, { currency: 'USD' }), ex(4, { currency: 'EUR' })];
    expect(currenciesNeedingRate('USD', expenses, rates)).toEqual(['EUR']);
    expect(currenciesNeedingRate('USD', expenses, [])).toEqual(['EUR', 'JPY']);
  });

  it('a base without decimals works (JPY total from USD lines)', () => {
    const s = summarize('JPY', [ex(1, { currency: 'USD', amount_minor: 1250 })], [{ currency: 'USD', rate_e8: 15_000_000_000, as_of: '2026-03-01' }]);
    expect(s.actual).toBe(1875n);
  });
});

describe('listCurrencies', () => {
  it('names currencies in English by default, whatever the page locale is', () => {
    const list = listCurrencies();
    expect(list.find((c) => c.code === 'USD')!.name).toBe('US Dollar');
    expect(list.find((c) => c.code === 'JPY')!.name).toBe('Japanese Yen');
    // a Spanish locale is only used when asked for, so a caller that wants English labels passes nothing or 'en'
    expect(listCurrencies('es').find((c) => c.code === 'USD')!.name).not.toBe('US Dollar');
  });

  it('is sorted by name, leaves out codes the app does not offer, and has one entry per code', () => {
    const list = listCurrencies('en');
    const names = list.map((c) => c.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'en')));
    expect(list.some((c) => c.code === 'XDR')).toBe(false);
    expect(new Set(list.map((c) => c.code)).size).toBe(list.length);
  });
});
