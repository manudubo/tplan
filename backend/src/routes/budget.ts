import { Hono } from 'hono';
import type { Context } from 'hono';
import { zValidator } from '../validation/validator';
import {
  countExpenses,
  createExpense,
  deleteExpense,
  deleteRate,
  getBudget,
  listExpenses,
  setBaseCurrency,
  updateExpense,
  upsertRate,
} from '../db/queries/budget';
import type { Db } from '../db';
import { resolveTrip } from '../db/queries/ownership';
import { getTransit } from '../db/queries/transits';
import type { Env, ContextVariables, ApiResponse } from '../types';
import {
  CreateExpenseSchema,
  MAX_EXPENSES_PER_TRIP,
  MAX_RATES_PER_TRIP,
  RateCurrencyParam,
  SetBaseCurrencySchema,
  SetRateSchema,
  UpdateExpenseSchema,
} from '../validation/budget';
import { parseId } from '../validation/ids';
import { apiIssue, type IssueParams, type RuleCode } from '../validation/issues';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { createdKey, readPage, sendPage, slicePage, sortForPages } from '../http/pagination';
import { invalidKeyResponse, locationOf, readIdempotencyKey, respondIdempotent, sendCreateResult } from './idempotency';
import { optionalIfMatch, setEtag, staleOrGone, staleTripResponse } from './preconditions';
import { withTripWriteLock } from '../db/queries/trip-write-lock';
import { problem, problemBody } from '../http/problem';

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

/**
 * Trip budget (BUDGET-01). Mounted by routes/trips.ts at `/:tripId`, so authMiddleware, dbMiddleware,
 * user provisioning and the verified-e-mail gate already ran. Owner only (COLLAB-01: the `owner_data`
 * action; a collaborator gets 403, anyone without a role 404, SEC-22). The
 * budget is never returned by the public share route.
 */
const budgetRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

const writeLimit = rateLimit(POLICIES.budgetWritePerUser);

const notFound = (c: Ctx, what: string) => problem(c, 404, 'not_found', { error: `${what} not found` });

const invalidOptions = (path: string, code: RuleCode, message: string, params?: IssueParams) => ({
  error: 'Validation failed',
  extensions: { issues: [apiIssue(path, code, message, params)] },
});

/** A 422 body for a create's answer (sent by sendCreateResult, never stored). */
const invalidBody = (c: Ctx, path: string, code: RuleCode, message: string, params?: IssueParams) =>
  problemBody(422, 'validation_error', invalidOptions(path, code, message, params), c.req.path);

const invalid = (c: Ctx, path: string, code: RuleCode, message: string, params?: IssueParams) =>
  problem(c, 422, 'validation_error', invalidOptions(path, code, message, params));

/** The trip id when the caller owns that trip; otherwise the response to return. */
async function ownedTrip(c: Ctx): Promise<number | Response> {
  const tripId = parseId(c.req.param('tripId'));
  if (isNaN(tripId)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid trip id' });
  }
  const access = await resolveTrip(c.get('db'), tripId, c.get('dbUserId'), 'owner_data');
  if ('error' in access) {
    // A collaborator knows the trip exists: 403. Anyone else cannot tell it from a missing one (SEC-22).
    if (access.error === 'forbidden') {
      return problem(c, 403, 'insufficient_role', { error: 'Your role on this trip does not allow this', extensions: { role: access.role } });
    }
    return notFound(c, 'Trip');
  }
  return tripId;
}

/** Id of an expense in the path, or the 400 to return. */
function expenseId(c: Ctx): number | Response {
  const id = parseId(c.req.param('expenseId'));
  if (isNaN(id)) {
    return problem(c, 400, 'invalid_id', { error: 'Invalid expense id' });
  }
  return id;
}

// ---------------------------------------------------------------------------
// Main currency and manual exchange rates
// ---------------------------------------------------------------------------

/** GET /api/trips/:tripId/budget -> { base_currency | null, rates } */
budgetRoute.get('/budget', async (c) => {
  const tripId = await ownedTrip(c);
  if (typeof tripId !== 'number') return tripId;
  const response: ApiResponse = { success: true, data: await getBudget(c.get('db'), tripId) };
  return c.json(response);
});

// SV-04: the base currency, the rates and each expense carry a version (0037). These are the owner's own data (no
// collaborator writes them), so If-Match is honoured, not required: with it, a write based on an old view is 409
// `stale_trip` and writes nothing; without it the write goes through as before (older clients, the offline queue). Every
// successful write answers the new version in ETag (and, for the budget and an expense, in the body's `version`).
// Budget writes compare, write and bump under the trip's write lock (trip-write-lock.ts).

/** The trip's write lock was not granted: the trip went away, or it changed hands, since the ownership check. */
function lockLost(c: Ctx, kind: 'gone' | 'not_writer'): Response {
  return kind === 'gone' ? problem(c, 409, 'conflict', { error: 'Conflict' }) : notFound(c, 'Trip');
}

/** PUT /api/trips/:tripId/budget { base_currency }. A different currency clears the stored rates. */
budgetRoute.put('/budget', writeLimit, zValidator('json', SetBaseCurrencySchema), async (c) => {
  const tripId = await ownedTrip(c);
  if (typeof tripId !== 'number') return tripId;
  const pre = optionalIfMatch(c);
  if (pre instanceof Response) return pre;
  const { base_currency } = c.req.valid('json');
  const out = await withTripWriteLock(c.get('db'), tripId, c.get('dbUserId'), 'owner', (t) =>
    setBaseCurrency(t, tripId, base_currency, pre.expected),
  );
  if (out.kind !== 'ok') return lockLost(c, out.kind);
  if (out.value.kind === 'stale') return staleTripResponse(c);
  setEtag(c, out.value.version);
  const response: ApiResponse = { success: true, data: out.value.value };
  return c.json(response);
});

/** PUT /api/trips/:tripId/budget/rates/:currency { rate_e8, as_of }: base units per one unit of :currency, times 1e8. */
budgetRoute.put('/budget/rates/:currency', writeLimit, zValidator('json', SetRateSchema), async (c) => {
  const tripId = await ownedTrip(c);
  if (typeof tripId !== 'number') return tripId;
  const pre = optionalIfMatch(c);
  if (pre instanceof Response) return pre;
  const currency = RateCurrencyParam.safeParse(c.req.param('currency'));
  if (!currency.success) return invalid(c, 'currency', 'unknown_currency', 'must be a known ISO 4217 currency code');
  const { rate_e8, as_of } = c.req.valid('json');
  const out = await withTripWriteLock(c.get('db'), tripId, c.get('dbUserId'), 'owner', async (t): Promise<Response> => {
    const budget = await getBudget(t, tripId);
    if (pre.expected !== null && budget.version !== pre.expected) return staleTripResponse(c);
    if (budget.base_currency === null) return invalid(c, 'currency', 'base_currency_missing', 'choose the trip main currency first');
    if (currency.data === budget.base_currency) {
      return invalid(c, 'currency', 'base_currency_rate', 'the main currency has no rate (it is always 1)');
    }
    const known = budget.rates.some((r) => r.currency === currency.data);
    if (!known && budget.rates.length >= MAX_RATES_PER_TRIP) {
      return invalid(c, 'currency', 'too_many_rates', `at most ${MAX_RATES_PER_TRIP} rates per trip`, { maximum: MAX_RATES_PER_TRIP });
    }
    const written = await upsertRate(t, tripId, currency.data, rate_e8, as_of, budget, pre.expected);
    if (written.kind === 'stale') return staleTripResponse(c);
    setEtag(c, written.version);
    const response: ApiResponse = { success: true, data: written.value };
    return c.json(response);
  });
  return out.kind === 'ok' ? out.value : lockLost(c, out.kind);
});

/** DELETE /api/trips/:tripId/budget/rates/:currency */
budgetRoute.delete('/budget/rates/:currency', writeLimit, async (c) => {
  const tripId = await ownedTrip(c);
  if (typeof tripId !== 'number') return tripId;
  const pre = optionalIfMatch(c);
  if (pre instanceof Response) return pre;
  const currency = RateCurrencyParam.safeParse(c.req.param('currency'));
  if (!currency.success) return notFound(c, 'Rate');
  const out = await withTripWriteLock(c.get('db'), tripId, c.get('dbUserId'), 'owner', (t) =>
    deleteRate(t, tripId, currency.data, pre.expected),
  );
  if (out.kind !== 'ok') return lockLost(c, out.kind);
  if (out.value.kind === 'stale') return staleTripResponse(c);
  if (!out.value.value) return notFound(c, 'Rate');
  setEtag(c, out.value.version);
  const response: ApiResponse<never> = { success: true, message: 'Rate deleted' };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

/** GET /api/trips/:tripId/expenses */
budgetRoute.get('/expenses', async (c) => {
  const tripId = await ownedTrip(c);
  if (typeof tripId !== 'number') return tripId;
  // BE-08 point 8: `limit` and `cursor` with API_STATUS_V2, oldest first like the whole list; without them, everything.
  const page = readPage(c);
  if (page instanceof Response) return page;
  const expenses = await listExpenses(c.get('db'), tripId);
  if (page.kind === 'page') {
    const cut = slicePage(sortForPages(expenses, createdKey, false), createdKey, page, false);
    return sendPage(c, cut.page, cut.next, page.limit);
  }
  const response: ApiResponse = { success: true, data: expenses };
  return c.json(response);
});

/**
 * POST /api/trips/:tripId/expenses
 * With an `Idempotency-Key` (WP-11) a repeat of the same request answers the first answer and creates nothing
 * (routes/idempotency.ts). Without one the route is as it always was.
 */
budgetRoute.post('/expenses', writeLimit, zValidator('json', CreateExpenseSchema), async (c) => {
  const tripId = await ownedTrip(c);
  if (typeof tripId !== 'number') return tripId;
  const db = c.get('db');
  const body = c.req.valid('json');
  // DB-03: the cap, the leg check and the insert run under the trip's write lock, after checking again that the caller
  // still owns the trip, so two parallel creates cannot both pass the cap and a transfer in between writes nothing.
  const create = async (handle: Db): Promise<{ status: number; body: unknown }> => {
    const out = await withTripWriteLock(handle, tripId, c.get('dbUserId'), 'owner', async (t) => {
      if ((await countExpenses(t, tripId)) >= MAX_EXPENSES_PER_TRIP) {
        return { status: 422, body: invalidBody(c, '', 'too_many_expenses', `a trip holds at most ${MAX_EXPENSES_PER_TRIP} expenses`, { maximum: MAX_EXPENSES_PER_TRIP }) };
      }
      if (body.transit_id != null && !(await getTransit(t, tripId, body.transit_id))) {
        return { status: 422, body: invalidBody(c, 'transit_id', 'transit_not_in_trip', 'must be a transit leg of this trip') };
      }
      const expense = await createExpense(t, tripId, body);
      const response: ApiResponse = { success: true, data: expense };
      return { status: 201, body: response, location: locationOf('trips', tripId, 'expenses', expense.id) };
    });
    if (out.kind === 'gone') return { status: 409, body: problemBody(409, 'conflict', { error: 'Conflict' }) };
    if (out.kind === 'not_writer') return { status: 404, body: problemBody(404, 'not_found', { error: 'Trip not found' }) };
    return out.value;
  };

  const key = readIdempotencyKey(c);
  if (key.kind === 'invalid') return invalidKeyResponse(c);
  if (key.kind === 'key') return respondIdempotent(c, db, c.get('dbUserId'), key.value, body, create);
  const result = await create(db);
  return sendCreateResult(c, result);
});

/** PATCH /api/trips/:tripId/expenses/:expenseId. If-Match honoured (SV-04). */
budgetRoute.patch('/expenses/:expenseId', writeLimit, zValidator('json', UpdateExpenseSchema), async (c) => {
  const tripId = await ownedTrip(c);
  if (typeof tripId !== 'number') return tripId;
  const id = expenseId(c);
  if (typeof id !== 'number') return id;
  const pre = optionalIfMatch(c);
  if (pre instanceof Response) return pre;
  const db = c.get('db');
  const body = c.req.valid('json');
  if (body.transit_id != null && !(await getTransit(db, tripId, body.transit_id))) {
    return invalid(c, 'transit_id', 'transit_not_in_trip', 'must be a transit leg of this trip');
  }
  const updated = await updateExpense(db, tripId, id, body, pre.expected);
  if (!updated) {
    const gone = () => notFound(c, 'Expense');
    return pre.expected !== null ? staleOrGone(c, db, { kind: 'expense', id, tripId }, gone) : gone();
  }
  setEtag(c, updated.version);
  const response: ApiResponse = { success: true, data: updated };
  return c.json(response);
});

/** DELETE /api/trips/:tripId/expenses/:expenseId. If-Match honoured (SV-04). */
budgetRoute.delete('/expenses/:expenseId', writeLimit, async (c) => {
  const tripId = await ownedTrip(c);
  if (typeof tripId !== 'number') return tripId;
  const id = expenseId(c);
  if (typeof id !== 'number') return id;
  const pre = optionalIfMatch(c);
  if (pre instanceof Response) return pre;
  const db = c.get('db');
  if (!(await deleteExpense(db, tripId, id, pre.expected))) {
    // Review round 3, item 2: an expense deleted meanwhile (another tab, a replayed delete) is 404, not stale.
    const gone = () => notFound(c, 'Expense');
    return pre.expected !== null ? staleOrGone(c, db, { kind: 'expense', id, tripId }, gone) : gone();
  }
  const response: ApiResponse<never> = { success: true, message: 'Expense deleted' };
  return c.json(response);
});

export default budgetRoute;
