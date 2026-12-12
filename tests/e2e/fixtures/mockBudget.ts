import type { Page, Route } from '@playwright/test';
import { refuseIfMatch } from './preconditions';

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
 * `options.legIds` (null clears it); none of these rows has a version yet, so every PUT, PATCH and DELETE refuses an
 * If-Match with 400 `if_match_not_supported` before anything else (SV-04, fixtures/preconditions.ts); a verb or path outside the list above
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
}

export interface FakeRate {
  currency: string;
  rate_e8: number;
  as_of: string;
}

export interface BudgetOptions {
  base?: string | null;
  rates?: FakeRate[];
  expenses?: FakeExpense[];
  /** Ids of the trip's transit legs: a `transit_id` outside them is refused with 422, like the real route (legs of another trip). */
  legIds?: number[];
  /** 'down': every budget request fails with 500 (the load-error state). */
  mode?: 'up' | 'down';
}

export interface BudgetFake {
  state: { base: string | null; rates: FakeRate[]; expenses: FakeExpense[] };
  calls: Array<{ method: string; path: string; body: unknown }>;
}

const json = (status: number, body: unknown) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

export async function mockBudget(page: Page, options: BudgetOptions = {}): Promise<BudgetFake> {
  const state = { base: options.base ?? null, rates: [...(options.rates ?? [])], expenses: [...(options.expenses ?? [])] };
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
    // The real routes run refuseIfMatch before validation and before the owner check (backend/src/routes/budget.ts).
    if (method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
      const no = refuseIfMatch(req.headers()['if-match']);
      if (no) return route.fulfill(json(no.status, no.body));
    }

    const ok = (data: unknown, status = 200) => route.fulfill(json(status, { success: true, data }));
    const invalid = (p: string, message: string) => route.fulfill(json(422, { success: false, error: 'Validation failed', code: 'validation_error', issues: [{ path: p, message }] }));
    const notFound = (what: string) => route.fulfill(json(404, { success: false, error: `${what} not found` }));
    const parts = path.split('/').filter(Boolean); // trips, id, budget|expenses, ...

    if (parts[2] === 'budget') {
      if (parts.length === 3 && method === 'GET') return ok({ base_currency: state.base, rates: state.rates });
      if (parts.length === 3 && method === 'PUT') {
        const code = body['base_currency'];
        if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code)) return invalid('base_currency', 'must be a known ISO 4217 currency code');
        if (code !== state.base) state.rates = [];
        state.base = code;
        return ok({ base_currency: state.base, rates: state.rates });
      }
      if (parts[3] === 'rates' && parts.length === 5) {
        const code = parts[4]!;
        if (method === 'PUT') {
          if (state.base === null) return invalid('currency', 'choose the trip main currency first');
          if (code === state.base) return invalid('currency', 'the main currency has no rate (it is always 1)');
          const rate = body['rate_e8'];
          const asOf = body['as_of'];
          if (!Number.isInteger(rate) || (rate as number) <= 0) return invalid('rate_e8', 'must be a positive integer');
          if (typeof asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return invalid('as_of', 'must be a date');
          const saved = { currency: code, rate_e8: rate as number, as_of: asOf };
          state.rates = [...state.rates.filter((r) => r.currency !== code), saved];
          return ok(saved);
        }
        if (method === 'DELETE') {
          if (!state.rates.some((r) => r.currency === code)) return notFound('Rate');
          state.rates = state.rates.filter((r) => r.currency !== code);
          return route.fulfill(json(200, { success: true, message: 'Rate deleted' }));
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
        const created = { id: nextId++, paid_on: null, transit_id: null, ...body } as unknown as FakeExpense;
        state.expenses = [...state.expenses, created];
        return ok(created, 201);
      }
      if (parts.length === 4) {
        const id = Number(parts[3]);
        const found = state.expenses.find((x) => x.id === id);
        if (!found) return notFound('Expense');
        if (method === 'PATCH') {
          const link = body['transit_id'];
          if (link != null && !(Number.isInteger(link) && (options.legIds ?? []).includes(link as number))) return invalid('transit_id', 'must be a transit leg of this trip');
          const updated = { ...found, ...body } as FakeExpense;
          state.expenses = state.expenses.map((x) => (x.id === id ? updated : x));
          return ok(updated);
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
