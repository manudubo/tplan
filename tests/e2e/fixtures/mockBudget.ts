import type { Page, Route } from '@playwright/test';
import { etagHeader, honouredIfMatch, versionOf } from './preconditions';

/**
 * Fake of the owner-only budget routes (BUDGET-01), registered next to mockTripStore:
 *
 *   GET/PUT  /api/trips/:id/budget                 { base_currency | null, rates }
 *   PUT/DELETE /api/trips/:id/budget/rates/:cur    one manual exchange rate
 *   GET/POST /api/trips/:id/expenses               the list / a new row (201)
 *   PATCH/DELETE /api/trips/:id/expenses/:expenseId
 *
 * Envelopes follow backend/src/routes/budget.ts (`{ success, data }`, deletes answer `{ success, message }`, a rule
 * broken answers 422 with `issues`). It is a separate fixture on purpose: Playwright runs the LAST registered route
 * first, so calling `mockBudget(page)` after `mockTripStore(page)` answers these paths and leaves every other
 * request to the trip fake, whose 'unmodelled route' guard still fires for anything neither fake knows.
 *
 * What it keeps from the real route: changing the main currency clears the rates; a rate for the main currency or
 * before a main currency exists is refused; amounts are integers in 1..1e12; an expense's `transit_id` must be one of
 * `options.legIds` (null clears it); the budget (main currency and rates together) and each expense carry a version
 * (SV-04): If-Match is honoured, never required (409 `stale_trip` on another version, 400 on a malformed one, a budget
 * with no row yet has version null), a save bumps the version and answers it as ETag (fixtures/preconditions.ts); a verb or path outside the list above
 * is NOT answered here, it is rejected loudly like the other fakes do (status 599, a soft assertion failure).
 */

export interface FakeExpense {
  id: number;
  kind: 'planned' | 'actual';
  category: 'lodging' | 'transport' | 'food' | 'leisure' | 'other';
  description: string;
  amount_minor: number;
  currency: string;
  paid_on: string | null;
  /** The transit leg this expense pays for (migration 0030), null when none. */
  transit_id: number | null;
  /** The row version (SV-04); a seed without one starts at 1, like the backend. */
  version?: number;
}

export interface FakeRate {
  currency: string;
  rate_e8: number;
  as_of: string;
}

export interface BudgetOptions {
  base?: string | null;
  /** The budget's version; by default null without a main currency, else 1 plus one per seeded rate (each write bumps it). */
  version?: number | null;
  rates?: FakeRate[];
  expenses?: FakeExpense[];
  /** Ids of the trip's transit legs: a `transit_id` outside them is refused with 422, like the real route (legs of another trip). */
  legIds?: number[];
  /** 'down': every budget request fails with 500 (the load-error state). */
  mode?: 'up' | 'down';
}

export interface BudgetFake {
  state: { base: string | null; version: number | null; rates: FakeRate[]; expenses: FakeExpense[] };
  calls: Array<{ method: string; path: string; body: unknown }>;
}

const json = (status: number, body: unknown, headers?: Record<string, string>) => ({ status, contentType: 'application/json', body: JSON.stringify(body), ...(headers ? { headers } : {}) });

export async function mockBudget(page: Page, options: BudgetOptions = {}): Promise<BudgetFake> {
  const base = options.base ?? null;
  const seededVersion = base === null ? null : 1 + (options.rates?.length ?? 0);
  const state: BudgetFake['state'] = {
    base,
    version: options.version === undefined ? seededVersion : options.version,
    rates: [...(options.rates ?? [])],
    expenses: (options.expenses ?? []).map((e) => ({ ...e, version: versionOf(e) })),
  };
  const calls: BudgetFake['calls'] = [];
  let nextId = 1000;

  await page.route(/\/api\/trips\/[^/]+\/(budget|expenses)(\/|\?|$)/, async (route: Route) => {
    const req = route.request();
    const method = req.method();
    const path = new URL(req.url()).pathname.replace(/^.*\/api/, '');
    if (method === 'OPTIONS') return route.fulfill({ status: 204 });
    let body: Record<string, unknown> = {};
    try { body = (req.postDataJSON() as Record<string, unknown> | null) ?? {}; } catch { /* no body */ }
    calls.push({ method, path, body });
    if (options.mode === 'down') return route.fulfill(json(500, { success: false, error: 'Internal error' }));
    const ifMatch = req.headers()['if-match'];
    const refuse = (current: number | null) => {
      const no = honouredIfMatch(ifMatch, current);
      return no ? route.fulfill(json(no.status, no.body)) : null;
    };
    const ok = (data: unknown, status = 200, headers?: Record<string, string>) => route.fulfill(json(status, { success: true, data }, headers));
    const bumpBudget = (): number => { state.version = (state.version ?? 0) + 1; return state.version; };
    const invalid = (p: string, message: string) => route.fulfill(json(422, { success: false, error: 'Validation failed', code: 'validation_error', issues: [{ path: p, message }] }));
    const notFound = (what: string) => route.fulfill(json(404, { success: false, error: `${what} not found` }));
    const parts = path.split('/').filter(Boolean); // trips, id, budget|expenses, ...

    if (parts[2] === 'budget') {
      if (parts.length === 3 && method === 'GET') return ok({ base_currency: state.base, rates: state.rates, version: state.version });
      if (parts.length === 3 && method === 'PUT') {
        const code = body['base_currency'];
        if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code)) return invalid('base_currency', 'must be a known ISO 4217 currency code');
        const stale = refuse(state.version);
        if (stale) return stale;
        if (code !== state.base) state.rates = [];
        state.base = code;
        const version = bumpBudget();
        return ok({ base_currency: state.base, rates: state.rates, version }, 200, etagHeader(version));
      }
      if (parts[3] === 'rates' && parts.length === 5) {
        const code = parts[4]!;
        const stale = refuse(state.version);
        if (stale) return stale;
        if (method === 'PUT') {
          if (state.base === null) return invalid('currency', 'choose the trip main currency first');
          if (code === state.base) return invalid('currency', 'the main currency has no rate (it is always 1)');
          const rate = body['rate_e8'];
          const asOf = body['as_of'];
          if (!Number.isInteger(rate) || (rate as number) <= 0) return invalid('rate_e8', 'must be a positive integer');
          if (typeof asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return invalid('as_of', 'must be a date');
          const saved = { currency: code, rate_e8: rate as number, as_of: asOf };
          state.rates = [...state.rates.filter((r) => r.currency !== code), saved];
          return ok(saved, 200, etagHeader(bumpBudget()));
        }
        if (method === 'DELETE') {
          if (!state.rates.some((r) => r.currency === code)) return notFound('Rate');
          state.rates = state.rates.filter((r) => r.currency !== code);
          return route.fulfill(json(200, { success: true, message: 'Rate deleted' }, etagHeader(bumpBudget())));
        }
      }
    }

    if (parts[2] === 'expenses') {
      if (parts.length === 3 && method === 'GET') return ok(state.expenses);
      if (parts.length === 3 && method === 'POST') {
        const amount = body['amount_minor'];
        if (!Number.isInteger(amount) || (amount as number) < 1 || (amount as number) > 1_000_000_000_000) return invalid('amount_minor', 'must be an integer from 1 to 1000000000000');
        if (typeof body['description'] !== 'string' || !(body['description'] as string).trim()) return invalid('description', 'String must contain at least 1 character(s)');
        const link = body['transit_id'];
        if (link != null && !(Number.isInteger(link) && (options.legIds ?? []).includes(link as number))) return invalid('transit_id', 'must be a transit leg of this trip');
        const created = { id: nextId++, paid_on: null, transit_id: null, ...body, version: 1 } as unknown as FakeExpense;
        state.expenses = [...state.expenses, created];
        return ok(created, 201);
      }
      if (parts.length === 4) {
        const id = Number(parts[3]);
        const found = state.expenses.find((x) => x.id === id);
        // Like the backend: a malformed If-Match first; with a version sent, a row that is gone is stale, not 404.
        if (method === 'PATCH' || method === 'DELETE') { const stale = refuse(found ? versionOf(found) : null); if (stale) return stale; }
        if (!found) return notFound('Expense');
        if (method === 'PATCH') {
          const link = body['transit_id'];
          if (link != null && !(Number.isInteger(link) && (options.legIds ?? []).includes(link as number))) return invalid('transit_id', 'must be a transit leg of this trip');
          const updated = { ...found, ...body, version: versionOf(found) + 1 } as FakeExpense;
          state.expenses = state.expenses.map((x) => (x.id === id ? updated : x));
          return ok(updated, 200, etagHeader(updated.version!));
        }
        if (method === 'DELETE') {
          state.expenses = state.expenses.filter((x) => x.id !== id);
          return route.fulfill(json(200, { success: true, message: 'Expense deleted' }));
        }
      }
    }

    // Not a budget request this fake knows: the same loud answer as tests/e2e/fixtures/unmodelled.ts.
    return route.fulfill(json(599, { success: false, error: 'mock_unmodelled', code: 'mock_unmodelled', message: `${method} ${path}: not modelled by mockBudget` }));
  });

  return { state, calls };
}
