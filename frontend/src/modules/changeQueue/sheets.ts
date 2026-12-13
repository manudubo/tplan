/**
 * The three sheets of the Today card's quick actions (WP-11): add a place here, add an expense, edit a note. Each is the
 * app's Sheet (modules/sheet.ts: a bottom sheet on phones, the primary button fixed above the keyboard) and each ends in one
 * tap that KEEPS the change on the phone (the outbox) and lets the queue send it; none of them needs the network.
 *
 * Location (Add a place here): the reason is written in the sheet before anything is asked; the browser's prompt appears only
 * after the person taps "Use my location" (a user gesture), once, with no cache (geo.ts). The reading stays in this sheet: it
 * is not stored, and it leaves the phone only as the new place's coordinates if the person taps Add place. Denied,
 * unavailable, timed out and unsupported are each a sentence, and the place can always be added by name or from the editor.
 */
import '@/i18n/areas/queue';
import '@/styles/change-queue.css';
import { locale as activeLocale, t } from '@/i18n';
import { openSheet } from '@/modules/sheet';
import { withFieldAttrs } from '@/modules/formAttrs';
import { convertMinor, formatMoney, listCurrencies, moneyLocale, parseAmount, type ParseFailure } from '@/modules/money';
import { CATEGORIES, type BudgetRate, type Category } from '@/modules/budgetSummary';
import { showToast } from '@/modules/toast';
import { announceToScreenReader } from '@/modules/utils';
import type { TodayWhere } from './context';
import { EnqueueError, type QueueController } from './index';
import { locateOnce, type GeoFailure, type GeoResult } from './geo';
import { categoryLabel } from './status';

export interface SheetEnv {
  controller: QueueController;
  tripId: string;
  where: TodayWhere;
  /** YYYY-MM-DD, the day the expense was paid. */
  today: string;
  baseCurrency: string | null;
  rates: readonly BudgetRate[];
  opener: HTMLElement | null;
  /** Link of the editor, for the place the sheet could not add. */
  editorHref: string;
  isOnline?: () => boolean;
  locate?: () => Promise<GeoResult>;
}

const CURRENCY_KEY = 'travelmap.queue.currency';
const CATEGORY_KEY = 'travelmap.queue.category';

function remembered(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function remember(key: string, value: string): void {
  try { window.localStorage.setItem(key, value); } catch { /* storage blocked: the default is used next time */ }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function field(labelText: string, input: HTMLElement, id: string): HTMLElement {
  const group = el('div', 'form-group');
  const label = el('label', undefined, labelText);
  label.htmlFor = id;
  input.id = id;
  group.append(label, input);
  return group;
}

function submitButton(label: string): HTMLButtonElement {
  const b = el('button', 'btn btn-primary cq-submit', label);
  b.type = 'button';
  return b;
}

/** What to say when the change could not even be kept on the phone. */
function keepError(err: unknown): string {
  return err instanceof EnqueueError && err.kind === 'quota' ? t('queue.status.storageFull') : t('queue.status.storageOff');
}

function afterKept(env: SheetEnv, waitingMessage: string): void {
  const online = (env.isOnline ?? ((): boolean => navigator.onLine !== false))();
  if (!online) {
    showToast(waitingMessage, 'success');
    announceToScreenReader(waitingMessage);
  }
}

const GEO_KEYS = {
  denied: 'queue.add.denied',
  unavailable: 'queue.add.unavailable',
  timeout: 'queue.add.timeout',
  unsupported: 'queue.add.unsupported',
} as const satisfies Record<GeoFailure, 'queue.add.denied' | 'queue.add.unavailable' | 'queue.add.timeout' | 'queue.add.unsupported'>;

// ---------------------------------------------------------------------------
// Add a place here
// ---------------------------------------------------------------------------

export function openAddHere(env: SheetEnv): void {
  const locate = env.locate ?? locateOnce;
  let pin: { lat: number; lng: number; accuracyM: number } | null = null;
  let busy = false;

  const body = el('div', 'cq-sheet');
  body.append(el('p', 'cq-where', t('queue.add.where', { day: env.where.dayLabel, city: env.where.city })));
  const name = withFieldAttrs(el('input'), 'title');
  name.type = 'text';
  name.maxLength = 255;
  name.required = true;
  body.append(field(t('queue.add.name'), name, 'cq-add-name'));

  const reason = el('p', 'form-hint cq-reason');
  reason.id = 'cq-add-reason';
  reason.append(el('span', undefined, t('queue.add.reason')), document.createTextNode(' '), el('span', undefined, t('queue.add.reason2')));
  const useBtn = el('button', 'btn btn-secondary cq-locate', t('queue.add.useLocation'));
  useBtn.type = 'button';
  useBtn.setAttribute('aria-describedby', 'cq-add-reason');
  const removeBtn = el('button', 'btn btn-secondary cq-unpin', t('queue.add.removePin'));
  removeBtn.type = 'button';
  removeBtn.hidden = true;
  const geoStatus = el('p', 'form-hint cq-geo-status');
  geoStatus.setAttribute('role', 'status');
  const row = el('div', 'cq-locate-row');
  row.append(useBtn, removeBtn);
  body.append(row, reason, geoStatus);

  const error = el('p', 'code-error cq-error');
  error.setAttribute('role', 'alert');
  body.append(error);
  const editor = el('a', 'cq-editor-link', t('queue.add.editor'));
  editor.href = env.editorHref;
  body.append(editor);

  const submit = submitButton(t('queue.add.submit'));
  const footer = el('div', 'cq-footer');
  footer.append(submit);

  const sheet = openSheet({ title: t('queue.add.title'), body, footer, opener: env.opener, canClose: () => !busy, initialFocus: () => name });

  const setPin = (next: typeof pin): void => {
    pin = next;
    removeBtn.hidden = next === null;
    useBtn.hidden = next !== null;
    geoStatus.textContent = next
      ? t('queue.add.located', { lat: next.lat.toFixed(5), lng: next.lng.toFixed(5), meters: next.accuracyM })
      : '';
  };

  useBtn.addEventListener('click', () => {
    if (busy) return;
    busy = true;
    error.textContent = '';
    useBtn.setAttribute('aria-busy', 'true');
    geoStatus.textContent = t('queue.add.locating');
    // The tap IS the user gesture the browser needs; the sentence above has been on screen since the sheet opened.
    void locate().then((result) => {
      busy = false;
      useBtn.removeAttribute('aria-busy');
      if (result.ok) {
        setPin({ lat: result.lat, lng: result.lng, accuracyM: result.accuracyM });
        removeBtn.focus();
      } else {
        geoStatus.textContent = '';
        error.textContent = t(GEO_KEYS[result.reason]);
      }
    });
  });
  removeBtn.addEventListener('click', () => { setPin(null); useBtn.focus(); });

  const send = (): void => {
    if (busy) return;
    const typed = name.value.trim();
    if (typed === '' && !pin) {
      error.textContent = t('queue.add.needName');
      name.focus();
      return;
    }
    busy = true;
    submit.setAttribute('aria-busy', 'true');
    const payload: Record<string, unknown> = { name: typed || t('queue.add.pinned'), order_index: env.where.placeCount };
    if (pin) { payload['lat'] = pin.lat; payload['lng'] = pin.lng; }
    void env.controller
      .enqueue({ kind: 'activity.create', tripId: env.tripId, target: { destId: env.where.destId, dayId: env.where.dayId }, payload, name: String(payload['name']) })
      .then(() => {
        busy = false;
        sheet.close();
        afterKept(env, t('queue.add.savedWaiting'));
      })
      .catch((err: unknown) => {
        busy = false;
        submit.removeAttribute('aria-busy');
        error.textContent = keepError(err);
      });
  };
  submit.addEventListener('click', send);
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
}

// ---------------------------------------------------------------------------
// Quick expense
// ---------------------------------------------------------------------------

export function expenseProblem(reason: ParseFailure): string {
  if (reason === 'too_many_decimals') return t('queue.expense.decimals');
  if (reason === 'too_large') return t('queue.expense.big');
  return t('queue.expense.bad');
}

/** The converted line under the amount, from the rates saved with the trip. Empty when no conversion applies. */
export function conversionLine(minor: number, currency: string, base: string | null, rates: readonly BudgetRate[]): string {
  if (!base || currency === base) return '';
  const rate = rates.find((r) => r.currency === currency);
  if (!rate) return t('queue.expense.noRate', { currency });
  return t('queue.expense.about', { amount: formatMoney(convertMinor(minor, currency, rate.rate_e8, base), base, moneyLocale()) });
}

export function openQuickExpense(env: SheetEnv): void {
  const locale = moneyLocale();
  let busy = false;
  // FM1-19: currency names in the page's language ("JPY - yen japonés"), like the budget and the transit editor.
  const currencies = listCurrencies(activeLocale());
  const first = remembered(CURRENCY_KEY);
  const preferred = [first, env.baseCurrency, 'JPY'].find((c): c is string => typeof c === 'string' && currencies.some((x) => x.code === c)) ?? 'JPY';

  const body = el('div', 'cq-sheet');
  const amount = withFieldAttrs(el('input'), 'amount');
  amount.type = 'text';
  amount.required = true;
  body.append(field(t('queue.expense.amount'), amount, 'cq-exp-amount'));

  const currency = el('select');
  for (const c of currencies) {
    const option = el('option', undefined, `${c.code} - ${c.name}`);
    option.value = c.code;
    currency.append(option);
  }
  currency.value = preferred;
  body.append(field(t('queue.expense.currency'), currency, 'cq-exp-currency'));

  const group = el('fieldset', 'cq-categories');
  group.append(el('legend', undefined, t('queue.expense.category')));
  const savedCategory = remembered(CATEGORY_KEY);
  const startCategory: Category = CATEGORIES.find((c) => c === savedCategory) ?? 'food';
  for (const c of CATEGORIES) {
    const label = el('label', 'cq-chip');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = 'cq-exp-category';
    radio.value = c;
    radio.checked = c === startCategory;
    label.append(radio, el('span', undefined, categoryLabel(c)));
    group.append(label);
  }
  body.append(group);

  const what = withFieldAttrs(el('input'), 'title');
  what.type = 'text';
  what.maxLength = 255;
  body.append(field(t('queue.expense.what'), what, 'cq-exp-what'));

  const about = el('p', 'form-hint cq-about');
  about.setAttribute('role', 'status');
  const error = el('p', 'code-error cq-error');
  error.setAttribute('role', 'alert');
  body.append(about, error);

  const submit = submitButton(t('queue.expense.submit'));
  const footer = el('div', 'cq-footer');
  footer.append(submit);
  const sheet = openSheet({ title: t('queue.expense.title'), body, footer, opener: env.opener, canClose: () => !busy, initialFocus: () => amount });

  const selected = (): Category => (group.querySelector<HTMLInputElement>('input:checked')?.value ?? 'food') as Category;
  const refresh = (): void => {
    const parsed = parseAmount(amount.value, currency.value, locale);
    about.textContent = parsed.ok ? conversionLine(parsed.value, currency.value, env.baseCurrency, env.rates) : '';
    error.textContent = '';
  };
  amount.addEventListener('input', refresh);
  currency.addEventListener('change', refresh);

  const send = (): void => {
    if (busy) return;
    const parsed = parseAmount(amount.value, currency.value, locale);
    if (!parsed.ok) {
      error.textContent = expenseProblem(parsed.reason);
      amount.focus();
      return;
    }
    busy = true;
    submit.setAttribute('aria-busy', 'true');
    const category = selected();
    remember(CURRENCY_KEY, currency.value);
    remember(CATEGORY_KEY, category);
    const description = what.value.trim() || categoryLabel(category);
    void env.controller
      .enqueue({
        kind: 'expense.create',
        tripId: env.tripId,
        target: {},
        payload: { kind: 'actual', category, description, amount_minor: parsed.value, currency: currency.value, paid_on: env.today },
        name: description,
      })
      .then(() => {
        busy = false;
        sheet.close();
        afterKept(env, t('queue.expense.savedWaiting'));
      })
      .catch((err: unknown) => {
        busy = false;
        submit.removeAttribute('aria-busy');
        error.textContent = keepError(err);
      });
  };
  submit.addEventListener('click', send);
  amount.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
}

// ---------------------------------------------------------------------------
// Edit note
// ---------------------------------------------------------------------------

export interface NoteTarget {
  actId: string;
  name: string;
  notes: string | null;
  version: number | null;
}

export function openEditNote(env: SheetEnv, target: NoteTarget): void {
  let busy = false;
  const body = el('div', 'cq-sheet');
  const area = withFieldAttrs(el('textarea'), 'note');
  area.rows = 5;
  area.value = target.notes ?? '';
  body.append(field(t('queue.note.label', { name: target.name }), area, 'cq-note-text'));
  const error = el('p', 'code-error cq-error');
  error.setAttribute('role', 'alert');
  body.append(error);
  const submit = submitButton(t('queue.note.submit'));
  const footer = el('div', 'cq-footer');
  footer.append(submit);
  const sheet = openSheet({ title: t('queue.note.title'), body, footer, opener: env.opener, canClose: () => !busy, initialFocus: () => area });

  submit.addEventListener('click', () => {
    if (busy) return;
    const next = area.value.trim();
    const before = (target.notes ?? '').trim();
    if (next === before) {
      error.textContent = t('queue.note.unchanged');
      return;
    }
    // One waiting note per place: a second would be sent on top of the first one's version.
    if (env.controller.snapshot().entries.some((e) => e.kind === 'activity.update' && e.target.actId === target.actId)) {
      error.textContent = t('queue.note.pending');
      return;
    }
    busy = true;
    submit.setAttribute('aria-busy', 'true');
    void env.controller
      .enqueue({
        kind: 'activity.update',
        tripId: env.tripId,
        target: { destId: env.where.destId, dayId: env.where.dayId, actId: target.actId },
        payload: { notes: next === '' ? null : next },
        ifMatch: target.version,
        base: { notes: target.notes ?? null },
        name: target.name,
      })
      .then(() => {
        busy = false;
        sheet.close();
        afterKept(env, t('queue.note.savedWaiting'));
      })
      .catch((err: unknown) => {
        busy = false;
        submit.removeAttribute('aria-busy');
        error.textContent = keepError(err);
      });
  });
}
