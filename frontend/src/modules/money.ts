/**
 * Money maths for the trip budget (BUDGET-01, docs/design/BUDGET-CURRENCY.md section 5).
 *
 * Rules, all pinned by tests/money.test.ts:
 *  - An amount is an integer in the currency's minor unit (JPY 1500 = 1500, USD 12.50 = 1250). A float never
 *    carries money; floating point appears only in chart geometry.
 *  - Text is parsed as a decimal string, never through parseFloat. More decimals than the currency allows is an
 *    error, not a silent round.
 *  - A rate is an integer scaled by 1e8: base-currency units per ONE major unit of the foreign currency.
 *  - Conversion is exact BigInt arithmetic, rounded half up (amounts are never negative), one line at a time.
 *    Totals are the sum of the rounded lines, so the lines on screen always add up to the total shown.
 *  - Shares are whole per-mille values that add up to exactly 1000 (largest remainder).
 *  - The locale is always a parameter (never read from the page here), so tests and callers decide.
 */

import { intlLocale, locale as activeLocale } from '@/i18n';

export const RATE_SCALE = 100_000_000n;
export const RATE_DECIMALS = 8;
/** Mirrors the backend: 1e12 minor units, rate times 1e8 at most 1e15. */
export const MAX_AMOUNT_MINOR = 1_000_000_000_000;
export const MAX_RATE_E8 = 1_000_000_000_000_000;

export type Money = number | bigint;

/**
 * BCP 47 tag for the numbers the person types and reads: the interface language's when Spanish, otherwise the
 * browser's if the runtime knows it. Callers pass it on as the `locale` argument of the functions below.
 */
export function moneyLocale(): string {
  if (activeLocale() === 'es') return intlLocale();
  const tag = typeof navigator !== 'undefined' ? navigator.language : 'en';
  try {
    return Intl.NumberFormat.supportedLocalesOf([tag]).length > 0 ? tag : 'en';
  } catch {
    return 'en';
  }
}

const exponentCache = new Map<string, number>();

/** Decimal places of a currency's minor unit (JPY 0, USD 2, KWD 3), from the runtime's ISO 4217 data. */
export function currencyExponent(currency: string): number {
  const hit = exponentCache.get(currency);
  if (hit !== undefined) return hit;
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  exponentCache.set(currency, digits);
  return digits;
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export type ParseFailure = 'empty' | 'invalid' | 'too_many_decimals' | 'too_large' | 'not_positive';
export type Parsed = { ok: true; value: number } | { ok: false; reason: ParseFailure };

interface Separators {
  decimal: string;
  group: string;
}

function separatorsFor(locale: string): Separators {
  const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5);
  return {
    decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.',
    group: parts.find((p) => p.type === 'group')?.value ?? ',',
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Space, no-break space and narrow no-break space all read as the same group separator. */
const normaliseSpaces = (s: string) => s.replace(/[  ]/g, ' ');

/**
 * Split a typed number into its integer digits and fraction digits using the locale's separators. A group
 * separator is accepted only in the right places (groups of three), so "12,5" typed in English is rejected
 * instead of silently becoming 125. A bare "." is also taken as the decimal point in locales whose decimal is
 * a comma and whose group is not a period, since that is what a numeric keypad types.
 */
function splitDecimal(input: string, locale: string): { int: string; frac: string } | null {
  const { decimal, group } = separatorsFor(locale);
  const text = normaliseSpaces(input.trim());
  const dec = normaliseSpaces(decimal);
  const grp = normaliseSpaces(group);
  const decimals = new Set([dec]);
  if (grp !== '.') decimals.add('.');
  const decClass = [...decimals].map(escapeRe).join('|');
  const grouped = new RegExp(`^(\\d{1,3}(?:${escapeRe(grp)}\\d{3})+)(?:(?:${decClass})(\\d*))?$`);
  const plain = new RegExp(`^(\\d+)(?:(?:${decClass})(\\d*))?$`);
  const m = grouped.exec(text) ?? plain.exec(text);
  if (!m) return null;
  return { int: m[1]!.split(grp).join(''), frac: m[2] ?? '' };
}

/** "12.50" in USD -> 1250; "1500" in JPY -> 1500. Never goes through a float. */
export function parseAmount(input: string, currency: string, locale: string): Parsed {
  if (input.trim() === '') return { ok: false, reason: 'empty' };
  const parts = splitDecimal(input, locale);
  if (!parts) return { ok: false, reason: 'invalid' };
  const exp = currencyExponent(currency);
  if (parts.frac.length > exp) return { ok: false, reason: 'too_many_decimals' };
  const minor = BigInt(parts.int + parts.frac.padEnd(exp, '0'));
  if (minor > BigInt(MAX_AMOUNT_MINOR)) return { ok: false, reason: 'too_large' };
  return { ok: true, value: Number(minor) };
}

/** A rate such as "0.0066" -> 660000. Up to 8 decimals, strictly positive. */
export function parseRate(input: string, locale: string): Parsed {
  if (input.trim() === '') return { ok: false, reason: 'empty' };
  const parts = splitDecimal(input, locale);
  if (!parts) return { ok: false, reason: 'invalid' };
  if (parts.frac.length > RATE_DECIMALS) return { ok: false, reason: 'too_many_decimals' };
  const e8 = BigInt(parts.int + parts.frac.padEnd(RATE_DECIMALS, '0'));
  if (e8 === 0n) return { ok: false, reason: 'not_positive' };
  if (e8 > BigInt(MAX_RATE_E8)) return { ok: false, reason: 'too_large' };
  return { ok: true, value: Number(e8) };
}

// ---------------------------------------------------------------------------
// Formatting (Intl, locale injected)
// ---------------------------------------------------------------------------

/** Exact decimal text of a minor-unit amount: (1250n, 2) -> "12.50"; negative amounts keep their sign. */
export function minorToDecimalString(minor: Money, exponent: number): string {
  const value = BigInt(minor);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = pow10(exponent);
  const whole = abs / scale;
  const frac = exponent === 0 ? '' : `.${(abs % scale).toString().padStart(exponent, '0')}`;
  return `${negative ? '-' : ''}${whole}${frac}`;
}

/** "¥1,500", "$12.50", "1.500 ¥" ... by the currency and the locale; zero-exponent currencies show no decimals. */
export function formatMoney(minor: Money, currency: string, locale: string): string {
  const exp = currencyExponent(currency);
  // Intl accepts an exact decimal string (ES2023), so a 13-digit amount never passes through a float.
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(minorToDecimalString(minor, exp) as unknown as number);
}

/** An amount for an input box, without symbol or grouping: (1250, USD, 'es') -> "12,50". Parses back with parseAmount. */
export function formatAmountInput(minor: Money, currency: string, locale: string): string {
  const { decimal } = separatorsFor(locale);
  return minorToDecimalString(minor, currencyExponent(currency)).replace('.', decimal);
}

/** Codes the app does not offer: not spendable (SDR, ADB unit), or retired and replaced. Backend list: validation/budget.ts. */
const NOT_OFFERED = new Set(['XDR', 'XSU', 'CUC', 'HRK', 'SLL', 'ZWL']);

/**
 * Currencies to pick from, by display name. `locale` is the language of the names: callers pass the page's language
 * (`locale()` from i18n), so every option label reads in one language ("USD - US Dollar" on an English page,
 * "USD - dólar estadounidense" on a Spanish one).
 */
export function listCurrencies(locale = 'en'): { code: string; name: string }[] {
  const names = new Intl.DisplayNames([locale], { type: 'currency' });
  const codes = (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf('currency');
  return codes
    .filter((c) => !NOT_OFFERED.has(c))
    .map((code) => ({ code, name: names.of(code) ?? code }))
    .sort((a, b) => a.name.localeCompare(b.name, locale));
}

/** A rate for an input box: 660000 -> "0.0066", in the locale's decimal separator, no trailing zeros. */
export function formatRate(rateE8: number, locale: string): string {
  // Always has a '.' (8 decimals), so trimming zeros never eats part of the integer digits.
  const trimmed = minorToDecimalString(rateE8, RATE_DECIMALS).replace(/0+$/, '').replace(/\.$/, '');
  const { decimal } = separatorsFor(locale);
  return trimmed.replace('.', decimal);
}

/** Per-mille (0..1000) as "12.3%" with at most one decimal. */
export function formatPermille(permille: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1, minimumFractionDigits: 0 }).format(permille / 1000);
}

// ---------------------------------------------------------------------------
// Conversion and shares
// ---------------------------------------------------------------------------

/**
 * Convert an amount of `from` into the base currency with an integer rate (base per one major unit of `from`,
 * times 1e8):
 *
 *   converted_minor = round_half_up( amount_minor * rate_e8 * 10^eBase / ( 10^eFrom * 1e8 ) )
 *
 * Amounts are never negative, so half up is also half away from zero. The caller rounds per line and adds the
 * rounded lines; it never rounds a sum.
 */
export function convertMinor(amountMinor: Money, from: string, rateE8: Money, base: string): bigint {
  const numerator = BigInt(amountMinor) * BigInt(rateE8) * pow10(currencyExponent(base));
  const denominator = pow10(currencyExponent(from)) * RATE_SCALE;
  return (numerator * 2n + denominator) / (denominator * 2n);
}

/**
 * Split 1000 per-mille among `values` in proportion, by largest remainder, so the shares always add up to
 * exactly 1000 (100.0%). Ties go to the earlier entry. All zero (or empty) gives all zeros.
 */
export function sharesPermille(values: readonly Money[]): number[] {
  const big = values.map((v) => BigInt(v));
  const total = big.reduce((a, b) => a + b, 0n);
  if (total === 0n) return big.map(() => 0);
  const floors = big.map((v) => (v * 1000n) / total);
  const remainders = big.map((v, i) => ({ i, rem: (v * 1000n) % total }));
  let left = 1000 - floors.reduce((a, b) => a + Number(b), 0);
  remainders.sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1));
  const out = floors.map(Number);
  for (const { i } of remainders) {
    if (left <= 0) break;
    out[i]! += 1;
    left -= 1;
  }
  return out;
}
