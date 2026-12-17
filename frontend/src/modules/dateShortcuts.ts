/**
 * Date shortcuts (WP-07, docs/design/mobile-ux-v2/WP-07-dates-and-quick-create.md).
 *
 * A row of buttons above a start and an end `<input type="date">` that fill them in one tap: where the trip starts
 * (today, next Monday, next month) and how long it lasts (3 days, 5 days, 1 week, 2 weeks, or a typed number of days). The native
 * date inputs stay: the shortcuts only write their values and fire the same `input` / `change` events a pick does, so
 * every rule the page already has (min and max, the inline messages, autosave) runs unchanged.
 *
 * Lengths count days, both days included: a 7 day trip ends 6 days after it starts. A length asked for with no start
 * date starts today (the field shows it, and so does the status line a screen reader hears).
 */

import { formatDay, plural, t } from '@/i18n';
import '@/i18n/areas/quick';
import '@/styles/quickDates.css';
import { addDays, daysBetween, isIsoDate, toIsoDate } from './dates';

/** The longest length a shortcut or the typed field gives (the editor's own limit for a date range). */
export const MAX_DAYS = 366;

// 5 days (UX-03): the most common city stay had no shortcut and cost a date picker and two dates.
const LENGTHS: readonly number[] = [3, 5, 7, 14];

/** The local calendar day as `YYYY-MM-DD`. */
export const todayIso = (now: Date = new Date()): string => toIsoDate(now);

/** The first Monday after `today` (a Monday asks for the next one, a week away). */
export function nextMondayIso(today: string): string | null {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const weekday = new Date(y, m - 1, d).getDay(); // 0 Sunday .. 6 Saturday
  return addDays(today, ((8 - weekday) % 7) || 7);
}

/** The first day of the month after `today`'s. */
export function nextMonthIso(today: string): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const year = m === 12 ? y + 1 : y;
  return `${String(year).padStart(4, '0')}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
}

/** End date of a `days` long range that starts on `start` (both days included). */
export const endOfRange = (start: string, days: number): string | null => addDays(start, days - 1);

/** A typed number of days: a whole number from 1 to 366, else null. */
export function parseDays(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d{1,3}$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= MAX_DAYS ? n : null;
}

const fire = (el: HTMLElement, type: 'input' | 'change'): void => { el.dispatchEvent(new Event(type, { bubbles: true })); };

/** Build the shortcut buttons for a pair of date inputs. Put the returned element where the buttons should show. */
export function dateShortcuts(opts: {
  start: HTMLInputElement;
  end: HTMLInputElement;
  now?: () => Date;
  /**
   * Compact layout (create-trip dialog): one row of length choices and "Pick dates", then the start shortcuts (N-04: a length
   * alone starts today, and the start was three taps away); the typed number of days and `panel` (the native date fields)
   * open together under that button. Nothing is removed, only folded.
   */
  panel?: HTMLElement;
}): HTMLElement {
  const { start, end } = opts;
  const today = (): string => todayIso(opts.now?.());

  const root = document.createElement('div');
  root.className = 'qd';
  const status = document.createElement('p');
  status.className = 'sr-only';
  status.setAttribute('role', 'status');

  const row = (label: string): HTMLElement => {
    const el = document.createElement('div');
    el.className = 'qd-row';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', label);
    return el;
  };
  const chips: Array<{ el: HTMLButtonElement; pressed: () => boolean }> = [];
  const chip = (host: HTMLElement, text: string, run: () => void, pressed: () => boolean): void => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'btn btn-secondary qd-chip';
    el.textContent = text;
    el.setAttribute('aria-pressed', 'false');
    el.addEventListener('click', run);
    host.append(el);
    chips.push({ el, pressed });
  };

  function sync(): void {
    for (const c of chips) c.el.setAttribute('aria-pressed', String(c.pressed()));
  }

  /** Write both values, then tell the page what changed, as a pick of that field would (`input`, then `change`). */
  function put(from: string, to: string | null): void {
    const before = [start.value, end.value];
    start.value = from;
    if (to !== null) end.value = to;
    const changed = [start, end].filter((el, i) => el.value !== before[i]);
    if (changed.length === 0) return;
    for (const type of ['input', 'change'] as const) for (const el of changed) fire(el, type);
    status.textContent = '';
    if (isIsoDate(start.value) && isIsoDate(end.value)) {
      const day: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };
      status.textContent = t('quick.applied', { start: formatDay(start.value, day), end: formatDay(end.value, day) });
    }
    sync();
  }

  const length = (): number | null => (isIsoDate(start.value) && isIsoDate(end.value) ? daysBetween(start.value, end.value) : null);

  function setLength(days: number): void {
    const from = isIsoDate(start.value) ? start.value : today();
    put(from, endOfRange(from, days));
  }

  function setStart(from: string | null): void {
    if (!from) return;
    const span = length();
    // The whole range moves: the same number of days from the new start (a range that is not valid yet is left alone).
    put(from, span !== null && span >= 0 ? addDays(from, span) : null);
  }

  const starts = row(t('quick.start.group'));
  chip(starts, t('quick.start.today'), () => setStart(today()), () => start.value === today());
  chip(starts, t('quick.start.nextMonday'), () => setStart(nextMondayIso(today())), () => start.value === nextMondayIso(today()));
  chip(starts, t('quick.start.nextMonth'), () => setStart(nextMonthIso(today())), () => start.value === nextMonthIso(today()));

  const lengths = row(t('quick.length.group'));
  for (const n of LENGTHS) {
    // A length is "on" when the range is exactly that long.
    chip(lengths, n % 7 === 0 ? plural('quick.length.week', n / 7) : plural('common.days', n), () => setLength(n), () => length() === n - 1);
  }

  const days = document.createElement('input');
  days.type = 'text';
  days.inputMode = 'numeric';
  days.pattern = '[0-9]*';
  days.maxLength = 3;
  days.autocomplete = 'off';
  days.enterKeyHint = 'done';
  days.className = 'qd-days-input';
  days.name = 'quick-days';
  days.setAttribute('aria-describedby', 'qd-days-error');
  const message = document.createElement('p');
  message.className = 'field-error qd-error';
  message.id = 'qd-days-error';
  message.setAttribute('role', 'alert');
  message.hidden = true;
  const apply = (): void => {
    const raw = days.value.trim();
    const n = raw ? parseDays(raw) : 0;
    message.hidden = n !== null;
    message.textContent = n === null ? t('quick.length.invalid') : '';
    if (n === null) { days.setAttribute('aria-invalid', 'true'); return; }
    days.removeAttribute('aria-invalid');
    if (n > 0) setLength(n);
  };
  days.addEventListener('change', apply);
  // Enter inside a form would send it: here it only applies the number.
  days.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });
  days.addEventListener('input', () => { days.value = days.value.replace(/\D/g, ''); });
  const wrap = document.createElement('label');
  wrap.className = 'qd-days';
  const text = document.createElement('span');
  text.textContent = t('quick.length.custom');
  wrap.append(text, days);
  const { panel } = opts;
  if (panel) {
    // Compact: the typed days and the start shortcuts fold away with the date fields. The lengths sit on a grid of equal
    // columns (quickDates.css, UX-03): at 390 px five buttons of different widths wrapped into a ragged second line.
    root.classList.add('qd--compact');
    lengths.classList.add('qd-lengths');
    const details = document.createElement('div');
    details.className = 'qd-more';
    details.id = 'qd-more';
    details.hidden = true;
    details.append(wrap, message);
    starts.classList.add('qd-starts');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'btn btn-secondary qd-chip qd-pick';
    toggle.textContent = t('quick.pick');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', `${details.id} ${panel.id}`);
    const open = (on: boolean): void => {
      details.hidden = !on;
      panel.hidden = !on;
      toggle.setAttribute('aria-expanded', String(on));
    };
    toggle.addEventListener('click', () => open(details.hidden));
    lengths.append(toggle);
    const summary = document.createElement('p');
    summary.className = 'qd-summary';
    const showSummary = (): void => {
      const ok = isIsoDate(start.value) && isIsoDate(end.value);
      const day: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };
      summary.textContent = ok ? t('quick.applied', { start: formatDay(start.value, day), end: formatDay(end.value, day) }) : '';
      summary.hidden = !ok;
    };
    for (const el of [start, end]) { el.addEventListener('input', showSummary); el.addEventListener('change', showSummary); }
    showSummary();
    // An error on a date (set by the page) must be seen: open the fields when one of them is invalid.
    root.addEventListener('qd-open', () => open(true));
    root.append(lengths, starts, summary, details, status);
  } else {
    lengths.append(wrap);
    root.append(starts, lengths, message, status);
  }

  // The person picks a date by hand (or the page sets one): the pressed states follow.
  for (const el of [start, end]) { el.addEventListener('input', sync); el.addEventListener('change', sync); }
  sync();

  return root;
}
