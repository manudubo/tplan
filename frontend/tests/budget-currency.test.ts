// @vitest-environment node
// The budget's main currency is only PRE-FILLED from the country of the first stop; never forced, never guessed.
import { describe, expect, it } from 'vitest';
import { suggestedBudgetCurrency } from '@/modules/budgetCurrency';
import { currencyForCountryCode } from '@/data/countryCurrencies';
import { COUNTRIES } from '@/data/countries';
import { listCurrencies } from '@/modules/money';

const stops = (...countries: Array<string | null>) => countries.map((country) => ({ country }));

describe('currencyForCountryCode', () => {
  it('maps ISO codes, any case', () => {
    expect(currencyForCountryCode('JP')).toBe('JPY');
    expect(currencyForCountryCode('pt')).toBe('EUR');
    expect(currencyForCountryCode('US')).toBe('USD');
    expect(currencyForCountryCode('AR')).toBe('ARS');
    expect(currencyForCountryCode('CH')).toBe('CHF');
  });

  it('is null for unknown codes and for territories with no currency of their own', () => {
    expect(currencyForCountryCode('ZZ')).toBeNull();
    expect(currencyForCountryCode('AQ')).toBeNull();
    expect(currencyForCountryCode('')).toBeNull();
    expect(currencyForCountryCode(undefined)).toBeNull();
    expect(currencyForCountryCode('constructor')).toBeNull();
  });

  it('covers every listed country but the ones with no currency, with codes the picker offers', () => {
    const offered = new Set(listCurrencies('en').map((c) => c.code));
    const missing = COUNTRIES.filter((c) => currencyForCountryCode(c.code) === null).map((c) => c.code).sort();
    expect(missing).toEqual(['AQ', 'BV', 'HM', 'TF']);
    const unoffered = COUNTRIES.map((c) => currencyForCountryCode(c.code)).filter((x): x is string => x !== null && !offered.has(x));
    expect(unoffered).toEqual([]);
  });
});

describe('suggestedBudgetCurrency', () => {
  it('Japan keeps yen, by name in either language or by chosen code', () => {
    expect(suggestedBudgetCurrency({ destinations: stops('Japan') })).toBe('JPY');
    expect(suggestedBudgetCurrency({ destinations: stops('Japón') })).toBe('JPY');
    expect(suggestedBudgetCurrency({ countries: ['JP'], destinations: [] })).toBe('JPY');
  });

  it('a non-Japan trip: Portugal starts on euro, Argentina on pesos', () => {
    expect(suggestedBudgetCurrency({ destinations: stops('Portugal') })).toBe('EUR');
    expect(suggestedBudgetCurrency({ destinations: stops('Argentina') })).toBe('ARS');
  });

  it('several countries: the first stop decides', () => {
    expect(suggestedBudgetCurrency({ countries: ['JP', 'PT'], destinations: stops('Portugal', 'Japan') })).toBe('EUR');
    expect(suggestedBudgetCurrency({ destinations: stops('Japan', 'South Korea') })).toBe('JPY');
  });

  it('skips a stop with no usable country, falls back to the chosen countries, else guesses nothing', () => {
    expect(suggestedBudgetCurrency({ destinations: stops(null, '', 'Atlantis', 'Mexico') })).toBe('MXN');
    expect(suggestedBudgetCurrency({ countries: ['TH'], destinations: stops(null) })).toBe('THB');
    expect(suggestedBudgetCurrency({ destinations: stops('Atlantis') })).toBe('');
    expect(suggestedBudgetCurrency({ countries: ['AQ', 'ZZ'], destinations: [] })).toBe('');
    expect(suggestedBudgetCurrency({ destinations: [] })).toBe('');
  });

  it('suggests nothing the picker does not offer', () => {
    expect(suggestedBudgetCurrency({ destinations: stops('Portugal') }, new Set(['USD']))).toBe('');
    expect(suggestedBudgetCurrency({ destinations: stops('Portugal') }, new Set(['EUR']))).toBe('EUR');
  });
});
