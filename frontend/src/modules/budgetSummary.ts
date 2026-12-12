/**
 * Totals and planned-versus-actual for the trip budget (BUDGET-01). Pure functions over the rows the API
 * returns; all money stays an integer (bigint here, so a sum of large converted lines cannot lose precision).
 *
 * An expense counts toward the totals when it is in the main currency (never converted) or its currency has a
 * manual rate. Any other expense is listed but NOT counted, and `uncounted` says so, so the page can tell the
 * person in words instead of guessing a rate.
 */

import { convertMinor } from './money';

export const CATEGORIES = ['lodging', 'transport', 'food', 'leisure', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];
export type Kind = 'planned' | 'actual';

export interface BudgetExpense {
  id: number;
  kind: Kind;
  category: Category;
  description: string;
  amount_minor: number;
  currency: string;
  paid_on: string | null;
  /** Server id of the transit leg this expense pays for (migration 0030); absent or null when none. */
  transit_id?: number | null;
  /** Bumped by the server on every save of the row (SV-04); sent back as If-Match so a save from another tab is refused. */
  version?: number;
}

export interface BudgetRate {
  currency: string;
  rate_e8: number;
  as_of: string;
}

export interface UncountedGroup {
  currency: string;
  count: number;
}

export interface CategoryTotals {
  category: Category;
  planned: bigint;
  actual: bigint;
}

export interface BudgetSummary {
  base: string;
  planned: bigint;
  actual: bigint;
  /** actual minus planned: positive means over budget. */
  difference: bigint;
  byCategory: CategoryTotals[];
  /** Per expense id: the amount in the main currency, or null when it has no rate. */
  converted: Map<number, bigint | null>;
  /** Expenses left out of every total, grouped by currency. */
  uncounted: UncountedGroup[];
}

export function summarize(base: string, expenses: readonly BudgetExpense[], rates: readonly BudgetRate[]): BudgetSummary {
  const rateOf = new Map(rates.map((r) => [r.currency, r.rate_e8]));
  const byCategory = new Map<Category, CategoryTotals>(CATEGORIES.map((c) => [c, { category: c, planned: 0n, actual: 0n }]));
  const converted = new Map<number, bigint | null>();
  const missing = new Map<string, number>();
  let planned = 0n;
  let actual = 0n;

  for (const e of expenses) {
    let value: bigint | null;
    if (e.currency === base) value = BigInt(e.amount_minor);
    else {
      const rate = rateOf.get(e.currency);
      // Round per line; the totals add the rounded lines.
      value = rate === undefined ? null : convertMinor(e.amount_minor, e.currency, rate, base);
    }
    converted.set(e.id, value);
    if (value === null) {
      missing.set(e.currency, (missing.get(e.currency) ?? 0) + 1);
      continue;
    }
    const row = byCategory.get(e.category)!;
    if (e.kind === 'planned') { row.planned += value; planned += value; }
    else { row.actual += value; actual += value; }
  }

  return {
    base,
    planned,
    actual,
    difference: actual - planned,
    byCategory: [...byCategory.values()],
    converted,
    uncounted: [...missing.entries()].map(([currency, count]) => ({ currency, count })).sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}

export type Standing = 'over' | 'under' | 'on';

/** Which words describe the difference; the sign is never the only signal. */
export function standing(difference: bigint): Standing {
  return difference > 0n ? 'over' : difference < 0n ? 'under' : 'on';
}

/** Currencies used by expenses that still need a rate (not the main currency, none stored). */
export function currenciesNeedingRate(base: string, expenses: readonly BudgetExpense[], rates: readonly BudgetRate[]): string[] {
  const have = new Set(rates.map((r) => r.currency));
  return [...new Set(expenses.map((e) => e.currency))].filter((c) => c !== base && !have.has(c)).sort();
}
