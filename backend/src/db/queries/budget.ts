import { and, asc, count, eq, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { tripBudgets, tripExpenses, tripFxRates } from '../schema';

// ---------------------------------------------------------------------------
// Trip budget queries. Every function takes a trip id the CALLER has already
// resolved through the ownership cascade (resolveTrip): nothing here knows
// about users, and every statement is also scoped by trip_id so an expense id
// from another trip can never be touched (SEC-22).
// ---------------------------------------------------------------------------

export type Expense = typeof tripExpenses.$inferSelect;
export type FxRate = Pick<typeof tripFxRates.$inferSelect, 'currency' | 'rate_e8' | 'as_of'>;

export interface Budget {
  /** NULL until the owner picks the trip's main currency. */
  base_currency: string | null;
  rates: FxRate[];
  /**
   * SV-04 (0037): the version of the base currency and the rates together, bumped by every write of either; the client
   * sends it back as If-Match. NULL until a main currency is chosen (there is no budget row yet).
   */
  version: number | null;
}

/** What a versioned budget write found (SV-04): written, or the budget moved on since the version the client sent. */
export type BudgetWrite<T> = { kind: 'ok'; value: T; version: number } | { kind: 'stale' };

export type ExpenseData = {
  kind: Expense['kind'];
  category: Expense['category'];
  description: string;
  amount_minor: number;
  currency: string;
  paid_on?: string | null;
  /** Leg of the same trip this expense pays for; the caller has checked it belongs to the trip. */
  transit_id?: number | null;
};

export async function getBudget(db: Db, tripId: number): Promise<Budget> {
  const [budget] = await db.select().from(tripBudgets).where(eq(tripBudgets.trip_id, tripId));
  const rates = await db
    .select({ currency: tripFxRates.currency, rate_e8: tripFxRates.rate_e8, as_of: tripFxRates.as_of })
    .from(tripFxRates)
    .where(eq(tripFxRates.trip_id, tripId))
    .orderBy(asc(tripFxRates.currency));
  return { base_currency: budget?.base_currency ?? null, rates, version: budget?.version ?? null };
}

/**
 * Bump the budget's version (SV-04). Callers run it after their write, under the trip's write lock (withTripWriteLock),
 * where they also compared the version the client sent: the lock makes "compare, write, bump" one step on node-postgres.
 */
async function bumpBudgetVersion(db: Db, tripId: number): Promise<number> {
  const [row] = await asPgDatabase(db)
    .update(tripBudgets)
    .set({ version: sql`${tripBudgets.version} + 1`, updated_at: new Date() })
    .where(eq(tripBudgets.trip_id, tripId))
    .returning({ version: tripBudgets.version });
  if (!row) throw new Error('bumpBudgetVersion: no budget row');
  return row.version;
}

/** True when the client named no version, or the one the budget has now. */
function sameVersion(budget: Budget, expected: number | null): boolean {
  return expected === null || budget.version === expected;
}

/**
 * Set the trip's main currency. Rates are "base units per one unit of X", so changing the base makes
 * every stored rate meaningless: they are deleted (the UI says so before it asks). Choosing the same
 * currency again keeps them. Returns the resulting budget.
 */
export async function setBaseCurrency(
  db: Db,
  tripId: number,
  currency: string,
  expected: number | null = null,
): Promise<BudgetWrite<Budget>> {
  const [previous] = await db.select().from(tripBudgets).where(eq(tripBudgets.trip_id, tripId));
  if (expected !== null && previous?.version !== expected) return { kind: 'stale' };
  await withConcurrencyRetry('setBaseCurrency', () =>
    asPgDatabase(db)
      .insert(tripBudgets)
      .values({ trip_id: tripId, base_currency: currency })
      .onConflictDoUpdate({
        target: tripBudgets.trip_id,
        set: { base_currency: currency, version: sql`${tripBudgets.version} + 1`, updated_at: new Date() },
      }),
  );
  if (previous && previous.base_currency !== currency) {
    await db.delete(tripFxRates).where(eq(tripFxRates.trip_id, tripId));
  }
  const budget = await getBudget(db, tripId);
  return { kind: 'ok', value: budget, version: budget.version ?? 1 };
}

/** Store a rate and bump the budget version. `budget` is what the caller read under the lock (to compare `expected`). */
export async function upsertRate(
  db: Db,
  tripId: number,
  currency: string,
  rateE8: number,
  asOf: string,
  budget: Budget,
  expected: number | null = null,
): Promise<BudgetWrite<FxRate>> {
  if (!sameVersion(budget, expected)) return { kind: 'stale' };
  const [row] = await withConcurrencyRetry('upsertRate', () =>
    asPgDatabase(db)
      .insert(tripFxRates)
      .values({ trip_id: tripId, currency, rate_e8: rateE8, as_of: asOf })
      .onConflictDoUpdate({
        target: [tripFxRates.trip_id, tripFxRates.currency],
        set: { rate_e8: rateE8, as_of: asOf },
      })
      .returning({ currency: tripFxRates.currency, rate_e8: tripFxRates.rate_e8, as_of: tripFxRates.as_of }),
  );
  if (!row) throw new Error('upsertRate: no row returned');
  return { kind: 'ok', value: row, version: await bumpBudgetVersion(db, tripId) };
}

/** Remove a rate and bump the budget version; `value` is false when there was no such rate (nothing bumped). */
export async function deleteRate(
  db: Db,
  tripId: number,
  currency: string,
  expected: number | null = null,
): Promise<BudgetWrite<boolean>> {
  if (expected !== null && !sameVersion(await getBudget(db, tripId), expected)) return { kind: 'stale' };
  const removed = await asPgDatabase(db)
    .delete(tripFxRates)
    .where(and(eq(tripFxRates.trip_id, tripId), eq(tripFxRates.currency, currency)))
    .returning({ currency: tripFxRates.currency });
  if (removed.length === 0) return { kind: 'ok', value: false, version: 0 };
  return { kind: 'ok', value: true, version: await bumpBudgetVersion(db, tripId) };
}

export async function listExpenses(db: Db, tripId: number): Promise<Expense[]> {
  return db
    .select()
    .from(tripExpenses)
    .where(eq(tripExpenses.trip_id, tripId))
    .orderBy(asc(tripExpenses.created_at), asc(tripExpenses.id));
}

export async function countExpenses(db: Db, tripId: number): Promise<number> {
  const [row] = await db.select({ n: count() }).from(tripExpenses).where(eq(tripExpenses.trip_id, tripId));
  return row?.n ?? 0;
}

export async function createExpense(db: Db, tripId: number, data: ExpenseData): Promise<Expense> {
  const [created] = await withConcurrencyRetry('createExpense', () =>
    asPgDatabase(db)
      .insert(tripExpenses)
      .values({ trip_id: tripId, ...data, paid_on: data.paid_on ?? null, transit_id: data.transit_id ?? null })
      .returning(),
  );
  if (!created) throw new Error('createExpense: insert returned no rows');
  return created;
}

/**
 * The updated row (its version bumped), or undefined when the expense is not in this trip or, with `expectedVersion`
 * (SV-04), is no longer at that version: nothing is written then.
 */
export async function updateExpense(
  db: Db,
  tripId: number,
  expenseId: number,
  data: Partial<ExpenseData>,
  expectedVersion: number | null = null,
): Promise<Expense | undefined> {
  const [updated] = await withConcurrencyRetry('updateExpense', () =>
    asPgDatabase(db)
      .update(tripExpenses)
      .set({ ...data, version: sql`${tripExpenses.version} + 1`, updated_at: new Date() })
      .where(
        and(
          eq(tripExpenses.id, expenseId),
          eq(tripExpenses.trip_id, tripId),
          expectedVersion === null ? undefined : eq(tripExpenses.version, expectedVersion),
        ),
      )
      .returning(),
  );
  return updated;
}

/** True when an expense was removed; with `expectedVersion` (SV-04) only while it is still at that version. */
export async function deleteExpense(db: Db, tripId: number, expenseId: number, expectedVersion: number | null = null): Promise<boolean> {
  const removed = await asPgDatabase(db)
    .delete(tripExpenses)
    .where(
      and(
        eq(tripExpenses.id, expenseId),
        eq(tripExpenses.trip_id, tripId),
        expectedVersion === null ? undefined : eq(tripExpenses.version, expectedVersion),
      ),
    )
    .returning({ id: tripExpenses.id });
  return removed.length > 0;
}
