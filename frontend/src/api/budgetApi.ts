/**
 * Trip budget endpoints (BUDGET-01), owner only. A separate file so the shared client stays untouched; it
 * reuses the client's request(): auth header, 401 handling, ApiError with validation issues.
 */

import { request } from './client';
import type { BudgetExpense, BudgetRate } from '@/modules/budgetSummary';

export interface BudgetState {
  /** null until the owner picks the trip's main currency. */
  base_currency: string | null;
  rates: BudgetRate[];
  /**
   * Version of the main currency and the rates together (SV-04), null while there is no budget yet. Sent back as If-Match
   * on the next budget or rate write, so a change made in another tab is refused (409 stale_trip) instead of overwritten.
   */
  version?: number | null;
}

export type ExpenseInput = Omit<BudgetExpense, 'id' | 'version'>;

export interface BudgetApi {
  getBudget(tripId: string): Promise<BudgetState>;
  /** `version`: the budget's version this change is based on (If-Match, SV-04); left out, the last write wins. */
  setBaseCurrency(tripId: string, currency: string, version?: number): Promise<BudgetState>;
  /** `onVersion` gets the budget's new version (the answer's ETag): a rate is part of the budget's version. */
  setRate(tripId: string, currency: string, rateE8: number, asOf: string, version?: number, onVersion?: (v: number) => void): Promise<BudgetRate>;
  deleteRate(tripId: string, currency: string, version?: number, onVersion?: (v: number) => void): Promise<void>;
  listExpenses(tripId: string): Promise<BudgetExpense[]>;
  createExpense(tripId: string, data: ExpenseInput): Promise<BudgetExpense>;
  /** `version`: the expense's version this edit is based on (If-Match, SV-04). */
  updateExpense(tripId: string, id: number, data: Partial<ExpenseInput>, version?: number): Promise<BudgetExpense>;
  deleteExpense(tripId: string, id: number, version?: number): Promise<void>;
}

const t = (tripId: string) => `/trips/${encodeURIComponent(tripId)}`;

export const realBudgetApi: BudgetApi = {
  getBudget: (tripId) => request<BudgetState>(`${t(tripId)}/budget`),
  setBaseCurrency: (tripId, currency, version) =>
    request<BudgetState>(`${t(tripId)}/budget`, { method: 'PUT', body: { base_currency: currency }, ifMatch: version }),
  setRate: (tripId, currency, rateE8, asOf, version, onVersion) =>
    request<BudgetRate>(`${t(tripId)}/budget/rates/${encodeURIComponent(currency)}`, {
      method: 'PUT',
      body: { rate_e8: rateE8, as_of: asOf },
      ifMatch: version,
      onVersion,
    }),
  deleteRate: (tripId, currency, version, onVersion) =>
    request<void>(`${t(tripId)}/budget/rates/${encodeURIComponent(currency)}`, { method: 'DELETE', ifMatch: version, onVersion }),
  listExpenses: (tripId) => request<BudgetExpense[]>(`${t(tripId)}/expenses`),
  createExpense: (tripId, data) => request<BudgetExpense>(`${t(tripId)}/expenses`, { method: 'POST', body: data }),
  updateExpense: (tripId, id, data, version) =>
    request<BudgetExpense>(`${t(tripId)}/expenses/${id}`, { method: 'PATCH', body: data, ifMatch: version }),
  deleteExpense: (tripId, id, version) => request<void>(`${t(tripId)}/expenses/${id}`, { method: 'DELETE', ifMatch: version }),
};
