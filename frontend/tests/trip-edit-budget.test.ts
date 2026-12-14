import { accessOf } from '@/modules/collaboration';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setLocale } from '@/i18n';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountBudgetView } from '@/pages/trip-edit/views/budgetView';
import { buildBudgetChart, buildBudgetTable } from '@/pages/trip-edit/ui/budgetChart';
import { parseHash, formatHash } from '@/pages/trip-edit/nav';
import { summarize, type BudgetExpense, type BudgetRate } from '@/modules/budgetSummary';
import { ApiError } from '@/api/client';
import type { BudgetApi, BudgetState, ExpenseInput } from '@/api/budgetApi';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';
import { stageBudgetPrefill, takeBudgetPrefill } from '@/modules/budgetPrefill';

const trip = (): ApiTrip => ({
  id: '7', user_id: '1', name: 'T', description: null, start_date: null, end_date: null,
  cover_image_url: null, is_public: false, public_slug: null, destinations: [],
});

function ctxFor(t: ApiTrip = trip()): ViewCtx {
  const api = new Proxy({}, { get: () => vi.fn(async () => ({})) }) as unknown as EditorApi;
  const store = new EditorStore(t, api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  return {
    store, go: vi.fn(), access: accessOf(null),
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew: false,
    createTrip: vi.fn(async () => {}),
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true), highlight: vi.fn(), confirmDeleteTrip: vi.fn(),
  };
}

/** In-memory budget API that mimics the server's rules the view relies on. */
function fakeApi(initial: { base?: string | null; rates?: BudgetRate[]; expenses?: BudgetExpense[] } = {}) {
  let base = initial.base ?? null;
  let rates = [...(initial.rates ?? [])];
  let expenses = [...(initial.expenses ?? [])];
  let nextId = 100;
  const api: BudgetApi = {
    getBudget: vi.fn(async (): Promise<BudgetState> => ({ base_currency: base, rates })),
    setBaseCurrency: vi.fn(async (_t, c) => { if (base !== c) rates = []; base = c; return { base_currency: base, rates }; }),
    setRate: vi.fn(async (_t, currency, rate_e8, as_of) => {
      const r = { currency, rate_e8, as_of };
      rates = [...rates.filter((x) => x.currency !== currency), r];
      return r;
    }),
    deleteRate: vi.fn(async (_t, c) => { rates = rates.filter((r) => r.currency !== c); }),
    listExpenses: vi.fn(async () => expenses),
    createExpense: vi.fn(async (_t, d: ExpenseInput) => { const e = { id: nextId++, ...d }; expenses = [...expenses, e]; return e; }),
    updateExpense: vi.fn(async (_t, id, d) => {
      const e = { ...expenses.find((x) => x.id === id)!, ...d } as BudgetExpense;
      expenses = expenses.map((x) => (x.id === id ? e : x));
      return e;
    }),
    deleteExpense: vi.fn(async (_t, id) => { expenses = expenses.filter((x) => x.id !== id); }),
  };
  return api;
}

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const text = (sel: string) => $(sel)?.textContent ?? '';

async function mount(api: BudgetApi, t?: ApiTrip) {
  const view = mountBudgetView(ctxFor(t), { api, locale: 'en', today: () => '2026-03-01' });
  document.body.append(view.el);
  await flush();
  return view;
}

async function fillExpense(v: { kind?: string; category?: string; description?: string; amount?: string; currency?: string; rate?: string }) {
  if (v.kind) $<HTMLSelectElement>('#expense-kind').value = v.kind;
  if (v.category) $<HTMLSelectElement>('#expense-category').value = v.category;
  if (v.description !== undefined) $<HTMLInputElement>('#expense-description').value = v.description;
  if (v.amount !== undefined) $<HTMLInputElement>('#expense-amount').value = v.amount;
  if (v.currency) await pickOtherCurrency(v.currency, v.rate);
  $<HTMLFormElement>('#expense-form').requestSubmit();
  await flush();
}

/** Open "Different currency?", choose `code` and (when given) type the rate, the way a person would. */
async function pickOtherCurrency(code: string, rate?: string) {
  const toggle = $<HTMLButtonElement>('#expense-foreign-toggle');
  if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
  const sel = $<HTMLSelectElement>('#expense-currency');
  sel.value = code;
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  if (rate !== undefined) $<HTMLInputElement>('#expense-rate').value = rate;
}

/** Choose the main currency the way the select does it now: by changing it. */
async function chooseBase(code: string) {
  const sel = $<HTMLSelectElement>('#budget-base');
  sel.value = code;
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  await flush();
}

beforeEach(() => { document.body.innerHTML = ''; });

const E = (id: number, o: Partial<BudgetExpense> = {}): BudgetExpense => ({
  id, kind: 'actual', category: 'food', description: 'Ramen', amount_minor: 1500, currency: 'JPY', paid_on: null, ...o,
});

describe('budget tab navigation', () => {
  it('round-trips through the URL hash', () => {
    expect(parseHash('#budget')).toEqual({ step: 'budget' });
    expect(formatHash({ step: 'budget' })).toBe('#budget');
  });
});

describe('budget view: main currency', () => {
  it('asks for the main currency first and shows nothing else', async () => {
    await mount(fakeApi());
    expect($('#budget-base')).not.toBeNull();
    expect($<HTMLFormElement>('#expense-form').hidden).toBe(true);
    expect($('#budget-summary').hidden).toBe(true);
  });

  it('saves as soon as it is chosen (no save button), announces it, then shows the form and the totals', async () => {
    const api = fakeApi();
    await mount(api);
    expect(document.querySelector('#budget-base-save')).toBeNull();
    await chooseBase('USD');
    expect(api.setBaseCurrency).toHaveBeenCalledWith('7', 'USD');
    expect($<HTMLFormElement>('#expense-form').hidden).toBe(false);
    expect(text('#total-actual')).toBe('$0.00');
    expect(text('#budget-status')).toBe('Main currency set to USD');
    expect($('#budget-status').getAttribute('role')).toBe('status');
  });

  it('does not save the placeholder, and puts the old value back when the server refuses', async () => {
    const api = fakeApi({ base: 'USD' });
    await mount(api);
    await chooseBase('');
    expect(api.setBaseCurrency).not.toHaveBeenCalled();
    (api.setBaseCurrency as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('down'));
    await chooseBase('EUR');
    expect(text('#budget-base-error')).toContain('Could not save');
    expect($<HTMLSelectElement>('#budget-base').value).toBe('USD');
  });

  it('labels every currency in English, with its code, never a mixed-language name', async () => {
    await mount(fakeApi());
    const labels = [...document.querySelectorAll<HTMLOptionElement>('#budget-base option')].map((o) => o.textContent!);
    expect(labels).toContain('USD - US Dollar');
    expect(labels).toContain('EUR - Euro');
    expect(labels.some((l) => /estadounidense|dólar|yen japon/i.test(l))).toBe(false);
  });

  it('pre-fills the currency of the first stop country (yen for Japan, euro for Portugal), nothing otherwise', async () => {
    const stop = (city: string, country: string, i: number) => ({ id: String(i), trip_id: '7', city_name: city, country, start_date: null, end_date: null, lat: null, lng: null, zoom_level: 12, order_index: i, days: [] } as unknown as ApiTrip['destinations'][number]);
    const jp = trip();
    jp.destinations = [stop('Kyoto', 'Japan', 0)];
    await mount(fakeApi(), jp);
    expect($<HTMLSelectElement>('#budget-base').value).toBe('JPY');
    document.body.innerHTML = '';
    const pt = trip();
    pt.destinations = [stop('Lisbon', 'Portugal', 0), stop('Tokyo', 'Japan', 1)];
    await mount(fakeApi(), pt);
    expect($<HTMLSelectElement>('#budget-base').value).toBe('EUR');
    document.body.innerHTML = '';
    await mount(fakeApi());
    expect($<HTMLSelectElement>('#budget-base').value).toBe('');
  });

  it('does not force the pre-filled currency: nothing is saved until the traveller picks it', async () => {
    const pt = trip();
    pt.destinations = [{ id: '1', trip_id: '7', city_name: 'Lisbon', country: 'Portugal', start_date: null, end_date: null, lat: null, lng: null, zoom_level: 12, order_index: 0, days: [] } as unknown as ApiTrip['destinations'][number]];
    const api = fakeApi();
    await mount(api, pt);
    expect($<HTMLSelectElement>('#budget-base').value).toBe('EUR');
    expect(api.setBaseCurrency).not.toHaveBeenCalled();
  });

  it('warns that changing the main currency removes the rates', async () => {
    await mount(fakeApi({ base: 'USD', rates: [{ currency: 'JPY', rate_e8: 660000, as_of: '2026-03-01' }] }));
    expect(text('#budget-base-note')).toContain('removes your saved exchange rates');
    expect(document.querySelector('#budget-base-save')).toBeNull();
  });
});

describe('budget view: expenses', () => {
  it('turns "12.50" into 1250 minor units and lists the expense', async () => {
    const api = fakeApi({ base: 'USD' });
    await mount(api);
    await fillExpense({ kind: 'planned', category: 'lodging', description: 'Hotel', amount: '12.50' });
    expect(api.createExpense).toHaveBeenCalledWith('7', { kind: 'planned', category: 'lodging', description: 'Hotel', amount_minor: 1250, currency: 'USD', paid_on: null, transit_id: null });
    expect(document.querySelectorAll('#expense-list > li')).toHaveLength(1);
    expect(text('#expense-list')).toContain('$12.50');
    expect(text('#total-planned')).toBe('$12.50');
  });

  it('JPY has no decimals: 1500 is 1500, 1.5 is refused in words', async () => {
    const api = fakeApi({ base: 'JPY' });
    await mount(api);
    await fillExpense({ description: 'Ramen', amount: '1.5' });
    expect(api.createExpense).not.toHaveBeenCalled();
    expect(text('#expense-amount-error')).toBe('Too many decimal places for this currency.');
    await fillExpense({ amount: '1,500' });
    expect(api.createExpense).toHaveBeenCalledWith('7', expect.objectContaining({ amount_minor: 1500, currency: 'JPY' }));
  });

  it('refuses a comma typed as a decimal separator in English instead of misreading it', async () => {
    const api = fakeApi({ base: 'USD' });
    await mount(api);
    await fillExpense({ description: 'x', amount: '12,5' });
    expect(api.createExpense).not.toHaveBeenCalled();
    expect($('#expense-amount').getAttribute('aria-invalid')).toBe('true');
  });

  it('refuses an empty description and an empty amount, each with its own message', async () => {
    const api = fakeApi({ base: 'USD' });
    await mount(api);
    await fillExpense({ description: '  ', amount: '' });
    expect(text('#expense-description-error')).toBe('Enter a description.');
    expect(text('#expense-amount-error')).toBe('Enter a number.');
    expect(api.createExpense).not.toHaveBeenCalled();
  });

  it('shows a server rejection inline and keeps what was typed', async () => {
    const api = fakeApi({ base: 'USD' });
    (api.createExpense as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ApiError(422, 'validation_error', 'Validation failed', [{ path: 'currency', code: 'unknown_currency', message: 'unknown currency code' }]));
    await mount(api);
    await fillExpense({ description: 'x', amount: '5' });
    expect(text('#expense-form-error')).toBe('Pick a currency from the list.'); // by code, never the server text (FP-15)
    expect($<HTMLInputElement>('#expense-description').value).toBe('x');
  });

  it('asks for the currency once: the form has no currency select until "Different currency?" is opened', async () => {
    await mount(fakeApi({ base: 'EUR' }));
    expect($('#expense-foreign').hidden).toBe(true);
    expect($('#expense-suffix').textContent).toBe('EUR');
    expect($('#expense-form label[for="expense-amount"]').textContent).toBe('Amount (EUR)');
    expect($('#expense-foreign-toggle').textContent).toBe('Different currency?');
    expect($('#expense-foreign-toggle').getAttribute('aria-expanded')).toBe('false');
    expect([...document.querySelectorAll('#expense-currency option')].some((o) => (o as HTMLOptionElement).value === 'EUR')).toBe(false);
  });

  it('reveals the currency and the rate with the hint "how many EUR for 1 USD", and the suffix follows', async () => {
    await mount(fakeApi({ base: 'EUR' }));
    await pickOtherCurrency('USD');
    expect($('#expense-foreign').hidden).toBe(false);
    expect($('#expense-suffix').textContent).toBe('USD');
    expect(text('#expense-rate-hint')).toContain('How many EUR for 1 USD');
    expect($('#expense-foreign-toggle').textContent).toBe('Use EUR instead');
    $<HTMLButtonElement>('#expense-foreign-toggle').click();
    expect($('#expense-foreign').hidden).toBe(true);
    expect($('#expense-suffix').textContent).toBe('EUR');
  });

  it('saves the typed rate first, then the expense in that currency', async () => {
    const api = fakeApi({ base: 'EUR' });
    await mount(api);
    await fillExpense({ description: 'Souvenir', amount: '20', currency: 'USD', rate: '0.92' });
    expect(api.setRate).toHaveBeenCalledWith('7', 'USD', 92000000, '2026-03-01');
    expect(api.createExpense).toHaveBeenCalledWith('7', expect.objectContaining({ currency: 'USD', amount_minor: 2000 }));
    expect((api.setRate as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]).toBeLessThan((api.createExpense as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!);
    expect(text('#total-planned')).toBe('€18.40');
    expect(text('#budget-rates')).toContain('Saved: 1 USD = 0.92 EUR');
    // the form is back on the main currency
    expect($('#expense-foreign').hidden).toBe(true);
  });

  it('prefills the rate already entered for that currency and does not save it again', async () => {
    const api = fakeApi({ base: 'EUR', rates: [{ currency: 'USD', rate_e8: 92000000, as_of: '2026-02-01' }] });
    await mount(api);
    await pickOtherCurrency('USD');
    expect($<HTMLInputElement>('#expense-rate').value).toBe('0.92');
    await fillExpense({ description: 'Taxi', amount: '10' });
    expect(api.setRate).not.toHaveBeenCalled();
    expect(api.createExpense).toHaveBeenCalledWith('7', expect.objectContaining({ currency: 'USD', amount_minor: 1000 }));
    // a rate changed in the form is saved
    await pickOtherCurrency('USD', '0.95');
    await fillExpense({ description: 'Bus', amount: '4' });
    expect(api.setRate).toHaveBeenCalledWith('7', 'USD', 95000000, '2026-03-01');
  });

  it('needs the currency and a valid rate when the currency is different, each with its message', async () => {
    const api = fakeApi({ base: 'EUR' });
    await mount(api);
    await fillExpense({ description: 'x', amount: '5' });
    $<HTMLButtonElement>('#expense-foreign-toggle').click();
    $<HTMLFormElement>('#expense-form').requestSubmit();
    await flush();
    expect(text('#expense-currency-error')).toBe('Choose the currency of this expense.');
    await pickOtherCurrency('USD', '');
    $<HTMLFormElement>('#expense-form').requestSubmit();
    await flush();
    expect(text('#expense-rate-error')).toBe('Enter the exchange rate: how many EUR for 1 USD.');
    $<HTMLInputElement>('#expense-rate').value = '0';
    $<HTMLFormElement>('#expense-form').requestSubmit();
    await flush();
    expect(text('#expense-rate-error')).toBe('Must be greater than zero.');
    expect($('#expense-rate').getAttribute('aria-invalid')).toBe('true');
    expect(api.setRate).not.toHaveBeenCalled();
  });

  it('editing a foreign expense opens the currency part with its stored rate', async () => {
    const api = fakeApi({ base: 'USD', rates: [{ currency: 'JPY', rate_e8: 660000, as_of: '2026-03-01' }], expenses: [E(1, { currency: 'JPY', amount_minor: 1500 })] });
    await mount(api);
    $<HTMLButtonElement>('#expense-list .btn-link').click();
    expect($('#expense-foreign').hidden).toBe(false);
    expect($<HTMLSelectElement>('#expense-currency').value).toBe('JPY');
    expect($<HTMLInputElement>('#expense-rate').value).toBe('0.0066');
    expect($<HTMLInputElement>('#expense-amount').value).toBe('1500');
    expect($('#expense-suffix').textContent).toBe('JPY');
  });

  it('renders hostile descriptions as text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await mount(fakeApi({ base: 'USD', expenses: [E(1, { description: evil, currency: 'USD' })] }));
    expect(document.querySelector('#expense-list img')).toBeNull();
    expect(text('#expense-list .bd-item-name')).toBe(evil);
  });

  it('edits an expense through the same form', async () => {
    const api = fakeApi({ base: 'USD', expenses: [E(1, { currency: 'USD', amount_minor: 1250, description: 'Taxi' })] });
    await mount(api);
    $<HTMLButtonElement>('#expense-list .btn-link').click();
    expect($<HTMLInputElement>('#expense-amount').value).toBe('12.50');
    expect($<HTMLButtonElement>('#expense-save').textContent).toBe('Save changes');
    await fillExpense({ amount: '20' });
    expect(api.updateExpense).toHaveBeenCalledWith('7', 1, expect.objectContaining({ amount_minor: 2000, description: 'Taxi' }));
    expect(text('#expense-list')).toContain('$20.00');
    expect($<HTMLButtonElement>('#expense-save').textContent).toBe('Add expense');
  });

  it('deletes an expense and says so', async () => {
    const api = fakeApi({ base: 'USD', expenses: [E(1, { currency: 'USD' })] });
    await mount(api);
    const del = [...document.querySelectorAll<HTMLButtonElement>('#expense-list .btn-link')].find((b) => b.textContent === 'Delete')!;
    del.click();
    await flush();
    expect(api.deleteExpense).toHaveBeenCalledWith('7', 1);
    expect(document.querySelectorAll('#expense-list > li')).toHaveLength(0);
    expect(text('#budget-empty')).toContain('No expenses yet');
    expect(text('#budget-status')).toBe('Deleted Ramen.');
  });
});

describe('budget view: rates, conversion and summary', () => {
  it('does not count a foreign expense until a rate exists, and says how to enter one', async () => {
    await mount(fakeApi({ base: 'USD', expenses: [E(1, { currency: 'JPY', amount_minor: 1500 })] }));
    expect(text('.bd-uncounted')).toBe('1 expense in JPY is not counted until you enter an exchange rate for JPY: edit it and open "Different currency?".');
    expect(text('#total-actual')).toBe('$0.00');
    expect(text('#expense-list')).toContain('Needs a JPY rate');
  });

  it('the rates section lists only rates already entered, and says so when there are none', async () => {
    await mount(fakeApi({ base: 'USD', expenses: [E(1, { currency: 'JPY' })] }));
    expect($('#rate-JPY')).toBeNull();
    expect(text('#budget-rates-empty')).toContain('No exchange rates yet');
    document.body.innerHTML = '';
    await mount(fakeApi({ base: 'USD', rates: [{ currency: 'EUR', rate_e8: 108000000, as_of: '2026-03-01' }] }));
    expect(document.querySelectorAll('#budget-rates .bd-rate')).toHaveLength(1);
    expect($('#rate-EUR')).not.toBeNull();
  });

  it('edits a listed rate (0.0066 -> 660000) and converts per line', async () => {
    const api = fakeApi({ base: 'USD', rates: [{ currency: 'JPY', rate_e8: 500000, as_of: '2026-01-01' }], expenses: [E(1, { currency: 'JPY', amount_minor: 1500 })] });
    await mount(api);
    expect(text('#total-actual')).toBe('$7.50');
    $<HTMLInputElement>('#rate-JPY').value = '0.0066';
    $<HTMLInputElement>('#rate-date-JPY').value = '2026-03-01';
    $<HTMLButtonElement>('#rate-save-JPY').click();
    await flush();
    expect(api.setRate).toHaveBeenCalledWith('7', 'JPY', 660000, '2026-03-01');
    expect(text('#total-actual')).toBe('$9.90');
    expect(text('#expense-list')).toContain('$9.90 in USD');
    expect(document.querySelector('.bd-uncounted')).toBeNull();
    expect(text('#budget-rates')).toContain('Saved: 1 JPY = 0.0066 USD, dated 1 Mar 2026.');
  });

  it('refuses an invalid rate without calling the server', async () => {
    const api = fakeApi({ base: 'USD', rates: [{ currency: 'JPY', rate_e8: 660000, as_of: '2026-03-01' }], expenses: [E(1)] });
    await mount(api);
    for (const bad of ['', '0', 'abc', '0.000000001']) {
      $<HTMLInputElement>('#rate-JPY').value = bad;
      $<HTMLButtonElement>('#rate-save-JPY').click();
      await flush();
      expect($('#rate-JPY').getAttribute('aria-invalid'), bad).toBe('true');
    }
    expect(api.setRate).not.toHaveBeenCalled();
  });

  it('removing a rate stops counting its expenses again', async () => {
    const api = fakeApi({ base: 'USD', rates: [{ currency: 'JPY', rate_e8: 660000, as_of: '2026-03-01' }], expenses: [E(1, { currency: 'JPY' })] });
    await mount(api);
    expect(text('#total-actual')).toBe('$9.90');
    $<HTMLButtonElement>('#rate-remove-JPY').click();
    await flush();
    expect(api.deleteRate).toHaveBeenCalledWith('7', 'JPY');
    expect(text('#total-actual')).toBe('$0.00');
    expect(document.querySelector('.bd-uncounted')).not.toBeNull();
  });

  it('states over / under budget in words, not by sign or colour', async () => {
    await mount(fakeApi({ base: 'USD', expenses: [
      E(1, { kind: 'planned', currency: 'USD', amount_minor: 10000 }),
      E(2, { kind: 'actual', currency: 'USD', amount_minor: 12500 }),
    ] }));
    expect(text('#total-difference')).toBe('Over budget by $25.00');
    document.body.innerHTML = '';
    await mount(fakeApi({ base: 'USD', expenses: [
      E(1, { kind: 'planned', currency: 'USD', amount_minor: 10000 }),
      E(2, { kind: 'actual', currency: 'USD', amount_minor: 9000 }),
    ] }));
    expect(text('#total-difference')).toBe('Under budget by $10.00');
  });

  it('formats through Intl with the injected locale', async () => {
    const view = mountBudgetView(ctxFor(), { api: fakeApi({ base: 'EUR', expenses: [E(1, { currency: 'EUR', amount_minor: 123456 })] }), locale: 'es', today: () => '2026-03-01' });
    document.body.append(view.el);
    await flush();
    expect(text('#total-actual').replace(/\s/g, ' ')).toBe('1234,56 €');
  });
});

describe('budget view: loading', () => {
  it('shows a retryable error when the budget cannot be loaded', async () => {
    const api = fakeApi({ base: 'USD' });
    (api.getBudget as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('down'));
    await mount(api);
    expect($('#budget-load-error').hidden).toBe(false);
    expect(text('#budget-load-error')).toContain('Could not load the budget');
    $<HTMLButtonElement>('#budget-retry').click();
    await flush();
    expect($('#budget-load-error').hidden).toBe(true);
    expect($('#budget-currency')).not.toBeNull();
  });

  it('says it is private', async () => {
    await mount(fakeApi());
    expect(document.body.textContent).toContain('never part of a shared link');
  });
});

describe('budget chart: square, not colour-only, with a table twin', () => {
  const rates: BudgetRate[] = [{ currency: 'JPY', rate_e8: 660000, as_of: '2026-03-01' }];
  const expenses: BudgetExpense[] = [
    E(1, { kind: 'planned', category: 'lodging', currency: 'USD', amount_minor: 50000 }),
    E(2, { kind: 'actual', category: 'lodging', currency: 'USD', amount_minor: 52000 }),
    E(3, { kind: 'actual', category: 'food', currency: 'JPY', amount_minor: 100000 }),
    E(4, { kind: 'planned', category: 'transport', currency: 'USD', amount_minor: 0 }),
  ];
  const s = summarize('USD', expenses, rates);

  it('draws one labelled bar per category and kind, as plain rects without rx / ry', () => {
    const fig = buildBudgetChart(s, { locale: 'en' });
    const bars = fig.querySelectorAll('svg.bd-bar');
    expect(bars).toHaveLength(10);
    for (const b of bars) {
      expect(b.getAttribute('role')).toBe('img');
      expect(b.getAttribute('aria-label')).toMatch(/^(Lodging|Transport|Food|Leisure|Other), (planned|actual): \$[\d,.]+$/);
    }
    expect(fig.querySelector('[aria-label="Lodging, actual: $520.00"]')).not.toBeNull();
    for (const r of fig.querySelectorAll('rect')) {
      expect(r.hasAttribute('rx')).toBe(false);
      expect(r.hasAttribute('ry')).toBe(false);
    }
    // The value is also visible text next to each bar.
    expect(fig.textContent).toContain('$520.00');
    expect(fig.textContent).toContain('Planned');
    expect(fig.textContent).toContain('Actual');
  });

  it('gives every category its own fill pattern, defined once', () => {
    const fig = buildBudgetChart(s, { locale: 'en', idPrefix: 'p' });
    const ids = [...fig.querySelectorAll('pattern')].map((p) => p.id).sort();
    expect(ids).toEqual(['p-cross', 'p-diagonal', 'p-dots', 'p-solid', 'p-stripes']);
    const fills = [...fig.querySelectorAll('.bd-row')].map((row) => row.querySelector('svg.bd-bar:not(.bd-swatch) rect')?.getAttribute('fill') ?? 'none');
    // Lodging (solid), transport planned 0 (no rect), food (dots).
    expect(fills[0]).toBe('url(#p-solid)');
    expect(fills[2]).toBe('url(#p-dots)');
    const swatches = [...fig.querySelectorAll('svg.bd-swatch rect')].map((r) => r.getAttribute('fill'));
    expect(new Set(swatches).size).toBe(5);
  });

  it('scales bars to the largest value; zero gets no bar; a tiny value still gets a sliver', () => {
    const tiny = summarize('USD', [E(1, { currency: 'USD', amount_minor: 100_000_000 }), E(2, { currency: 'USD', amount_minor: 1, category: 'other' })], []);
    const fig = buildBudgetChart(tiny, { locale: 'en' });
    const widths = [...fig.querySelectorAll('svg.bd-bar--actual')].map((b) => b.querySelector('rect')?.getAttribute('width') ?? null);
    // Order: lodging, transport, food (the large one), leisure, other (the sliver).
    expect(widths).toEqual([null, null, '100%', null, '1%']);
  });

  it('has a real table with every figure, difference in words, and shares that add up to 100%', () => {
    const table = buildBudgetTable(s, { locale: 'en' });
    expect([...table.querySelectorAll('thead th')].map((t) => t.textContent)).toEqual(['Category', 'Planned', 'Actual', 'Difference', 'Share of actual']);
    const rows = [...table.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((c) => c.textContent));
    // Food: 100,000 yen at 0.0066 = $660.00. Shares of the $1,180.00 actual: 520/1180 = 44.07%, 660/1180 = 55.93%.
    expect(rows[0]).toEqual(['Lodging', '$500.00', '$520.00', 'Over budget by $20.00', '44.1%']);
    expect(rows[2]).toEqual(['Food', '$0.00', '$660.00', 'Over budget by $660.00', '55.9%']);
    expect(rows[3]).toEqual(['Leisure', '$0.00', '$0.00', '-', '0%']);
    const foot = [...table.querySelectorAll('tfoot td')].map((c) => c.textContent);
    expect(foot).toEqual(['$500.00', '$1,180.00', 'Over budget by $680.00', '100%']);
    expect(table.querySelectorAll('th[scope="row"]').length).toBeGreaterThan(5);
  });

  it('the view shows the chart only once something is counted', async () => {
    await mount(fakeApi({ base: 'USD' }));
    expect($('#budget-chart-empty')).not.toBeNull();
    expect($('#budget-chart')).toBeNull();
    document.body.innerHTML = '';
    await mount(fakeApi({ base: 'USD', expenses: [E(1, { currency: 'USD' })] }));
    expect($('#budget-chart')).not.toBeNull();
    expect($('#budget-table')).not.toBeNull();
  });
});

describe('budget view in Spanish: every visible word, label and number', () => {
  beforeEach(() => { setLocale('es'); });
  afterEach(() => { setLocale('en'); });

  // User data (descriptions, currency codes) is not translated; everything else must be.
  const ENGLISH = /\b(Planned|Actual|Lodging|Transport|Food|Leisure|Other|Expenses?|Exchange rates?|Breakdown|Download|Edit|Delete|Amount|Category|Description|Currency|Share|Difference|Result|Saved|Remove|Save|Add|Over budget|Under budget|On budget|Needs a|Loading|Choose)\b/;

  const everyText = (): string => {
    const attrs = [...document.querySelectorAll('[aria-label],[title],[placeholder]')]
      .map((e) => ['aria-label', 'title', 'placeholder'].map((a) => e.getAttribute(a) ?? '').join(' '));
    const options = [...document.querySelectorAll('#budget-base option, #expense-currency option')].slice(0, 3).map((o) => o.textContent);
    return [document.body.textContent ?? '', ...attrs, ...options].join('\n');
  };

  it('the loaded step has no English left, no message key and Spanish figures and dates', async () => {
    const view = mountBudgetView(ctxFor(), {
      api: fakeApi({
        base: 'JPY',
        rates: [{ currency: 'USD', rate_e8: 15_000_000_000, as_of: '2026-03-01' }],
        expenses: [
          E(1, { description: 'Cena', amount_minor: 150000, paid_on: '2026-03-02', category: 'food' }),
          E(2, { description: 'Hotel', kind: 'planned', category: 'lodging', amount_minor: 1250, currency: 'USD', paid_on: '2026-03-01' }),
          E(3, { description: 'Regalo', category: 'other', amount_minor: 400, currency: 'EUR' }),
        ],
      }),
      today: () => '2026-03-01',
    });
    document.body.append(view.el);
    await flush();
    const all = everyText();
    expect(all).not.toMatch(ENGLISH);
    expect(all).not.toMatch(/\b(?:editor|common|collab|transit|countries)\.[a-zA-Z]+(?:\.[a-zA-Z_]+)*\b/);
    // Spanish names, in the headers, the legend, the table and the empty parts.
    for (const word of ['Presupuesto', 'Planificado', 'Real', 'Alojamiento', 'Transporte', 'Comida', 'Ocio', 'Otros', 'Desglose por categoría', 'Tipos de cambio', 'Descargar CSV', 'Parte del gasto real', 'Diferencia']) {
      expect(all).toContain(word);
    }
    // Dates in the list and the saved rate follow the language (not the ISO text).
    expect(text('#expense-list')).toContain('2 mar 2026');
    expect(text('#expense-list')).not.toContain('2026-03-02');
    document.querySelector<HTMLDetailsElement>('#budget-rates')!.open = true;
    expect(text('#budget-rates')).toContain('con fecha 1 mar 2026');
    // The table, the totals and the difference in words.
    expect(text('#budget-table')).toContain('Excedido');
    view.destroy();
  });

  it('the empty states, the load error and the form errors are Spanish', async () => {
    // No injected locale: the view takes the Spanish number format from the language, like the real page.
    const empty = mountBudgetView(ctxFor(), { api: fakeApi({ base: 'JPY' }), today: () => '2026-03-01' });
    document.body.append(empty.el);
    await flush();
    const all = everyText();
    expect($<HTMLInputElement>('#expense-rate').placeholder).toBe('0,0066');
    expect(all).toContain('Todavía no hay gastos');
    expect(all).toContain('El desglose aparece cuando se cuenta un gasto.');
    expect(all).toContain('Todavía no hay tipos de cambio');
    expect(all).not.toMatch(ENGLISH);
    $<HTMLFormElement>('#expense-form').requestSubmit();
    await flush();
    expect(everyText()).toContain('Ingresá una descripción.');
    expect(everyText()).toContain('Ingresá un número.');
    $<HTMLInputElement>('#expense-description').value = 'Cena';
    $<HTMLInputElement>('#expense-amount').value = '12,5';
    $<HTMLFormElement>('#expense-form').requestSubmit();
    await flush();
    expect(everyText()).toContain('Demasiados decimales para esta moneda.');
    empty.destroy();

    document.body.innerHTML = '';
    const failing = fakeApi();
    (failing.getBudget as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ApiError(500, 'internal', 'boom'));
    await mount(failing);
    expect(text('#budget-load-error')).toContain('No se pudo cargar el presupuesto');
  });
});

describe('budget view: prefill from a transit leg', () => {
  const draft = { kind: 'planned', category: 'transport', description: 'Train Hikari 503: Tokyo to Kyoto', paid_on: '2026-02-24', transit_id: null, price: null } as const;

  it('opens the add fold with kind, category, description and date set, the amount left to the person', async () => {
    takeBudgetPrefill();
    stageBudgetPrefill(draft);
    await mount(fakeApi({ base: 'JPY' }));
    expect($<HTMLDetailsElement>('#budget-add').open).toBe(true);
    expect($<HTMLSelectElement>('#expense-kind').value).toBe('planned');
    expect($<HTMLSelectElement>('#expense-category').value).toBe('transport');
    expect($<HTMLInputElement>('#expense-description').value).toBe(draft.description);
    expect($<HTMLInputElement>('#expense-date').value).toBe('2026-02-24');
    expect($<HTMLInputElement>('#expense-amount').value).toBe('');
    expect(document.activeElement).toBe($('#expense-amount'));
    expect(text('#budget-status')).toContain('Train Hikari 503');
    // it saves as a normal expense once the amount is typed
    const api = fakeApi({ base: 'JPY' });
    document.body.innerHTML = '';
    stageBudgetPrefill(draft);
    await mount(api);
    $<HTMLInputElement>('#expense-amount').value = '14500';
    $<HTMLFormElement>('#expense-form').requestSubmit();
    await flush();
    expect(api.createExpense).toHaveBeenCalledWith('7', expect.objectContaining({ category: 'transport', kind: 'planned', amount_minor: 14500, currency: 'JPY', paid_on: '2026-02-24' }));
  });

  it('is used once, and waits for the main currency when there is none yet', async () => {
    takeBudgetPrefill();
    stageBudgetPrefill(draft);
    await mount(fakeApi());
    expect($<HTMLInputElement>('#expense-description').value).toBe('');
    await chooseBase('EUR');
    expect($<HTMLInputElement>('#expense-description').value).toBe(draft.description);
    expect(takeBudgetPrefill()).toBeNull();
  });
});

describe('budget view: link to a transit leg', () => {
  const legTrip = (): ApiTrip => ({
    ...trip(),
    destinations: [
      { id: '5', trip_id: '7', city_name: 'Tokyo', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24', lat: 35, lng: 139, zoom_level: 12, order_index: 0, days: [] },
      { id: '6', trip_id: '7', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-24', end_date: '2026-02-27', lat: 35, lng: 135, zoom_level: 12, order_index: 1, days: [] },
    ],
    transits: [{ id: '70', trip_id: '7', from_destination_id: '5', to_destination_id: '6', mode: 'train', carrier: null, number: 'Hikari 503', from_place: null, to_place: null, depart_at: null, arrive_at: null, notes: null, order_index: 0 }],
  });
  const LEG = 'Train Hikari 503: Tokyo to Kyoto';

  it('has no leg field while the trip has no saved legs', async () => {
    await mount(fakeApi({ base: 'JPY' }));
    expect($('#expense-leg').closest('.te-field')!.hasAttribute('hidden')).toBe(true);
  });

  it('lists the legs, saves the chosen one with the expense and shows it in the list', async () => {
    const api = fakeApi({ base: 'JPY' });
    await mount(api, legTrip());
    const options = [...$<HTMLSelectElement>('#expense-leg').options].map((o) => [o.value, o.textContent]);
    expect(options).toEqual([['', 'Not for a transport'], ['70', LEG]]);
    $<HTMLSelectElement>('#expense-leg').value = '70';
    await fillExpense({ description: 'Shinkansen', amount: '14500' });
    expect(api.createExpense).toHaveBeenCalledWith('7', expect.objectContaining({ transit_id: 70, amount_minor: 14500 }));
    expect(text('#expense-list')).toContain(`For ${LEG}`);
    // the link is cleared by choosing "not for a transport" when editing
    $<HTMLButtonElement>('#expense-list .btn-link').click();
    expect($<HTMLSelectElement>('#expense-leg').value).toBe('70');
    $<HTMLSelectElement>('#expense-leg').value = '';
    await fillExpense({});
    expect(api.updateExpense).toHaveBeenCalledWith('7', 100, expect.objectContaining({ transit_id: null }));
    expect(text('#expense-list')).not.toContain('For Train');
  });

  it('an expense with no leg is saved with transit_id null', async () => {
    const api = fakeApi({ base: 'JPY' });
    await mount(api, legTrip());
    await fillExpense({ description: 'Ramen', amount: '900' });
    expect(api.createExpense).toHaveBeenCalledWith('7', expect.objectContaining({ transit_id: null }));
  });

  it('Add to budget from a priced leg fills the leg, the amount and the currency', async () => {
    takeBudgetPrefill();
    stageBudgetPrefill({ kind: 'planned', category: 'transport', description: LEG, paid_on: null, transit_id: 70, price: { minor: 1450000, currency: 'JPY' } });
    await mount(fakeApi({ base: 'JPY' }), legTrip());
    expect($<HTMLSelectElement>('#expense-leg').value).toBe('70');
    expect($<HTMLInputElement>('#expense-amount').value).toBe('1450000');
    expect(text('#budget-status')).toContain('with its price');
  });

  it('the CSV names the leg of each linked expense', async () => {
    const saved: Array<{ name: string; text: string }> = [];
    const api = fakeApi({ base: 'JPY', expenses: [E(1, { description: 'Shinkansen', transit_id: 70 }), E(2, { description: 'Ramen' })] });
    const view = mountBudgetView(ctxFor(legTrip()), { api, locale: 'en', today: () => '2026-03-01', download: (name, content) => saved.push({ name, text: content }) });
    document.body.append(view.el);
    await flush();
    $<HTMLButtonElement>('#budget-csv').click();
    const rows = saved[0]!.text.split('\r\n');
    expect(rows[0]).toMatch(/,Transport$/);
    expect(rows.find((r) => r.includes('Shinkansen'))).toMatch(new RegExp(`,"?${LEG}"?$`));
    expect(rows.find((r) => r.includes('Ramen'))).toMatch(/,1,$/);
  });
});

describe('budget view: CSV download', () => {
  async function mountWithDownload(api: BudgetApi) {
    const saved: Array<{ name: string; text: string }> = [];
    const view = mountBudgetView(ctxFor(), { api, locale: 'en', today: () => '2026-03-01', download: (name, text) => saved.push({ name, text }) });
    document.body.append(view.el);
    await flush();
    return saved;
  }

  it('has no download button until there is an expense', async () => {
    await mountWithDownload(fakeApi({ base: 'JPY' }));
    expect($('#budget-csv')).toBeNull();
  });

  it('downloads what the page shows: same rows, the rate used, announced in words', async () => {
    const saved = await mountWithDownload(fakeApi({
      base: 'JPY',
      rates: [{ currency: 'USD', rate_e8: 15_000_000_000, as_of: '2026-03-01' }],
      expenses: [E(1), E(2, { currency: 'USD', amount_minor: 1250, description: '=bad' })],
    }));
    const btn = $<HTMLButtonElement>('#budget-csv');
    expect(btn.textContent).toBe('Download CSV');
    expect(btn.getAttribute('aria-describedby')).toBe('budget-csv-hint');
    expect(text('#budget-csv-hint')).toContain('JPY');
    btn.click();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toBe('t-budget-2026-03-01.csv');
    expect(saved[0]!.text.startsWith('\uFEFF')).toBe(true);
    expect(saved[0]!.text).toContain(",Food,'=bad,12.50,USD,Actual,1875,150");
    expect(text('#budget-status')).toBe('Budget downloaded as a CSV file.');
  });

  it('keeps the CSV out of the API: no call besides the two loads', async () => {
    const api = fakeApi({ base: 'JPY', expenses: [E(1)] });
    await mountWithDownload(api);
    $<HTMLButtonElement>('#budget-csv').click();
    expect(api.getBudget).toHaveBeenCalledTimes(1);
    expect(api.listExpenses).toHaveBeenCalledTimes(1);
  });
});

describe('square corners and no emoji in the budget sources', () => {
  const files = [
    'src/pages/trip-edit/ui/budgetChart.ts',
    'src/pages/trip-edit/views/budgetView.ts',
    'src/styles/budget.css',
    'src/modules/money.ts',
    'src/modules/budgetSummary.ts',
    'src/modules/budgetCsv.ts',
    'src/api/budgetApi.ts',
  ];
  const read = (f: string) => readFileSync(resolve(__dirname, '..', f), 'utf8');

  it.each(files)('%s has no rx / ry or border-radius', (f) => {
    const src = read(f);
    expect(src).not.toMatch(/\b(rx|ry)\s*[:=]\s*['"]?[1-9]/);
    expect(src).not.toMatch(/['"]r[xy]['"]/);
    expect(src).not.toMatch(/border-radius\s*:\s*(?!0\b|0px|inherit|var\(--jp-radius\))/);
  });

  it.each(files)('%s has no emoji', (f) => {
    expect(read(f)).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
