/**
 * The place bank in the city step of the editor (docs/design/PLACE-BANK.md, behind VITE_FEATURE_PLACE_BANK): the ideas of
 * the trip that have no day yet, each with "Move to a day..." and "Remove", and "Spread over the days" for all of them.
 *
 * Every action is a button (WCAG 2.2, 2.5.7: no drag needed). "Move to a day..." opens a group of one button per day of
 * this city; Escape closes it and gives the focus back; a choice moves the idea, says so in the live region and puts the
 * focus on the next idea (or on `afterLast` when the bank is empty). For a Viewer the buttons are hidden by
 * ui/readOnly.ts like every other action; the list stays readable.
 */
import { plural, t as tr } from '@/i18n';
import { toCoords } from '@/modules/tripAdapter';
import { planDistribution } from '@/modules/placeBank';
import { h, announce } from '../ui/h';
import type { EditorStore } from '../store';
import type { DayChip, EBankPlace } from '../model';
import '@/styles/trip-edit-bank.css';

export interface PlaceBankDeps {
  store: EditorStore;
  /** The city whose days the ideas go to. */
  destKey: () => string;
  /** The days of that city, as its chips name them. */
  days: () => DayChip[];
  /** Where the visiting order starts (the city centre), or null. */
  centre: () => { lat: number; lng: number } | null;
  /** Where the focus goes once the last idea has left the bank (the place search). */
  afterLast: () => void;
}

export interface PlaceBankView {
  el: HTMLElement;
  update(): void;
  destroy(): void;
}

export function mountPlaceBank(deps: PlaceBankDeps): PlaceBankView {
  const { store } = deps;
  const title = h('h3', { class: 'te-h3 te-bank-title', id: 'place-bank-title', text: tr('editor.bank.title') });
  const hint = h('p', { class: 'form-hint te-bank-empty', id: 'place-bank-empty', text: tr('editor.bank.empty') });
  const list = h('ul', { class: 'te-bank-list', id: 'place-bank-list', attrs: { 'aria-labelledby': 'place-bank-title' } });
  const spread = h('button', { type: 'button', class: 'btn btn-primary te-bank-spread', id: 'place-bank-spread' }, tr('editor.bank.spread'));
  const el = h('section', { class: 'te-bank', id: 'place-bank', attrs: { 'aria-labelledby': 'place-bank-title' } }, title, hint, list, spread);
  let shown = '';
  let open: string | null = null;

  const ideas = (): EBankPlace[] => store.trip.bank;
  const pickerId = (key: string): string => `place-bank-days-${key}`;

  function closePicker(focus: boolean): void {
    if (open === null) return;
    const key = open;
    open = null;
    const row = rowOf(key);
    row?.querySelector<HTMLElement>('[data-role="bank-days"]')?.setAttribute('hidden', '');
    const trigger = row?.querySelector<HTMLElement>('[data-role="bank-move"]');
    trigger?.setAttribute('aria-expanded', 'false');
    if (focus) trigger?.focus();
  }

  function openPicker(key: string): void {
    closePicker(false);
    const row = rowOf(key);
    const group = row?.querySelector<HTMLElement>('[data-role="bank-days"]');
    if (!row || !group) return;
    const idea = store.idea(key);
    group.replaceChildren(...deps.days().filter((c) => c.date).map((c) => h('button', {
      type: 'button', class: 'btn btn-secondary te-bank-day',
      attrs: { 'data-date': c.date, 'aria-label': tr('editor.bank.dayOption', { name: idea?.name ?? '', day: c.label }) },
    }, c.label)));
    group.hidden = false;
    open = key;
    row.querySelector<HTMLElement>('[data-role="bank-move"]')?.setAttribute('aria-expanded', 'true');
    group.querySelector<HTMLElement>('button')?.focus();
  }

  function rowOf(key: string): HTMLElement | null {
    return (Array.from(list.children) as HTMLElement[]).find((li) => li.dataset['key'] === key) ?? null;
  }

  /** Move one idea to `date` and say so; the focus goes to the idea that took its place, or past the bank. */
  function schedule(key: string, date: string): void {
    const idea = store.idea(key);
    const chip = deps.days().find((c) => c.date === date);
    if (!idea || !chip) return;
    const at = ideas().indexOf(idea);
    open = null;
    if (!store.scheduleBankPlace(key, deps.destKey(), date)) return;
    announce(tr('editor.bank.moved', { name: idea.name, day: chip.label }));
    update();
    const next = ideas()[Math.min(at, ideas().length - 1)];
    if (next) rowOf(next._key)?.querySelector<HTMLElement>('[data-role="bank-move"]')?.focus();
    else deps.afterLast();
  }

  list.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const row = target.closest<HTMLElement>('[data-key]');
    const key = row?.dataset['key'];
    if (!key) return;
    const day = target.closest<HTMLElement>('[data-date]');
    if (day?.dataset['date']) { schedule(key, day.dataset['date']); return; }
    const role = target.closest<HTMLElement>('[data-role]')?.dataset['role'];
    if (role === 'bank-move') { if (open === key) closePicker(true); else openPicker(key); return; }
    if (role === 'bank-remove') {
      const idea = store.idea(key);
      const at = ideas().findIndex((i) => i._key === key);
      if (!idea || !store.removeBankPlace(key)) return;
      announce(tr('editor.bank.removed', { name: idea.name }));
      update();
      const next = ideas()[Math.min(at, ideas().length - 1)];
      if (next) rowOf(next._key)?.querySelector<HTMLElement>('[data-role="bank-move"]')?.focus();
      else deps.afterLast();
    }
  });
  list.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open !== null) { e.preventDefault(); e.stopPropagation(); closePicker(true); }
  });

  spread.addEventListener('click', () => {
    const days = deps.days().filter((c) => c.date);
    const all = ideas();
    if (days.length === 0 || all.length === 0) return;
    const plan = planDistribution(all.map((i) => {
      const c = toCoords(i.lat, i.lng);
      return { key: i._key, lat: c?.[0] ?? null, lng: c?.[1] ?? null };
    }), days.length, deps.centre());
    let moved = 0;
    plan.forEach((keys, n) => {
      for (const key of keys) if (store.scheduleBankPlace(key, deps.destKey(), days[n]!.date)) moved += 1;
    });
    const used = plan.filter((keys) => keys.length > 0).length;
    announce(tr('editor.bank.spreadDone', { places: plural('editor.count.places', moved), days: plural('editor.bank.days', used) }));
    update();
    deps.afterLast();
  });

  function update(): void {
    const all = ideas();
    const days = deps.days().filter((c) => c.date);
    hint.hidden = all.length > 0;
    list.hidden = all.length === 0;
    spread.hidden = all.length === 0 || days.length === 0;
    const sig = JSON.stringify([all.map((i) => [i._key, i.name]), days.map((c) => c.label), document.documentElement.lang]);
    if (sig === shown) return;
    shown = sig;
    open = null; // a new list has every picker closed
    list.replaceChildren(...all.map((idea) => h('li', { class: 'te-bank-item', attrs: { 'data-key': idea._key } },
      h('span', { class: 'te-bank-name', text: idea.name }),
      h('div', { class: 'te-bank-actions' },
        h('button', {
          type: 'button', class: 'btn btn-secondary btn-small', attrs: {
            'data-role': 'bank-move', 'aria-expanded': 'false', 'aria-controls': pickerId(idea._key),
            'aria-label': tr('editor.bank.moveLabel', { name: idea.name }),
          },
        }, tr('editor.bank.move')),
        h('button', {
          type: 'button', class: 'btn btn-secondary btn-small', attrs: { 'data-role': 'bank-remove', 'aria-label': tr('editor.bank.removeLabel', { name: idea.name }) },
        }, tr('editor.common.remove')),
      ),
      h('div', { class: 'te-bank-days', id: pickerId(idea._key), hidden: true, attrs: { 'data-role': 'bank-days', role: 'group', 'aria-label': tr('editor.bank.pickDay', { name: idea.name }) } }),
    )));
  }

  update();
  return { el, update, destroy() { list.replaceChildren(); } };
}
