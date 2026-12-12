/**
 * Budget tab (BUDGET-01): the trip's main currency, manual exchange rates, planned and actual expenses, the
 * totals with a planned-versus-actual summary, a square-bar chart and its table. Owner only; the data lives in
 * its own endpoints (api/budgetApi.ts) and never in the trip or the public share.
 *
 * Money is parsed and converted by modules/money.ts and modules/budgetSummary.ts (integers only). The locale is
 * injected so tests are not tied to the machine's language.
 *
 * Currency is asked once. The main currency saves as soon as it is chosen. An expense is in the main currency
 * (shown as a suffix of the amount) unless "Different currency?" is opened, which asks for that currency and
 * the rate of the day right there; the "Exchange rates" section only lists the rates already entered.
 */

import { formatDay, lazyMessages, locale as activeLocale, plural, t as tr } from '@/i18n';
import '@/styles/budget.css';
import { saveErrorText } from '@/modules/serverIssues';
import { realBudgetApi, type BudgetApi, type BudgetState } from '@/api/budgetApi';
import {
  formatAmountInput,
  formatMoney,
  formatRate,
  listCurrencies,
  moneyLocale,
  parseAmount,
  parseRate,
  type ParseFailure,
} from '@/modules/money';
import {
  CATEGORIES,
  standing,
  summarize,
  type BudgetExpense,
  type BudgetRate,
  type Category,
  type Kind,
} from '@/modules/budgetSummary';
import { takeBudgetPrefill, type BudgetPrefill } from '@/modules/budgetPrefill';
import { buildBudgetCsv, csvFileName, saveCsv } from '@/modules/budgetCsv';
import { describeTransitName } from '@/modules/transits';
import { isTempId, versionArg, type ETransit } from '../model';
import { h, icon, announce } from '../ui/h';
import { field } from '../ui/fields';
import { genericSaveError } from '../formHelpers';
import { buildBudgetChart, buildBudgetTable, CATEGORY_LABEL, differenceText } from '../ui/budgetChart';
import type { MountedView, ViewCtx } from './types';
import { withFieldAttrs } from '@/modules/formAttrs';
import { suggestedBudgetCurrency } from '@/modules/budgetCurrency';

export interface BudgetViewDeps {
  api?: BudgetApi;
  /** BCP 47 tag used for every number and currency shown or typed. */
  locale?: string;
  /** Today as YYYY-MM-DD (the default date of a new rate). */
  today?: () => string;
  /** Receives the CSV file (name and text); the default saves it through the browser. Injected so tests read the text. */
  download?: (fileName: string, content: string) => void;
}

const KIND_LABEL: Readonly<Record<Kind, string>> = lazyMessages<Kind>({ planned: 'editor.budget.kind.planned', actual: 'editor.budget.kind.actual' });

/** A stored YYYY-MM-DD as a calendar day in the interface language ("2 Mar 2026" / "2 mar 2026"); the raw text if it is not a date. */
const dayText = (iso: string): string => formatDay(iso, { day: 'numeric', month: 'short', year: 'numeric' }) || iso;

function localToday(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const PARSE_MESSAGE: Readonly<Record<ParseFailure, string>> = lazyMessages<ParseFailure>({
  empty: 'editor.budget.parse.empty',
  invalid: 'editor.budget.parse.invalid',
  too_many_decimals: 'editor.budget.parse.decimals',
  too_large: 'editor.budget.parse.large',
  not_positive: 'editor.budget.parse.positive',
});

/** A failed budget call: the shared 422 translation (FP-15) and the budget's own sentences for 404 and 429. */
export function budgetServerMessage(err: unknown): string {
  return saveErrorText(err, {
    invalid: (details) => `${details}.`,
    // 409 stale_trip (SV-04): the budget or the expense changed in another tab or device since this view loaded it. The same
    // with API_STATUS_V2 is a 412 (BE-08 point 7, phase A: both read the same).
    status: { 404: tr('editor.budget.err404'), 409: tr('editor.queue.stale'), 412: tr('editor.queue.stale'), 429: tr('editor.budget.err429') },
    other: genericSaveError(),
  });
}

export function mountBudgetView(ctx: ViewCtx, deps: BudgetViewDeps = {}): MountedView {
  const api = deps.api ?? realBudgetApi;
  const locale = deps.locale ?? moneyLocale();
  const today = deps.today ?? localToday;
  const download = deps.download ?? saveCsv;
  const tripId = ctx.store.trip.id;
  // Currency names follow the interface language; numbers follow the injected locale.
  const currencies = listCurrencies(activeLocale());

  let destroyed = false;
  let base: string | null = null;
  let rates: BudgetRate[] = [];
  /** The budget's version as last read or saved (SV-04), sent as If-Match; null or unknown sends none. */
  let budgetVersion: number | null = null;
  const keepBudgetVersion = (v: number) => { budgetVersion = v; };
  // A rate is part of the budget's version: say which one was seen, keep the one answered. Unknown (an older backend, a
  // fake): no version argument at all, the write is unconditional as before.
  const putRate = (code: string, rateE8: number, asOf: string) => (budgetVersion === null
    ? api.setRate(tripId, code, rateE8, asOf)
    : api.setRate(tripId, code, rateE8, asOf, budgetVersion, keepBudgetVersion));
  const dropRate = (code: string) => (budgetVersion === null
    ? api.deleteRate(tripId, code)
    : api.deleteRate(tripId, code, budgetVersion, keepBudgetVersion));
  let expenses: BudgetExpense[] = [];
  let editingId: number | null = null;
  let foreign = false;
  let savingBase = false;
  // A leg's "Add to budget" staged this; it fills the form once, as soon as there is a main currency to spend in.
  let prefill: BudgetPrefill | null = takeBudgetPrefill();

  const status = h('p', { class: 'form-hint', id: 'budget-status', attrs: { role: 'status' } });
  const loadError = h('div', { class: 'te-banner te-banner--error', id: 'budget-load-error', hidden: true, attrs: { role: 'alert' } });
  const content = h('div', { class: 'bd-content', hidden: true });

  const say = (msg: string) => { status.textContent = msg; announce(msg); };

  const currencyOptions = (select: HTMLSelectElement, selected: string, withPlaceholder = false) => {
    select.replaceChildren();
    if (withPlaceholder) select.append(h('option', { value: '', text: tr('editor.budget.chooseCurrency') }));
    for (const c of currencies) select.append(h('option', { value: c.code, text: `${c.code} - ${c.name}` }));
    select.value = selected;
  };

  // ---- main currency -------------------------------------------------------------------------------
  const baseSelect = h('select', { id: 'budget-base', name: 'base_currency' });
  const fBase = field(tr('editor.budget.mainCurrency'), baseSelect, { hint: tr('editor.budget.mainCurrencyHint') });
  const baseNote = h('p', { class: 'form-hint', id: 'budget-base-note' });

  baseSelect.addEventListener('change', async () => {
    const code = baseSelect.value;
    if (!code || code === base || savingBase) return;
    fBase.setError(null);
    savingBase = true;
    try {
      const next: BudgetState = await api.setBaseCurrency(tripId, code, ...versionArg({ version: budgetVersion ?? undefined }));
      if (destroyed) return;
      base = next.base_currency;
      rates = next.rates;
      budgetVersion = next.version ?? null;
      setForeign(false);
      say(tr('editor.budget.mainSet', { code }));
      renderAll();
    } catch (err) {
      fBase.setError(budgetServerMessage(err));
      baseSelect.value = base ?? '';
    } finally {
      savingBase = false;
    }
  });

  // ---- expense form ----------------------------------------------------------------------------------------
  const kindSel = h('select', { id: 'expense-kind', name: 'kind' },
    h('option', { value: 'planned', text: KIND_LABEL.planned }), h('option', { value: 'actual', text: KIND_LABEL.actual }));
  const catSel = h('select', { id: 'expense-category', name: 'category' },
    ...CATEGORIES.map((c) => h('option', { value: c, text: CATEGORY_LABEL[c] })));
  const descIn = withFieldAttrs(h('input', { type: 'text', id: 'expense-description', name: 'description', maxLength: 255, placeholder: tr('editor.budget.exampleDesc') }), 'title');
  const amountIn = withFieldAttrs(h('input', { type: 'text', id: 'expense-amount', name: 'amount', placeholder: '0' }), 'amount');
  const curSel = h('select', { id: 'expense-currency', name: 'currency' });
  const dateIn = h('input', { type: 'date', id: 'expense-date', name: 'paid_on' });
  // The transit leg this expense pays for: only saved legs can be linked, and the field is absent while the trip has none.
  const legSel = h('select', { id: 'expense-leg', name: 'transit_id' });

  const fKind = field(tr('editor.budget.type'), kindSel);
  const fCat = field(tr('editor.budget.category'), catSel);
  const fDesc = field(tr('editor.budget.description'), descIn);
  const fAmount = field(tr('editor.budget.amount'), amountIn);
  // The amount carries its currency as a suffix; the currency is only asked for when it is not the main one.
  const suffix = h('span', { class: 'bd-suffix', id: 'expense-suffix', attrs: { 'aria-hidden': 'true' } });
  const amountWrap = h('div', { class: 'bd-amount' });
  fAmount.el.insertBefore(amountWrap, amountIn);
  amountWrap.append(amountIn, suffix);
  const amountLabel = fAmount.el.querySelector('label')!;
  const rateIn = withFieldAttrs(h('input', { type: 'text', id: 'expense-rate', name: 'rate', placeholder: formatRate(660000, locale) }), 'amount');
  const fCur = field(tr('editor.budget.currency'), curSel);
  const fRate = field(tr('editor.budget.rate'), rateIn);
  const rateHint = h('p', { class: 'form-hint', id: 'expense-rate-hint' });
  fRate.el.insertBefore(rateHint, fRate.el.querySelector('.field-error'));
  rateIn.setAttribute('aria-describedby', `${rateHint.id} ${rateIn.id}-error`);
  const foreignBtn = h('button', { type: 'button', class: 'btn-link bd-foreign-toggle', id: 'expense-foreign-toggle', text: tr('editor.budget.differentCurrency'), attrs: { 'aria-expanded': 'false', 'aria-controls': 'expense-foreign' } });
  const foreignEl = h('div', { class: 'bd-foreign', id: 'expense-foreign', hidden: true }, h('div', { class: 'form-row' }, fCur.el, fRate.el));
  const fDate = field(tr('editor.budget.dateOptional'), dateIn);
  const fLeg = field(tr('editor.budget.leg'), legSel);
  const allFields = () => [fDesc, fAmount, fCur, fRate, fKind, fCat, fDate, fLeg];
  const formError = h('p', { class: 'field-error', id: 'expense-form-error', hidden: true, attrs: { role: 'alert' } });
  const submitBtn = h('button', { type: 'submit', class: 'btn btn-primary', id: 'expense-save', text: tr('editor.budget.addExpense') });
  const cancelBtn = h('button', { type: 'button', class: 'btn btn-secondary', id: 'expense-cancel', text: tr('common.cancel'), hidden: true });
  const formTitle = h('summary', { class: 'bd-fold-title', id: 'expense-form-title', text: tr('editor.budget.addTitle') });

  const form = h('form', { class: 'te-form bd-form', id: 'expense-form', noValidate: true },
    h('div', { class: 'form-row' }, fKind.el, fCat.el),
    fDesc.el,
    fAmount.el,
    foreignBtn,
    foreignEl,
    fDate.el,
    fLeg.el,
    formError,
    h('div', { class: 'te-actions te-actions--sticky' }, submitBtn, cancelBtn),
  );

  /** Open or close the "Different currency?" part; closing goes back to the main currency. */
  function setForeign(on: boolean, code = ''): void {
    foreign = on;
    foreignEl.hidden = !on;
    foreignBtn.setAttribute('aria-expanded', String(on));
    if (on) {
      if (code) curSel.value = code;
      prefillRate();
    } else {
      curSel.value = '';
      rateIn.value = '';
    }
    syncCurrency();
  }

  /** A rate already entered for the chosen currency is offered again, not asked a second time. */
  function prefillRate(): void {
    const stored = rates.find((r) => r.currency === curSel.value);
    rateIn.value = stored ? formatRate(stored.rate_e8, locale) : '';
  }

  /** The suffix, the labels and the rate hint follow the currency the expense is in. */
  function syncCurrency(): void {
    const code = foreign && curSel.value ? curSel.value : base ?? '';
    suffix.textContent = code;
    amountLabel.textContent = code ? tr('editor.budget.amountIn', { code }) : tr('editor.budget.amount');
    foreignBtn.textContent = foreign && base ? tr('editor.budget.useBase', { base }) : tr('editor.budget.differentCurrency');
    const other = curSel.value;
    rateHint.textContent = base && other ? tr('editor.budget.rateHint', { base, other }) : '';
  }

  foreignBtn.addEventListener('click', () => {
    setForeign(!foreign);
    if (foreign) curSel.focus();
    else amountIn.focus();
  });
  curSel.addEventListener('change', () => { prefillRate(); syncCurrency(); });

  function resetForm(): void {
    editingId = null;
    descIn.value = '';
    amountIn.value = '';
    dateIn.value = '';
    legSel.value = '';
    setForeign(false);
    for (const f of allFields()) f.setError(null);
    formError.hidden = true;
    submitBtn.textContent = tr('editor.budget.addExpense');
    cancelBtn.hidden = true;
    formTitle.textContent = tr('editor.budget.addTitle');
  }

  cancelBtn.addEventListener('click', () => { resetForm(); descIn.focus(); });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!base) return;
    for (const f of allFields()) f.setError(null);
    formError.hidden = true;
    const description = descIn.value.trim();
    const currency = foreign ? curSel.value : base;
    const invalid: HTMLElement[] = [];
    if (!description) { fDesc.setError(tr('editor.budget.enterDesc')); invalid.push(descIn); }
    const parsed = parseAmount(amountIn.value, currency || base, locale);
    if (!parsed.ok) { fAmount.setError(PARSE_MESSAGE[parsed.reason]); invalid.push(amountIn); }
    let rateE8: number | null = null;
    if (foreign) {
      if (!currency) { fCur.setError(tr('editor.budget.chooseExpenseCurrency')); invalid.push(curSel); }
      else {
        const r = parseRate(rateIn.value, locale);
        if (r.ok) rateE8 = r.value;
        else { fRate.setError(r.reason === 'empty' ? tr('editor.budget.enterRate', { base, currency }) : PARSE_MESSAGE[r.reason]); invalid.push(rateIn); }
      }
    }
    if (invalid.length > 0 || !parsed.ok) { invalid[0]?.focus(); return; }

    const payload = {
      kind: kindSel.value as Kind,
      category: catSel.value as Category,
      description,
      amount_minor: parsed.value,
      currency,
      paid_on: dateIn.value || null,
      transit_id: legSel.value ? Number(legSel.value) : null,
    };
    submitBtn.disabled = true;
    try {
      // The rate typed here is the rate of that currency for the whole trip: saved first, only when it changed.
      const stored = rates.find((r) => r.currency === currency);
      if (foreign && rateE8 !== null && stored?.rate_e8 !== rateE8) {
        const saved = await putRate(currency, rateE8, today());
        if (destroyed) return;
        rates = [...rates.filter((r) => r.currency !== currency), saved];
      }
      if (editingId === null) {
        const created = await api.createExpense(tripId, payload);
        if (destroyed) return;
        expenses = [...expenses, created];
        say(tr('editor.budget.added'));
      } else {
        const seen = expenses.find((x) => x.id === editingId) ?? {};
        const updated = await api.updateExpense(tripId, editingId, payload, ...versionArg(seen));
        if (destroyed) return;
        expenses = expenses.map((x) => (x.id === updated.id ? updated : x));
        say(tr('editor.budget.updated'));
      }
      resetForm();
      renderAll();
      descIn.focus();
    } catch (err) {
      formError.textContent = budgetServerMessage(err);
      formError.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  // ---- sections that are rebuilt on every change ------------------------------------------------------------------
  // Rates, the add-expense form and the chart are folds, closed until needed: the step was ~3800px tall on a phone.
  const addEl = h('details', { class: 'bd-fold', id: 'budget-add' }, formTitle, form);
  const summaryEl = h('section', { class: 'bd-section', id: 'budget-summary', attrs: { 'aria-labelledby': 'budget-summary-title' } });
  const ratesEl = h('details', { class: 'bd-fold', id: 'budget-rates' });
  const listEl = h('section', { class: 'bd-section', id: 'budget-expenses', attrs: { 'aria-labelledby': 'budget-list-title' } });
  const chartEl = h('details', { class: 'bd-fold', id: 'budget-breakdown' });

  function renderSummary(): void {
    summaryEl.replaceChildren(h('h3', { class: 'te-h3', id: 'budget-summary-title', text: tr('editor.budget.summaryTitle') }));
    if (!base) return;
    const s = summarize(base, expenses, rates);
    const row = (label: string, value: string, id: string) =>
      h('div', { class: 'bd-total' }, h('dt', { text: label }), h('dd', { id, text: value }));
    summaryEl.append(
      h('dl', { class: 'bd-totals' },
        row(tr('editor.budget.kind.planned'), formatMoney(s.planned, base, locale), 'total-planned'),
        row(tr('editor.budget.kind.actual'), formatMoney(s.actual, base, locale), 'total-actual'),
        row(tr('editor.budget.result'), s.planned === 0n && s.actual === 0n ? tr('editor.budget.noneCounted') : differenceText(s.difference, base, locale), 'total-difference'),
      ),
    );
    summaryEl.dataset['standing'] = standing(s.difference);
    for (const g of s.uncounted) {
      summaryEl.append(h('p', { class: 'form-hint bd-uncounted', text: plural('editor.budget.uncounted', g.count, { currency: g.currency }) }));
    }
  }

  function renderRates(): void {
    ratesEl.replaceChildren(h('summary', { class: 'bd-fold-title', id: 'budget-rates-title', text: tr('editor.budget.ratesTitle') }));
    if (!base) return;
    const codes = rates.map((r) => r.currency).sort();
    if (codes.length === 0) {
      ratesEl.append(h('p', { class: 'form-hint', id: 'budget-rates-empty', text: tr('editor.budget.ratesEmpty', { base }) }));
      return;
    }
    ratesEl.append(h('p', { class: 'form-hint', text: tr('editor.budget.ratesHelp', { base }) }));
    const list = h('ul', { class: 'bd-rates' });
    for (const code of codes) list.append(rateRow(code));
    ratesEl.append(list);
  }

  function rateRow(code: string): HTMLElement {
    const stored = rates.find((r) => r.currency === code);
    const input = withFieldAttrs(h('input', { type: 'text', id: `rate-${code}`, value: stored ? formatRate(stored.rate_e8, locale) : '' }), 'amount');
    const when = h('input', { type: 'date', id: `rate-date-${code}`, value: stored?.as_of ?? today() });
    const fRate = field(tr('editor.budget.rateEquals', { code, base: base ?? '' }), input);
    const fWhen = field(tr('editor.budget.rateDate'), when);
    const save = h('button', { type: 'button', class: 'btn btn-secondary', id: `rate-save-${code}`, text: tr('editor.budget.saveRate'), attrs: { 'aria-label': tr('editor.budget.saveRateLabel', { code }) } });
    const remove = stored
      ? h('button', { type: 'button', class: 'btn btn-secondary', id: `rate-remove-${code}`, text: tr('editor.budget.removeRate'), attrs: { 'aria-label': tr('editor.budget.removeRateLabel', { code }) } })
      : null;
    const state = h('p', { class: 'form-hint', text: stored ? tr('editor.budget.rateSaved', { code, rate: formatRate(stored.rate_e8, locale), base: base ?? '', date: dayText(stored.as_of) }) : '' });

    save.addEventListener('click', async () => {
      fRate.setError(null); fWhen.setError(null);
      const parsed = parseRate(input.value, locale);
      if (!parsed.ok) { fRate.setError(PARSE_MESSAGE[parsed.reason]); input.focus(); return; }
      if (!when.value) { fWhen.setError(tr('editor.budget.chooseRateDate')); when.focus(); return; }
      save.disabled = true;
      try {
        const saved = await putRate(code, parsed.value, when.value);
        if (destroyed) return;
        rates = [...rates.filter((r) => r.currency !== code), saved];
        say(tr('editor.budget.rateSavedSay', { code }));
        renderAll();
      } catch (err) {
        fRate.setError(budgetServerMessage(err));
        save.disabled = false;
      }
    });
    remove?.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        await dropRate(code);
        if (destroyed) return;
        rates = rates.filter((r) => r.currency !== code);
        say(tr('editor.budget.rateRemovedSay', { code }));
        renderAll();
      } catch (err) {
        fRate.setError(budgetServerMessage(err));
        remove.disabled = false;
      }
    });

    return h('li', { class: 'bd-rate' }, h('div', { class: 'form-row' }, fRate.el, fWhen.el), state, h('div', { class: 'te-actions' }, save, remove));
  }

  function renderList(): void {
    listEl.replaceChildren(h('h3', { class: 'te-h3', id: 'budget-list-title', text: tr('editor.budget.expensesTitle') }));
    if (expenses.length === 0) {
      listEl.append(h('p', { class: 'form-hint', id: 'budget-empty', text: tr('editor.budget.expensesEmpty') }));
      return;
    }
    if (base) {
      const csvBtn = h('button', { type: 'button', class: 'btn btn-secondary bd-csv', id: 'budget-csv', attrs: { 'aria-describedby': 'budget-csv-hint' } },
        icon('download', 16), h('span', { text: tr('editor.budget.csv.download') }));
      csvBtn.addEventListener('click', () => {
        if (!base) return;
        download(csvFileName(ctx.store.trip.name, today()), buildBudgetCsv(base, expenses, rates, legName));
        say(tr('editor.budget.csv.downloaded'));
      });
      listEl.append(
        h('div', { class: 'bd-csv-row' }, csvBtn),
        h('p', { class: 'form-hint bd-csv-hint', id: 'budget-csv-hint', text: tr('editor.budget.csv.hint', { base }) }),
      );
    }
    const s = base ? summarize(base, expenses, rates) : null;
    const list = h('ul', { class: 'bd-list', id: 'expense-list' });
    for (const x of expenses) {
      const own = formatMoney(x.amount_minor, x.currency, locale);
      const conv = s?.converted.get(x.id);
      let converted: string | null = null;
      if (base && x.currency !== base) converted = conv == null ? tr('editor.budget.needsRate', { currency: x.currency }) : tr('editor.budget.inBase', { amount: formatMoney(conv, base, locale), base });
      const edit = h('button', { type: 'button', class: 'btn-link', text: tr('editor.budget.edit'), attrs: { 'aria-label': tr('editor.budget.editLabel', { name: x.description }) } });
      const del = h('button', { type: 'button', class: 'btn-link', text: tr('editor.budget.delete'), attrs: { 'aria-label': tr('editor.budget.deleteLabel', { name: x.description }) } });
      edit.addEventListener('click', () => startEdit(x));
      del.addEventListener('click', async () => {
        del.disabled = true;
        try {
          await api.deleteExpense(tripId, x.id, ...versionArg(x));
          if (destroyed) return;
          expenses = expenses.filter((e) => e.id !== x.id);
          if (editingId === x.id) resetForm();
          say(tr('editor.budget.deleted', { name: x.description }));
          renderAll();
        } catch (err) {
          del.disabled = false;
          say(budgetServerMessage(err));
        }
      });
      list.append(h('li', { class: 'bd-item', attrs: { 'data-id': x.id } },
        h('div', { class: 'bd-item-main' },
          h('strong', { class: 'bd-item-name', text: x.description }),
          h('span', { class: 'bd-item-meta', text: `${KIND_LABEL[x.kind]} · ${CATEGORY_LABEL[x.category]}${x.paid_on ? ` · ${dayText(x.paid_on)}` : ''}${legName(x) ? ` · ${tr('editor.budget.legMeta', { leg: legName(x) })}` : ''}` }),
        ),
        h('div', { class: 'bd-item-amount' },
          h('span', { text: own }),
          converted ? h('span', { class: 'form-hint', text: converted }) : null,
        ),
        h('div', { class: 'bd-item-actions' }, edit, del),
      ));
    }
    listEl.append(list);
  }

  function startEdit(x: BudgetExpense): void {
    editingId = x.id;
    kindSel.value = x.kind;
    catSel.value = x.category;
    descIn.value = x.description;
    setForeign(base !== null && x.currency !== base, x.currency);
    amountIn.value = formatAmountInput(x.amount_minor, x.currency, locale);
    dateIn.value = x.paid_on ?? '';
    legSel.value = x.transit_id != null && legSel.querySelector(`option[value="${x.transit_id}"]`) ? String(x.transit_id) : '';
    submitBtn.textContent = tr('editor.budget.saveChanges');
    cancelBtn.hidden = false;
    formTitle.textContent = tr('editor.budget.editTitle');
    addEl.open = true;
    form.scrollIntoView?.({ block: 'center' });
    descIn.focus();
  }

  function renderChart(): void {
    chartEl.replaceChildren(h('summary', { class: 'bd-fold-title', id: 'budget-chart-title', text: tr('editor.budget.chartTitle') }));
    if (!base) return;
    const s = summarize(base, expenses, rates);
    if (s.planned === 0n && s.actual === 0n) {
      chartEl.append(h('p', { class: 'form-hint', id: 'budget-chart-empty', text: tr('editor.budget.chartEmpty') }));
      return;
    }
    chartEl.append(buildBudgetChart(s, { locale }), h('div', { class: 'bd-table-wrap' }, buildBudgetTable(s, { locale })));
  }

  // ---- transit legs the expense can be linked to ------------------------------------------------------------------
  const savedLegs = (): ETransit[] => ctx.store.trip.transits.filter((leg) => !isTempId(leg.id));

  /** "Train Hikari 503: Tokyo to Kyoto", the same title the route step gives the leg. */
  function legLabel(leg: ETransit): string {
    const name = (key: string) => ctx.store.dest(key)?.city_name ?? '';
    return tr('editor.transit.legTitle', { name: describeTransitName(leg), from: name(leg.from_key), to: name(leg.to_key) });
  }

  /** Name of the leg an expense is linked to, '' when it has none (or the leg is gone from the editor). */
  function legName(x: BudgetExpense): string {
    const leg = x.transit_id == null ? undefined : savedLegs().find((l) => l.id === String(x.transit_id));
    return leg ? legLabel(leg) : '';
  }

  /** Rebuild the leg choices from the editor's legs, keeping the current choice when that leg still exists. */
  function refreshLegs(): void {
    const keep = legSel.value;
    const legs = savedLegs();
    legSel.replaceChildren(h('option', { value: '', text: tr('editor.budget.noLeg') }), ...legs.map((leg) => h('option', { value: leg.id, text: legLabel(leg) })));
    legSel.value = legs.some((leg) => leg.id === keep) ? keep : '';
    fLeg.el.hidden = legs.length === 0;
    legsSeen = legSignature();
  }

  let legsSeen = '';
  const legSignature = (): string => savedLegs().map((leg) => `${leg.id}:${legLabel(leg)}`).join('|');

  function renderAll(): void {
    const hasBase = base !== null;
    refreshLegs();
    // Main currency block.
    currencyOptions(baseSelect, base ?? suggestedBase(), !hasBase);
    baseNote.textContent = hasBase && rates.length > 0
      ? tr('editor.budget.baseNoteRates')
      : hasBase ? '' : tr('editor.budget.baseNoteFirst');
    // The other-currency choice never lists the main currency (that is the default, without a question).
    const keep = curSel.value;
    curSel.replaceChildren(h('option', { value: '', text: tr('editor.budget.chooseCurrency') }));
    for (const c of currencies) if (c.code !== base) curSel.append(h('option', { value: c.code, text: `${c.code} - ${c.name}` }));
    curSel.value = keep && keep !== base && currencies.some((c) => c.code === keep) ? keep : '';
    if (foreign && !curSel.value) setForeign(false);
    syncCurrency();
    for (const el of [addEl, form, summaryEl, ratesEl, listEl, chartEl]) el.hidden = !hasBase;
    renderSummary();
    renderRates();
    renderList();
    renderChart();
    if (prefill && hasBase) applyPrefill(prefill);
  }

  function applyPrefill(draft: BudgetPrefill): void {
    prefill = null;
    resetForm();
    kindSel.value = draft.kind;
    catSel.value = draft.category;
    descIn.value = draft.description;
    dateIn.value = draft.paid_on ?? '';
    if (draft.transit_id !== null && legSel.querySelector(`option[value="${draft.transit_id}"]`)) legSel.value = String(draft.transit_id);
    if (draft.price) {
      // The leg's own price, in its own currency (asked for a rate like any other foreign amount).
      setForeign(base !== null && draft.price.currency !== base, draft.price.currency);
      amountIn.value = formatAmountInput(draft.price.minor, draft.price.currency, locale);
    }
    addEl.open = true;
    say(tr(draft.price ? 'editor.budget.prefilledPrice' : 'editor.budget.prefilled', { name: draft.description }));
    amountIn.focus();
    addEl.scrollIntoView?.({ block: 'center' });
  }

  /** Pre-filled main currency: the first stop's country currency when the picker offers it; nothing else is guessed. */
  function suggestedBase(): string {
    return suggestedBudgetCurrency(ctx.store.trip, new Set(currencies.map((c) => c.code)));
  }

  const el = h('div', { class: 'te-view te-budget' },
    h('h2', { class: 'te-h2', text: tr('editor.budget.title') }),
    h('p', { class: 'form-hint', text: tr('editor.budget.private') }),
    status,
    loadError,
    content,
  );
  content.append(
    h('section', { class: 'bd-section', id: 'budget-currency', attrs: { 'aria-labelledby': 'budget-currency-title' } },
      h('h3', { class: 'te-h3', id: 'budget-currency-title', text: tr('editor.budget.currencyTitle') }),
      fBase.el, baseNote),
    summaryEl,
    chartEl,
    ratesEl,
    addEl,
    listEl,
  );

  async function load(): Promise<void> {
    loadError.hidden = true;
    content.hidden = true;
    status.textContent = tr('editor.budget.loading');
    try {
      const [state, list] = await Promise.all([api.getBudget(tripId), api.listExpenses(tripId)]);
      if (destroyed) return;
      base = state.base_currency;
      rates = state.rates;
      budgetVersion = state.version ?? null;
      expenses = list;
      status.textContent = '';
      content.hidden = false;
      renderAll();
    } catch (err) {
      if (destroyed) return;
      status.textContent = '';
      const retry = h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'budget-retry', text: tr('common.tryAgain'), on: { click: () => void load() } });
      loadError.replaceChildren(
        h('div', { class: 'te-banner-text' }, h('strong', { text: tr('editor.budget.loadFailed') }), h('span', { text: budgetServerMessage(err) })),
        h('div', { class: 'te-banner-actions' }, retry),
      );
      loadError.hidden = false;
    }
  }
  void load();

  return {
    el,
    // The legs may change in the route step while this one is open: follow them, and only then redraw (typing is never disturbed).
    update() { if (base !== null && legSignature() !== legsSeen) { refreshLegs(); renderList(); } },
    destroy() { destroyed = true; },
  };
}
