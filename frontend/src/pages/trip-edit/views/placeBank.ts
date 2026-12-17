/**
 * The place bank in the city step of the editor (docs/design/PLACE-BANK.md, behind VITE_FEATURE_PLACE_BANK): the ideas of
 * the trip that have no day yet, each with "Move to a day..." and "Remove", and "Spread over the days" for all of them.
 *
 * "Edit" opens a small form in the row (name and notes; Escape or Cancel closes it and gives the focus back to "Edit"), saved
 * with store.patchBankPlace.
 *
 * Every action is a button (WCAG 2.2, 2.5.7: no drag needed). "Move to a day..." opens a group of one button per day of
 * this city; Escape closes it and gives the focus back; a choice moves the idea, says so in the live region and puts the
 * focus on the next idea (or on `afterLast` when the bank is empty). For a Viewer the buttons are hidden by
 * ui/readOnly.ts like every other action; the list stays readable.
 */
import { plural, t as tr } from '@/i18n';
import { toCoords } from '@/modules/tripAdapter';
import { planDistribution } from '@/modules/placeBank';
import { h, icon, announce } from '../ui/h';
import { makeDragToTarget } from '../ui/dragToTarget';
import { field } from '../ui/fields';
import { cleanText, LIMITS, TEXT_LIMITS } from '../model';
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
  /** Round 5: true for a Viewer (no handle to drag, no hint about it). Left out, the bank is editable. */
  readOnly?: () => boolean;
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
  // Round 5: an idea can be dragged onto a day; the hint says so and names the way without a drag (WCAG 2.5.7).
  const dragHint = h('p', { class: 'form-hint te-bank-drag-hint', id: 'place-bank-drag-hint', hidden: true, text: tr('editor.bank.dragHint') });
  const spread = h('button', { type: 'button', class: 'btn btn-primary te-bank-spread', id: 'place-bank-spread' }, tr('editor.bank.spread'));
  const el = h('section', { class: 'te-bank', id: 'place-bank', attrs: { 'aria-labelledby': 'place-bank-title' } }, title, hint, dragHint, list, spread);
  let shown = '';
  let open: string | null = null;
  /** The idea whose edit form is open, and what is typed in it (kept when the list is drawn again). */
  let editing: { key: string; name: string; notes: string; dest: string } | null = null;

  // 0043: the ideas of this city and those of the whole trip.
  const ideas = (): EBankPlace[] => store.ideasFor(deps.destKey());
  /** The trip's cities, for the city of an idea: only offered when there are two or more. */
  const cities = (): Array<{ key: string; name: string }> => store.trip.destinations.map((d) => ({ key: d._key, name: d.city_name }));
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

  function formOf(key: string): HTMLFormElement | null {
    return rowOf(key)?.querySelector<HTMLFormElement>('[data-role="bank-form"]') ?? null;
  }

  function openEdit(key: string, draft?: { name: string; notes: string; dest: string }): void {
    const idea = store.idea(key);
    const row = rowOf(key);
    const form = formOf(key);
    if (!idea || !row || !form) return;
    if (editing && editing.key !== key) closeEdit(false);
    closePicker(false);
    editing = draft ? { key, ...draft } : { key, name: idea.name, notes: idea.notes ?? '', dest: idea._dest ?? '' };
    const name = form.querySelector<HTMLInputElement>('[data-role="bank-name"]')!;
    const notes = form.querySelector<HTMLTextAreaElement>('[data-role="bank-notes"]')!;
    name.value = editing.name;
    notes.value = editing.notes;
    const city = form.querySelector<HTMLSelectElement>('[data-role="bank-city"]');
    if (city) city.value = editing.dest;
    form.hidden = false;
    row.querySelector<HTMLElement>('[data-role="bank-edit"]')?.setAttribute('aria-expanded', 'true');
    if (!draft) name.focus();
  }

  function closeEdit(focus: boolean): void {
    if (!editing) return;
    const key = editing.key;
    editing = null;
    const row = rowOf(key);
    const form = formOf(key);
    if (form) form.hidden = true;
    const trigger = row?.querySelector<HTMLElement>('[data-role="bank-edit"]');
    trigger?.setAttribute('aria-expanded', 'false');
    if (focus) trigger?.focus();
  }

  function saveEdit(key: string): void {
    const form = formOf(key);
    const idea = store.idea(key);
    if (!form || !idea) return;
    const nameInput = form.querySelector<HTMLInputElement>('[data-role="bank-name"]')!;
    const name = cleanText(nameInput.value).trim().slice(0, LIMITS.activityName);
    const error = form.querySelector<HTMLElement>('[data-role="bank-name-error"]')!;
    if (!name) {
      error.textContent = tr('editor.bank.nameRequired');
      error.hidden = false;
      nameInput.setAttribute('aria-invalid', 'true');
      nameInput.focus();
      return;
    }
    error.hidden = true;
    nameInput.removeAttribute('aria-invalid');
    const notes = cleanText(form.querySelector<HTMLTextAreaElement>('[data-role="bank-notes"]')!.value).trim() || null;
    const city = form.querySelector<HTMLSelectElement>('[data-role="bank-city"]');
    const at = ideas().findIndex((i) => i._key === key);
    store.patchBankPlace(key, { name, notes, ...(city ? { dest: city.value || null } : {}) });
    announce(tr('editor.bank.saved', { name }));
    closeEdit(false);
    update();
    // An idea moved to another city leaves this list: the focus goes to the next one, as after a removal.
    if (rowOf(key)) { rowOf(key)?.querySelector<HTMLElement>('[data-role="bank-edit"]')?.focus(); return; }
    const next = ideas()[Math.min(at, ideas().length - 1)];
    if (next) rowOf(next._key)?.querySelector<HTMLElement>('[data-role="bank-move"]')?.focus();
    else deps.afterLast();
  }

  list.addEventListener('input', (e) => {
    const target = e.target as HTMLElement;
    if (!editing) return;
    if (target.dataset['role'] === 'bank-name') editing.name = (target as HTMLInputElement).value;
    if (target.dataset['role'] === 'bank-notes') editing.notes = (target as HTMLTextAreaElement).value;
  });
  list.addEventListener('change', (e) => {
    const target = e.target as HTMLElement;
    if (editing && target.dataset['role'] === 'bank-city') editing.dest = (target as HTMLSelectElement).value;
  });
  list.addEventListener('submit', (e) => {
    e.preventDefault();
    const key = (e.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset['key'];
    if (key) saveEdit(key);
  });

  list.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const row = target.closest<HTMLElement>('[data-key]');
    const key = row?.dataset['key'];
    if (!key) return;
    const day = target.closest<HTMLElement>('[data-date]');
    if (day?.dataset['date']) { schedule(key, day.dataset['date']); return; }
    const role = target.closest<HTMLElement>('[data-role]')?.dataset['role'];
    if (role === 'bank-grip') { if (open !== key) { closeEdit(false); openPicker(key); } return; }
    if (role === 'bank-move') { if (open === key) closePicker(true); else { closeEdit(false); openPicker(key); } return; }
    if (role === 'bank-edit') { if (editing?.key === key) closeEdit(true); else openEdit(key); return; }
    if (role === 'bank-cancel') { closeEdit(true); return; }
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
    if (e.key === 'Escape' && open !== null) { e.preventDefault(); e.stopPropagation(); closePicker(true); return; }
    if (e.key === 'Escape' && editing !== null) { e.preventDefault(); e.stopPropagation(); closeEdit(true); }
  });

  spread.addEventListener('click', () => {
    const days = deps.days().filter((c) => c.date);
    const all = ideas();
    if (days.length === 0 || all.length === 0) return;
    const plan = planDistribution(all.map((i) => {
      const c = toCoords(i.lat, i.lng);
      return { key: i._key, lat: c?.[0] ?? null, lng: c?.[1] ?? null };
    }), days.length, deps.centre());
    // One undo window for the whole spread (round 5): the undo bar offers to put every idea back.
    const moved = store.spreadBankPlaces(deps.destKey(), plan.flatMap((keys, n) => keys.map((key) => ({ key, date: days[n]!.date }))));
    const used = plan.filter((keys) => keys.length > 0).length;
    announce(tr('editor.bank.spreadDone', { places: plural('editor.count.places', moved), days: plural('editor.bank.days', used) }));
    update();
    deps.afterLast();
  });

  // Drag an idea by its handle onto a day chip, or onto a day of an open "Move to a day..." list.
  const stopDrag = makeDragToTarget(list, {
    handle: '[data-role="bank-grip"]',
    item: '[data-key]',
    dropTarget: '#day-chips [data-date], [data-role="bank-days"] [data-date]',
    label: (item) => store.idea(item.dataset['key'] ?? '')?.name ?? '',
    onDrop: (item, target) => {
      const key = item.dataset['key'];
      const date = target.dataset['date'];
      if (key && date) schedule(key, date);
    },
  });

  function update(): void {
    const all = ideas();
    const days = deps.days().filter((c) => c.date);
    const canDrag = days.length > 0 && !deps.readOnly?.();
    dragHint.hidden = all.length === 0 || !canDrag;
    hint.hidden = all.length > 0;
    list.hidden = all.length === 0;
    spread.hidden = all.length === 0 || days.length === 0;
    const sig = JSON.stringify([all.map((i) => [i._key, i.name, i.notes, i._dest ?? null]), days.map((c) => c.label), cities(), canDrag, document.documentElement.lang]);
    if (sig === shown) return;
    shown = sig;
    open = null; // a new list has every picker closed
    const draft = editing;
    editing = null;
    list.replaceChildren(...all.map((idea) => h('li', { class: 'te-bank-item', attrs: { 'data-key': idea._key } },
      // Not a tab stop: "Move to a day..." is the keyboard and screen reader way; a tap on it opens that list too.
      canDrag ? h('button', {
        type: 'button', class: 'te-grip te-bank-grip', attrs: {
          'data-role': 'bank-grip', tabindex: '-1', 'aria-label': tr('editor.bank.dragLabel', { name: idea.name }), 'aria-describedby': 'place-bank-drag-hint',
        },
      }, icon('grip', 18)) : null,
      h('div', { class: 'te-bank-text' },
        h('span', { class: 'te-bank-name', text: idea.name }),
        idea.notes ? h('span', { class: 'te-bank-note', text: idea.notes }) : null,
        cityName(idea) ? h('span', { class: 'te-bank-note', text: tr('editor.bank.cityOf', { city: cityName(idea)! }) }) : null,
      ),
      h('div', { class: 'te-bank-actions' },
        h('button', {
          type: 'button', class: 'btn btn-secondary btn-small', attrs: {
            'data-role': 'bank-move', 'aria-expanded': 'false', 'aria-controls': pickerId(idea._key),
            'aria-label': tr('editor.bank.moveLabel', { name: idea.name }),
          },
        }, tr('editor.bank.move')),
        h('button', {
          type: 'button', class: 'btn btn-secondary btn-small', attrs: {
            'data-role': 'bank-edit', 'aria-expanded': 'false', 'aria-controls': `place-bank-form-${idea._key}`,
            'aria-label': tr('editor.bank.editLabel', { name: idea.name }),
          },
        }, tr('editor.bank.edit')),
        h('button', {
          type: 'button', class: 'btn btn-secondary btn-small', attrs: { 'data-role': 'bank-remove', 'aria-label': tr('editor.bank.removeLabel', { name: idea.name }) },
        }, tr('editor.common.remove')),
      ),
      h('div', { class: 'te-bank-days', id: pickerId(idea._key), hidden: true, attrs: { 'data-role': 'bank-days', role: 'group', 'aria-label': tr('editor.bank.pickDay', { name: idea.name }) } }),
      editForm(idea._key),
    )));
    if (draft && store.idea(draft.key)) openEdit(draft.key, draft);
  }

  /** The city an idea belongs to, shown under it when the trip has two or more cities (null = the whole trip). */
  function cityName(idea: EBankPlace): string | null {
    if (!idea._dest || cities().length < 2) return null;
    return cities().find((c) => c.key === idea._dest)?.name ?? null;
  }

  /** The edit form of one idea, closed: name (required), notes, the city (two or more cities), Save and Cancel. */
  function editForm(key: string): HTMLFormElement {
    const name = h('input', { type: 'text', maxLength: LIMITS.activityName, id: `place-bank-name-${key}`, attrs: { 'data-role': 'bank-name', autocomplete: 'off', required: '' } });
    const notes = h('textarea', { rows: 3, maxLength: TEXT_LIMITS.notes, id: `place-bank-notes-${key}`, attrs: { 'data-role': 'bank-notes' } });
    const nameField = field(tr('editor.bank.name'), name);
    nameField.el.querySelector('.field-error')?.setAttribute('data-role', 'bank-name-error');
    return h('form', { class: 'te-bank-form', id: `place-bank-form-${key}`, hidden: true, attrs: { 'data-role': 'bank-form', novalidate: '' } },
      nameField.el,
      field(tr('editor.bank.notes'), notes).el,
      cities().length >= 2 ? field(tr('editor.bank.city'), h('select', { id: `place-bank-city-${key}`, attrs: { 'data-role': 'bank-city' } },
        h('option', { value: '', text: tr('editor.bank.cityAll') }),
        ...cities().map((c) => h('option', { value: c.key, text: c.name })),
      )).el : null,
      h('div', { class: 'te-bank-form-actions' },
        h('button', { type: 'submit', class: 'btn btn-primary btn-small', attrs: { 'data-role': 'bank-save' } }, tr('editor.bank.save')),
        h('button', { type: 'button', class: 'btn btn-secondary btn-small', attrs: { 'data-role': 'bank-cancel' } }, tr('common.cancel')),
      ),
    );
  }

  update();
  return { el, update, destroy() { stopDrag(); list.replaceChildren(); } };
}
