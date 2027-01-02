/**
 * One place in a day: the card the user edits. Name and time are always
 * visible (that is what the demo shows); notes, the alternative / general-area
 * flags, the Google Maps link and the pin live under "Details".
 */

import { t as tr, type MessageKey } from '@/i18n';
import { toCoords } from '@/modules/tripAdapter';
import { isCollabVisibleEnabled } from '@/modules/collabVisibleFlag';
import { cleanText, googleMapsPointUrl, roundCoord, validateActivityFields, isValid, LIMITS, TEXT_LIMITS, type EActivity } from '../model';
import { field, checkbox, type Field } from '../ui/fields';
import { h, icon, announce, uid } from '../ui/h';
import { createPlaceBox } from '../ui/placeBox';
import type { ViewCtx } from './types';
import { withFieldAttrs } from '@/modules/formAttrs';
import { typedTimeField } from '@/modules/typedTime';
import { paintMarker } from '@/modules/markerColors';
import { effect } from '../signals';
import { isReorderModeEnabled } from '@/modules/reorderModeFlag';
import { isPlaceBankEnabled } from '@/modules/placeBankFlag';

export interface RowInfo {
  act: EActivity;
  index: number;
  count: number;
  /** The other days of this city the place can move to (keyboard / touch alternative to dragging). */
  moveTargets: Array<{ date: string; label: string }>;
  /** Marker text: "1", "2"… or the option letter. */
  label: string;
  color: string;
}

interface Details {
  root: HTMLElement;
  notes: HTMLTextAreaElement;
  address: HTMLInputElement;
  optional: HTMLInputElement;
  generic: HTMLInputElement;
  mapsUrl: HTMLInputElement;
  mapsField: Field<HTMLInputElement>;
  pinLine: HTMLElement;
  useLink: HTMLButtonElement;
  clearPin: HTMLButtonElement;
}

const ROLE = 'data-role';

/**
 * How far to scroll the page so an opened menu ends above whatever covers the bottom edge (bottom bar, keyboard, home
 * indicator), with `gap` to spare. Never more than lets the More button keep `gap` from the top. Scrolling (rather than
 * opening upward) keeps one menu layout and never fights the sticky header.
 */
export function menuScrollDelta(menuBottom: number, moreTop: number, viewportH: number, bottomInset: number, gap = 8): number {
  const over = menuBottom - (viewportH - bottomInset - gap);
  return over > 0 ? Math.max(0, Math.min(over, moreTop - gap)) : 0;
}

/**
 * The bottom edge a fixed bar may cover: the same max() the undo snackbar uses (each variable is 0px when absent).
 * Measured with a probe because the variables hold calc() / env() expressions, not plain pixels.
 */
function bottomInset(): number {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:0;height:max(var(--jp-bottomnav-h,0px),var(--jp-kb,0px),var(--jp-safe-bottom,0px))'; // CSSOM, not a style attribute (CSP)
  document.body.append(probe);
  const px = probe.getBoundingClientRect().height;
  probe.remove();
  return px;
}

export function buildActivityRow(ctx: ViewCtx, actKey: string): HTMLElement {
  const { store } = ctx;
  const q = (): EActivity | null => store.locate(actKey)?.act ?? null;

  // Not a tab stop: the same action is the "Show on the map" button of the row's actions (keyboard and screen reader path).
  const num = h('button', { type: 'button', class: 'te-num te-num-btn', attrs: { [ROLE]: 'num', tabindex: '-1' } });
  // WP-14: the handle is a bordered bar with a word beside the dots (drawn only where the row is wide; the name of the button
  // always says it). Off, it is the bare dots as before.
  const bar = isReorderModeEnabled();
  const grip = h('button', { type: 'button', class: bar ? 'te-grip te-grip--bar' : 'te-grip', attrs: { [ROLE]: 'grip' } }, icon('grip', 18), bar ? h('span', { class: 'te-grip-text', text: tr('editor.reorder.handle') }) : null);
  const name = withFieldAttrs(h('input', { type: 'text', class: 'te-act-name', maxLength: LIMITS.activityName, attrs: { [ROLE]: 'name', 'aria-label': tr('editor.act.placeName') } }), 'title');
  const time = h('input', { type: 'time', class: 'te-act-time', attrs: { [ROLE]: 'time', 'aria-label': tr('editor.act.timeOptional') } });
  typedTimeField(time); // WP-07: follows the screen's "Type times" switch
  // E-06 / UX-11: an empty time field said nothing ("--:--"); the word "Time" sits in it, faint, until it has a value or the focus.
  // Decorative (the field's own name says it); the box is the field's place in the row (trip-edit-activity.css).
  const timeWord = h('span', { class: 'te-act-time-word', text: tr('editor.act.timeWord'), attrs: { 'aria-hidden': 'true' } });
  const timeBox = h('span', { class: 'te-act-time-box', attrs: { 'data-empty': '' } }, time, timeWord);
  const syncTimeWord = (): void => { timeBox.toggleAttribute('data-empty', time.value === ''); };
  time.addEventListener('input', syncTimeWord);
  time.addEventListener('change', syncTimeWord);
  const nameError = h('p', { class: 'field-error', hidden: true, attrs: { role: 'alert', [ROLE]: 'name-error' } });
  const tags = h('span', { class: 'te-tags', attrs: { [ROLE]: 'tags' } });
  const toggle = h('button', { type: 'button', class: 'btn btn-secondary btn-small te-details-btn', attrs: { [ROLE]: 'toggle', 'aria-expanded': 'false' } }, tr('editor.act.details'));
  // Beside the icon each menu button carries its words (shown in the compact row's menu, hidden where the icons sit inline):
  // the state of a control is never conveyed by a glyph alone.
  const btnText = (key: MessageKey): HTMLElement => h('span', { class: 'te-btn-text', text: tr(key) });
  const up = h('button', { type: 'button', class: 'btn btn-secondary btn-icon te-icon-btn', title: tr('editor.act.moveUp'), attrs: { [ROLE]: 'up' } }, icon('up', 16), btnText('editor.act.moveUp'));
  const down = h('button', { type: 'button', class: 'btn btn-secondary btn-icon te-icon-btn', title: tr('editor.act.moveDown'), attrs: { [ROLE]: 'down' } }, icon('down', 16), btnText('editor.act.moveDown'));
  // V4-04: the marker is a label on a phone (its tap moved here, with the other row actions), so a row carries fewer controls.
  const showMap = h('button', { type: 'button', class: 'btn btn-secondary btn-icon te-icon-btn', title: tr('editor.act.showOnMap'), attrs: { [ROLE]: 'show-on-map' } }, icon('pin', 16), btnText('editor.act.showOnMap'));
  const moveDay = h('select', { class: 'te-move-day', attrs: { [ROLE]: 'move-day' } });
  const del = h('button', { type: 'button', class: 'btn btn-danger btn-icon te-icon-btn', title: tr('editor.act.delete'), attrs: { [ROLE]: 'delete' } }, icon('trash', 16), btnText('editor.act.delete'));
  // Place bank, round 5 (VITE_FEATURE_PLACE_BANK): the place goes back to the ideas of the trip, with an undo window.
  const toBank = isPlaceBankEnabled()
    ? h('button', { type: 'button', class: 'btn btn-secondary btn-icon te-icon-btn', title: tr('editor.bank.toBank'), attrs: { [ROLE]: 'to-bank' } }, icon('back', 16), btnText('editor.bank.toBank'))
    : null;
  const detailsHost = h('div', { class: 'te-act-details', hidden: true });
  // WP-16: who added the place, on its own line (a tag next to the buttons was cut to "Added ..." on a phone).
  const by = h('p', { class: 'te-act-by', hidden: true, attrs: { [ROLE]: 'by' } });
  // In a narrow list (under 480px of its own width, see trip-edit-activity.css) the move-to-day select, up, down and
  // delete open as a menu from "More"; wider, they stay inline. Up and down are the button alternative to dragging
  // (WCAG 2.5.7): they exist in both layouts.
  const extra = h('div', { class: 'te-act-extra', id: uid('extra'), attrs: { role: 'group', 'aria-label': tr('editor.act.moreActions') } }, showMap, moveDay, up, down, toBank, del);
  const more = h('button', { type: 'button', class: 'btn btn-secondary btn-small te-more-btn', attrs: { [ROLE]: 'more', 'aria-expanded': 'false', 'aria-controls': extra.id } }, icon('more', 16), tr('editor.act.more'));

  const li = h('li', { class: 'te-act' },
    h('div', { class: 'te-act-main' }, grip, num, name, timeBox, more),
    nameError,
    h('div', { class: 'te-act-sub' }, tags, h('div', { class: 'te-row-actions' }, toggle), extra),
    by,
    detailsHost,
  );

  let details: Details | null = null;

  // ---- name / time ---------------------------------------------------------
  name.addEventListener('input', () => {
    const value = cleanText(name.value);
    const errors = validateActivityFields({ name: value, time: null, maps_url: null });
    nameError.textContent = errors.name ?? '';
    nameError.hidden = !errors.name;
    if (errors.name) name.setAttribute('aria-invalid', 'true'); else name.removeAttribute('aria-invalid');
    if (!errors.name) store.patchActivity(actKey, { name: value.trim() });
  });
  name.addEventListener('blur', () => {
    const act = q();
    if (!act) return;
    if (!name.value.trim()) {
      name.value = act.name;
      nameError.hidden = true;
      name.removeAttribute('aria-invalid');
    }
  });
  time.addEventListener('change', () => {
    const errors = validateActivityFields({ name: 'x', time: time.value || null, maps_url: null });
    if (errors.time) return;
    store.patchActivity(actKey, { time: time.value || null });
  });

  // ---- buttons ---------------------------------------------------------------
  const move = (delta: number): void => {
    const loc = store.locate(actKey);
    if (!loc?.day || !loc.act) return;
    const i = loc.day.activities.indexOf(loc.act);
    const to = i + delta;
    if (to < 0 || to >= loc.day.activities.length) return;
    store.moveActivity(actKey, to);
    announce(tr('editor.act.movedPosition', { name: loc.act.name, n: to + 1, total: loc.day.activities.length }));
    requestAnimationFrame(() => {
      const row = li.isConnected ? li : null;
      (row?.querySelector<HTMLElement>(`[${ROLE}="${delta < 0 ? 'up' : 'down'}"]:not(:disabled)`) ?? row?.querySelector<HTMLElement>(`[${ROLE}="grip"]`))?.focus();
    });
  };
  moveDay.addEventListener('change', () => {
    const date = moveDay.value;
    moveDay.value = '';
    const act = q();
    if (!date || !act) return;
    const label = moveDay.querySelector<HTMLOptionElement>(`option[value="${date}"]`)?.textContent ?? date;
    const next = (li.nextElementSibling ?? li.previousElementSibling) as HTMLElement | null;
    if (!store.moveActivityToDate(actKey, date)) return;
    announce(tr('editor.act.movedToDay', { name: act.name, day: label }));
    (next?.querySelector<HTMLElement>(`[${ROLE}="move-day"]`) ?? next?.querySelector<HTMLElement>(`[${ROLE}="name"]`))?.focus();
  });
  // The menu closes on a press outside the row, on Escape and when focus leaves the row.
  let stopOutside: (() => void) | null = null;
  const setMenu = (open: boolean): void => {
    li.classList.toggle('is-menu-open', open);
    more.setAttribute('aria-expanded', String(open));
    if (open) {
      // D-05: the menu opens under the row; bring it above the bottom bar.
      const delta = menuScrollDelta(extra.getBoundingClientRect().bottom, more.getBoundingClientRect().top, window.innerHeight, bottomInset());
      if (delta > 0) window.scrollBy({ top: delta, behavior: 'auto' });
    }
    if (open && !stopOutside) {
      const onDown = (e: Event): void => {
        if (!li.isConnected) { setMenu(false); return; }
        if (!li.contains(e.target as Node)) setMenu(false);
      };
      document.addEventListener('pointerdown', onDown, true);
      stopOutside = () => document.removeEventListener('pointerdown', onDown, true);
    } else if (!open && stopOutside) {
      stopOutside();
      stopOutside = null;
    }
  };
  more.addEventListener('click', () => setMenu(!li.classList.contains('is-menu-open')));
  li.addEventListener('focusout', (e) => {
    const to = (e as FocusEvent).relatedTarget as Node | null;
    if (to && !li.contains(to) && li.classList.contains('is-menu-open')) setMenu(false);
  });
  li.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && li.classList.contains('is-menu-open')) { setMenu(false); more.focus(); }
  });
  up.addEventListener('click', () => move(-1));
  down.addEventListener('click', () => move(1));
  del.addEventListener('click', () => {
    const act = q();
    const next = (li.nextElementSibling ?? li.previousElementSibling) as HTMLElement | null;
    setMenu(false);
    store.removeActivity(actKey);
    if (act) announce(tr('editor.act.deleted', { name: act.name }));
    (next?.querySelector<HTMLElement>(`[${ROLE}="name"]`))?.focus();
  });
  toBank?.addEventListener('click', () => {
    const next = (li.nextElementSibling ?? li.previousElementSibling) as HTMLElement | null;
    setMenu(false);
    const idea = store.moveActivityToBank(actKey);
    if (idea) announce(tr('editor.bank.toBanked', { name: idea.name }));
    (next?.querySelector<HTMLElement>(`[${ROLE}="name"]`))?.focus();
  });
  num.addEventListener('click', () => ctx.focusOnMap(actKey));
  showMap.addEventListener('click', () => { setMenu(false); ctx.focusOnMap(actKey); });
  toggle.addEventListener('click', () => {
    const open = detailsHost.hidden;
    if (open && !details) { details = buildDetails(); detailsHost.append(details.root); }
    detailsHost.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    const act = q();
    if (open && act) syncDetails(act);
  });

  li.addEventListener('mouseenter', () => ctx.highlight(actKey));
  li.addEventListener('mouseleave', () => ctx.highlight(null));
  li.addEventListener('focusin', () => ctx.highlight(actKey));
  li.addEventListener('focusout', (e) => { if (!li.contains((e as FocusEvent).relatedTarget as Node | null)) ctx.highlight(null); });

  // ---- details -----------------------------------------------------------------
  function buildDetails(): Details {
    const notes = withFieldAttrs(h('textarea', { rows: 3, maxLength: TEXT_LIMITS.notes, id: uid('notes'), placeholder: tr('editor.act.notesPlaceholder'), attrs: { [ROLE]: 'notes' } }), 'note');
    const notesField = field(tr('editor.act.notes'), notes);
    // 0044: the street address, plain text as the person writes it; printed under the name (modules/printDoc.ts).
    const address = withFieldAttrs(h('input', { type: 'text', maxLength: TEXT_LIMITS.address, id: uid('addr'), placeholder: tr('editor.act.addressPlaceholder'), attrs: { [ROLE]: 'address' } }), 'place');
    const addressField = field(tr('editor.act.address'), address, { hint: tr('editor.act.addressHint') });
    const optional = checkbox(uid('opt'), tr('editor.act.option'), tr('editor.act.optionHint'));
    const generic = checkbox(uid('gen'), tr('editor.act.generic'), tr('editor.act.genericHint'));
    const mapsUrl = withFieldAttrs(h('input', { type: 'url', id: uid('maps'), placeholder: 'https://maps.app.goo.gl/…', attrs: { [ROLE]: 'maps-url' } }), 'url');
    const mapsField = field(tr('editor.act.mapsLink'), mapsUrl, { hint: tr('editor.act.mapsLinkHint') });
    const useLink = h('button', { type: 'button', class: 'btn btn-secondary btn-small', text: tr('editor.act.usePin'), attrs: { [ROLE]: 'use-link' } });
    const pinLine = h('p', { class: 'te-pin-line', attrs: { [ROLE]: 'pin-line' } });
    const clearPin = h('button', { type: 'button', class: 'btn btn-secondary btn-small', text: tr('editor.act.removePin'), attrs: { [ROLE]: 'clear-pin' } });
    const change = createPlaceBox({
      label: tr('editor.act.changeLocation'),
      placeholder: tr('editor.act.changePlaceholder'),
      search: ctx.createSearch(),
      onPlace: (p) => { store.patchActivity(actKey, { lat: p.lat, lng: p.lng }, true); announce(tr('editor.act.locationUpdated')); },
      onLink: (pt, url) => {
        store.patchActivity(actKey, { lat: pt.lat, lng: pt.lng, ...(mapsUrl.value.trim() ? {} : { maps_url: url }) }, true);
        announce(tr('editor.act.locationFromLink'));
      },
    });

    notes.addEventListener('input', () => store.patchActivity(actKey, { notes: cleanText(notes.value).trim() || null }));
    address.addEventListener('input', () => store.patchActivity(actKey, { address: cleanText(address.value).trim() || null }));
    optional.input.addEventListener('change', () => store.patchActivity(actKey, { is_optional: optional.input.checked }, true));
    generic.input.addEventListener('change', () => store.patchActivity(actKey, { is_generic: generic.input.checked }, true));
    mapsUrl.addEventListener('input', () => {
      const errors = validateActivityFields({ name: 'x', time: null, maps_url: mapsUrl.value });
      mapsField.setError(errors.maps_url ?? null);
      if (isValid({ u: errors.maps_url })) store.patchActivity(actKey, { maps_url: mapsUrl.value.trim() || null });
    });
    useLink.addEventListener('click', () => {
      const act = q();
      const c = act ? toCoords(act.lat, act.lng) : undefined;
      if (!c) return;
      const url = googleMapsPointUrl(c[0], c[1]);
      mapsUrl.value = url;
      mapsField.setError(null);
      store.patchActivity(actKey, { maps_url: url }, true);
      announce(tr('editor.act.linkFilled'));
    });
    clearPin.addEventListener('click', () => store.patchActivity(actKey, { lat: null, lng: null }, true));

    const root = h('div', { class: 'te-details-body' },
      notesField.el,
      addressField.el,
      h('div', { class: 'te-checks' }, optional.el, generic.el),
      mapsField.el,
      h('div', { class: 'te-pin-row' }, pinLine, useLink, clearPin),
      change.el,
    );
    return { root, notes, address, optional: optional.input, generic: generic.input, mapsUrl, mapsField, pinLine, useLink, clearPin };
  }

  function syncDetails(act: EActivity): void {
    if (!details) return;
    const d = details;
    const active = document.activeElement;
    if (active !== d.notes) d.notes.value = act.notes ?? '';
    if (active !== d.address) d.address.value = act.address ?? '';
    d.optional.checked = act.is_optional;
    d.generic.checked = act.is_generic;
    if (active !== d.mapsUrl) d.mapsUrl.value = act.maps_url ?? '';
    const c = toCoords(act.lat, act.lng);
    d.pinLine.textContent = c ? tr('editor.act.pinAt', { lat: roundCoord(c[0]), lng: roundCoord(c[1]) }) : tr('editor.act.noPin');
    d.useLink.hidden = !c;
    d.clearPin.hidden = !c;
  }

  // Exposed for updateActivityRow.
  (li as RowEl).__sync = syncDetails;
  // The row repaints itself when ITS place's own fields change (a keystroke): the day does not re-render.
  // Until the day has placed the row (it has no marker label yet) there is nothing to repaint.
  const stop = effect(() => {
    store.rowSignal(actKey).value;
    const act = q();
    if (act && li.dataset['label'] !== undefined) syncRowFields(li, act);
  });
  (li as RowEl).__dispose = stop;
  return li;
}

type RowEl = HTMLElement & { __sync?: (a: EActivity) => void; __sig?: string; __dispose?: () => void };

/** Stop what a row listens to; call when the row leaves the list for good. */
export function disposeActivityRow(li: HTMLElement): void {
  (li as RowEl).__dispose?.();
}

/**
 * Everything an up-to-date row shows; two equal strings mean the DOM already says it, so the row is skipped. The size of
 * the day is not part of it, only whether this is the last place (the one thing a row draws from it: Move down is off):
 * deleting or adding a place renumbers the rows after it and leaves the ones before it as they are.
 */
function rowSig(info: RowInfo): string {
  const { act, index, count, label, color, moveTargets } = info;
  return JSON.stringify([act.name, act.time, act.notes, act.address ?? null, act.maps_url, act.is_optional, act.is_generic, act.lat, act.lng, act.added_by_name, act.added_by_you, index, index === count - 1, label, color, moveTargets]);
}

export function updateActivityRow(li: HTMLElement, info: RowInfo): void {
  const row = li as RowEl;
  const sig = rowSig(info);
  if (row.__sig === sig) return; // nothing this row shows has changed (a reorder touches two rows, not N)
  row.__sig = sig;
  const { act, index, count, label, color, moveTargets } = info;
  const get = <T extends HTMLElement>(role: string): T => li.querySelector<T>(`[${ROLE}="${role}"]`)!;
  li.dataset['label'] = label;

  const num = get<HTMLButtonElement>('num');
  num.textContent = label;
  paintMarker(num, act.is_optional ? '#af52de' : color);
  num.classList.toggle('optional', act.is_optional);
  const located = !!toCoords(act.lat, act.lng);
  num.disabled = !located;
  const showBtn = get<HTMLButtonElement>('show-on-map');
  showBtn.disabled = !located;
  showBtn.setAttribute('aria-label', located ? tr('editor.act.showOnMapLabel', { name: act.name }) : tr('editor.act.numLabelNone', { label, name: act.name }));
  num.classList.toggle('is-unlocated', !located && !act.is_generic);
  num.title = located ? tr('editor.act.showOnMap') : tr('editor.act.noMapLocation');
  num.setAttribute('aria-label', located ? tr('editor.act.numLabel', { label, name: act.name }) : tr('editor.act.numLabelNone', { label, name: act.name }));

  get<HTMLButtonElement>('up').disabled = index === 0;
  get<HTMLButtonElement>('down').disabled = index === count - 1;
  const moveDay = get<HTMLSelectElement>('move-day');
  moveDay.hidden = moveTargets.length === 0;
  const msig = moveTargets.map((t) => `${t.date}|${t.label}`).join('\n');
  if (moveDay.dataset['sig'] !== msig) {
    moveDay.dataset['sig'] = msig;
    moveDay.replaceChildren(
      h('option', { value: '', text: tr('editor.act.moveToDay') }),
      ...moveTargets.map((t) => h('option', { value: t.date, text: t.label })),
    );
    moveDay.value = '';
  }
  paintFields(li, act, label);
}

/**
 * The parts of a row that depend only on its own place (name, time, notes, tags, labels with the name in them):
 * what a keystroke has to repaint. The position, the marker and the move targets come from the day, not from here.
 */
export function syncRowFields(li: HTMLElement, act: EActivity): void {
  (li as RowEl).__sig = ''; // the next full update of this row must run
  paintFields(li, act, li.dataset['label'] ?? '');
  const num = li.querySelector<HTMLElement>(`[${ROLE}="num"]`)!;
  const located = !!toCoords(act.lat, act.lng);
  num.setAttribute('aria-label', located ? tr('editor.act.numLabel', { label: li.dataset['label'] ?? '', name: act.name }) : tr('editor.act.numLabelNone', { label: li.dataset['label'] ?? '', name: act.name }));
}

function paintFields(li: HTMLElement, act: EActivity, label: string): void {
  const get = <T extends HTMLElement>(role: string): T => li.querySelector<T>(`[${ROLE}="${role}"]`)!;
  const active = document.activeElement;
  const located = !!toCoords(act.lat, act.lng);
  const name = get<HTMLInputElement>('name');
  if (active !== name) name.value = act.name;
  name.title = act.name; // the full name when the field shows an ellipsis
  const time = get<HTMLInputElement>('time');
  if (active !== time) time.value = act.time ? act.time.slice(0, 5) : '';
  time.parentElement?.toggleAttribute('data-empty', time.value === '');

  get<HTMLElement>('up').setAttribute('aria-label', tr('editor.act.moveUpLabel', { name: act.name }));
  get<HTMLElement>('down').setAttribute('aria-label', tr('editor.act.moveDownLabel', { name: act.name }));
  get<HTMLElement>('move-day').setAttribute('aria-label', tr('editor.act.moveDayLabel', { name: act.name }));
  get<HTMLElement>('delete').setAttribute('aria-label', tr('editor.act.deleteLabel', { name: act.name }));
  li.querySelector(`[${ROLE}="to-bank"]`)?.setAttribute('aria-label', tr('editor.bank.toBankLabel', { name: act.name }));
  get<HTMLElement>('grip').setAttribute('aria-label', isReorderModeEnabled() ? tr('editor.reorder.handleLabel', { name: act.name }) : tr('editor.act.gripLabel', { name: act.name }));
  get<HTMLElement>('toggle').setAttribute('aria-label', tr('editor.act.detailsLabel', { name: act.name }));
  get<HTMLElement>('more').setAttribute('aria-label', tr('editor.act.moreLabel', { name: act.name }));

  const tags = get<HTMLElement>('tags');
  tags.replaceChildren();
  // A chip that does not fit ends in an ellipsis (trip-edit-activity.css); its full text is in its title.
  const chip = (cls: string, text: string): HTMLElement => h('span', { class: cls, text, title: text });
  if (act.is_optional) tags.append(chip('te-tag te-tag--option', tr('editor.act.tagOption', { label })));
  if (act.is_generic) tags.append(chip('te-tag', tr('editor.act.tagGeneral')));
  else if (!located) tags.append(chip('te-tag te-tag--warn', tr('editor.act.noMapLocation')));
  if (act.notes) tags.append(chip('te-tag', tr('editor.act.tagNote')));
  // WP-16: who added the place, in words, on a trip somebody else works on (the server sends it only then; a place the
  // person adds in this session carries `added_by_you` from the store).
  const by = get<HTMLElement>('by');
  const showBy = (act.added_by_you || act.added_by_name) && isCollabVisibleEnabled();
  by.hidden = !showBy;
  by.textContent = showBy ? (act.added_by_you ? tr('editor.act.addedByYou') : tr('editor.act.addedBy', { name: act.added_by_name ?? '' })) : '';

  (li as RowEl).__sync?.(act);
}
