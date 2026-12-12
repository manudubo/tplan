import { z } from 'zod';
import { EXPENSE_CATEGORIES, EXPENSE_KINDS } from '../db/schema';
import { rule } from './issues';

/**
 * Current ISO 4217 alphabetic codes the budget accepts (no funds, metals or retired codes such as
 * HRK, SLL, CUC, ZWL). Fixed in code so the check does not depend on the runtime's ICU data; a test
 * pins it against `Intl.supportedValuesOf('currency')`.
 */
export const CURRENCY_CODES: readonly string[] = [
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN', 'BAM', 'BBD', 'BDT', 'BGN',
  'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL', 'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF',
  'CLP', 'CNY', 'COP', 'CRC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP', 'ERN', 'ETB',
  'EUR', 'FJD', 'FKP', 'GBP', 'GEL', 'GHS', 'GIP', 'GMD', 'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HTG',
  'HUF', 'IDR', 'ILS', 'INR', 'IQD', 'IRR', 'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR', 'KMF',
  'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL', 'LYD', 'MAD', 'MDL', 'MGA',
  'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR', 'MVR', 'MWK', 'MXN', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO',
  'NOK', 'NPR', 'NZD', 'OMR', 'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR', 'RON', 'RSD',
  'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD', 'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN',
  'SVC', 'SYP', 'SZL', 'THB', 'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX',
  'USD', 'UYU', 'UZS', 'VES', 'VND', 'VUV', 'WST', 'XAF', 'XCD', 'XCG', 'XOF', 'XPF', 'YER', 'ZAR',
  'ZMW', 'ZWG',
];

const KNOWN = new Set(CURRENCY_CODES);

/** Most expenses one trip may hold: a script cannot grow the table without bound. */
export const MAX_EXPENSES_PER_TRIP = 1000;
/** Most currencies with a manual rate per trip. */
export const MAX_RATES_PER_TRIP = 60;

/** Largest amount in minor units (CHECK in 0016); below 2^53, so exact as a JSON number. */
export const MAX_AMOUNT_MINOR = 1_000_000_000_000;
/** Largest rate times 1e8 (CHECK in 0019). */
export const MAX_RATE_E8 = 1_000_000_000_000_000;

/** Upper-cased, trimmed ISO 4217 code that is on the supported list. */
export const currencyCode = z
  .string()
  .transform((c) => c.trim().toUpperCase())
  .pipe(
    z
      .string()
      .regex(/^[A-Z]{3}$/, 'must be an ISO 4217 currency code (three letters)')
      .refine((c) => KNOWN.has(c), { message: 'unknown currency code', params: rule('unknown_currency') }),
  );

const text = () => z.string().regex(/^[^\u0000]*$/, 'must not contain NUL characters');

const isoDate = () =>
  z
    .string()
    .date()
    .refine((d) => !d.startsWith('0000-'), { message: 'year must be 0001 or later', params: rule('year_min') });

const ExpenseFields = z.object({
  kind: z.enum(EXPENSE_KINDS),
  category: z.enum(EXPENSE_CATEGORIES),
  description: text().trim().min(1).max(255),
  // Integer minor units. The client converts "12.50" to 1250 by string handling, never a float.
  amount_minor: z.number().int().min(0).max(MAX_AMOUNT_MINOR),
  currency: currencyCode,
  paid_on: isoDate().nullable().optional(),
  // The transit leg this expense pays for (0030). That it is a leg of the same trip is checked by the route.
  transit_id: z.number().int().positive().max(2_147_483_647).nullable().optional(),
});

export const CreateExpenseSchema = ExpenseFields;

export const UpdateExpenseSchema = ExpenseFields.partial().superRefine((data, ctx) => {
  if (!Object.values(data).some((v) => v !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Request body must include at least one field to update',
      params: rule('empty_patch'),
    });
  }
});

export const SetBaseCurrencySchema = z.object({ base_currency: currencyCode });

export const SetRateSchema = z.object({
  rate_e8: z.number().int().min(1).max(MAX_RATE_E8),
  as_of: isoDate(),
});

/** Path segment of /budget/rates/:currency. */
export const RateCurrencyParam = currencyCode;
