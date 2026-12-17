/**
 * Step 2, part 1 — the route: search a place to add a destination, see the
 * numbered list (the same numbers and colours as the map), reorder, open one.
 */

import { plural, t as tr, tNodes } from '@/i18n';
import { mountTripView } from './tripView';
import { cleanText, dayColor, isUndatedDestination, isValid, placeNameFromMapsUrl, routeStops, shortRange, suggestDestinationDates, validateNewDestinationDates, type EDest } from '../model';
import { daysBetween } from '@/modules/dates';
import { describeCountries, displayWrittenCountry, tripCountryCodes } from '@/modules/countries';
import type { Place } from '../model';
import { createPlaceBox } from '../ui/placeBox';
import { h, icon, announce } from '../ui/h';
import { reconcile, byKey } from '../ui/reconcile';
import { makeSortable } from '../ui/sortable';
import { runMotionTransition } from '@/modules/motion';
import { createTransitZone, type TransitZone } from './transitZone';
import { stageBudgetPrefill } from '@/modules/budgetPrefill';
import type { MountedView, ViewCtx } from './types';
import { paintMarker } from '@/modules/markerColors';

function placesIn(dest: EDest): number {
  return dest.days.reduce((n, d) => n + d.activities.length, 0);
}

/** Length in nights of the latest-ending stop (the one the next stop follows); fallback: 3. */
function prevDurationNights(dests: EDest[]): number {
  let latest: EDest | null = null;
  for (const d of dests) {
    if (d.start_date && d.end_date && d.start_date <= d.end_date && (!latest || d.end_date > latest.end_date!)) latest = d;
  }
  const nights = latest ? daysBetween(latest.start_date!, latest.end_date!) : null;
  return nights && nights > 0 ? nights : 3;
}

type PendingPlace =
  | { kind: 'place'; place: Place }
  | { kind: 'link'; pt: { lat: number; lng: number }; url: string }
  | { kind: 'text'; text: string }
  /** "Change dates" of a stop that is already on the route (same form, saves instead of adding). */
  | { kind: 'edit'; destKey: string };

export interface RouteViewOptions {
  /** Whether the trip card starts open (app.ts decides: an empty trip or a `#trip` link); it reports every change. */
  detailsOpen: boolean;
  onDetailsToggle(open: boolean): void;
}

export function mountRouteView(ctx: ViewCtx, opts: RouteViewOptions = { detailsOpen: false, onDetailsToggle() {} }): MountedView {
  const { store } = ctx;

  // ---- The trip card: name, dates, countries, description (was step 1). One line when closed, the form when open. ----
  const tripForm = mountTripView(ctx, { embedded: true, onDone: () => setDetails(false, true) });
  const cardSummary = h('small', { class: 'te-card-sum', id: 'trip-details-summary' });
  const cardAction = h('span', { class: 'te-card-act' });
  const cardToggle = h('button', { type: 'button', class: 'te-card-toggle', id: 'trip-details-toggle', attrs: { 'aria-expanded': 'false', 'aria-controls': 'trip-details-body' } },
    h('span', { class: 'te-card-head' }, h('strong', { text: tr('editor.trip.detailsTitle') }), cardSummary), cardAction);
  const cardBody = h('div', { class: 'te-card-body', id: 'trip-details-body', hidden: true }, tripForm.el);
  const card = h('section', { class: 'te-card', id: 'trip-details-card', attrs: { 'aria-label': tr('editor.trip.detailsTitle') } }, cardToggle, cardBody);

  function setDetails(open: boolean, focusToggle = false): void {
    cardBody.hidden = !open;
    cardToggle.setAttribute('aria-expanded', String(open));
    card.classList.toggle('is-open', open);
    cardAction.textContent = open ? tr('editor.trip.cardDone') : tr('editor.trip.cardEdit');
    opts.onDetailsToggle(open);
    if (focusToggle) cardToggle.focus();
  }
  function renderSummary(): void {
    const t = store.trip;
    const { codes } = tripCountryCodes(t);
    const span = t.start_date && t.end_date ? daysBetween(t.start_date, t.end_date) : null;
    const parts = [
      shortRange(t.start_date, t.end_date) || tr('editor.trip.cardNoDates'),
      span !== null && span >= 0 ? plural('common.days', span + 1) : '',
      codes.length ? describeCountries(codes) : '',
    ];
    cardSummary.textContent = parts.filter(Boolean).join(' · ');
  }
  cardToggle.addEventListener('click', () => setDetails(cardBody.hidden));

  // --- U2: inline date sub-form state ---
  let pendingPlace: PendingPlace | null = null;

  const pendingCityEl = h('strong', { class: 'te-pending-city' });
  const startInput = h('input', {
    type: 'date', id: 'dest-add-start', class: 'input',
    attrs: { 'aria-label': tr('editor.route.arrivalDate'), name: 'dest-start' },
  });
  const endInput = h('input', {
    type: 'date', id: 'dest-add-end', class: 'input',
    attrs: { 'aria-label': tr('editor.route.departureDate'), name: 'dest-end' },
  });
  const confirmBtn = h('button', { type: 'button', class: 'btn btn-primary', disabled: true }, tr('editor.route.addToRoute'));
  const cancelAddBtn = h('button', { type: 'button', class: 'btn btn-secondary' }, tr('common.cancel'));

  // Inline, next to the fields: what is wrong with these dates, before anything is added.
  const dateError = h('p', { class: 'field-error', id: 'dest-add-error', hidden: true, attrs: { role: 'alert' } });
  startInput.setAttribute('aria-describedby', 'dest-add-error');
  endInput.setAttribute('aria-describedby', 'dest-add-error');

  const dateSubForm = h('div', { class: 'te-add-dates', hidden: true },
    h('p', { class: 'te-add-dates-title' }, ...tNodes('editor.route.datesFor', { city: pendingCityEl })),
    h('div', { class: 'te-date-row' },
      h('label', { class: 'te-date-label', htmlFor: 'dest-add-start', text: tr('editor.city.arrival') }),
      startInput,
      h('label', { class: 'te-date-label', htmlFor: 'dest-add-end', text: tr('editor.city.departure') }),
      endInput,
    ),
    dateError,
    h('div', { class: 'te-date-actions' }, confirmBtn, cancelAddBtn),
  );

  /** Validate the typed dates against the trip and its stops; show the message and gate the confirm button. */
  function checkDates(): boolean {
    const editing = pendingPlace?.kind === 'edit' ? pendingPlace.destKey : null;
    const errors = validateNewDestinationDates(
      (startInput as HTMLInputElement).value, (endInput as HTMLInputElement).value, store.trip,
      store.trip.destinations.filter((d) => d._key !== editing),
    );
    const ok = isValid(errors);
    // No nagging about an arrival that is still empty: the button just stays disabled.
    const message = !(startInput as HTMLInputElement).value ? '' : (errors.start_date ?? errors.end_date ?? '');
    dateError.textContent = message;
    dateError.hidden = !message;
    for (const [input, bad] of [[startInput, errors.start_date], [endInput, errors.end_date]] as const) {
      if (bad && message) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
    (confirmBtn as HTMLButtonElement).disabled = !ok;
    return ok;
  }

  function pendingName(p: PendingPlace): string {
    return p.kind === 'place' ? p.place.name :
      p.kind === 'link' ? placeNameFromMapsUrl(p.url, tr('editor.place.newDestination')) :
      p.kind === 'edit' ? (store.dest(p.destKey)?.city_name ?? '') :
      p.text;
  }

  function showDateForm(p: PendingPlace): void {
    pendingPlace = p;
    pendingCityEl.textContent = pendingName(p);
    confirmBtn.textContent = p.kind === 'edit' ? tr('editor.route.saveDates') : tr('editor.route.addToRoute');

    const editing = p.kind === 'edit' ? store.dest(p.destKey) : undefined;
    const nights = prevDurationNights(store.trip.destinations);
    const suggested = editing
      ? { start_date: editing.start_date, end_date: editing.end_date }
      : suggestDestinationDates(store.trip, store.trip.destinations, nights);

    startInput.value = suggested.start_date ?? '';
    endInput.value = suggested.end_date ?? '';
    if (store.trip.start_date) startInput.setAttribute('min', store.trip.start_date);
    else startInput.removeAttribute('min');
    if (store.trip.end_date) {
      startInput.setAttribute('max', store.trip.end_date);
      endInput.setAttribute('max', store.trip.end_date);
    } else {
      startInput.removeAttribute('max');
      endInput.removeAttribute('max');
    }
    endInput.setAttribute('min', startInput.value || (store.trip.start_date ?? ''));

    checkDates();
    dateSubForm.hidden = false;
    startInput.focus();
  }

  function hideDateForm(focusTo: { focus(): void } | null = box): void {
    pendingPlace = null;
    dateSubForm.hidden = true;
    focusTo?.focus();
  }

  /** A stop that can take the trip's own dates as they are: the trip has both, and no other stop is in the way. */
  function tripDatesFit(): { start: string; end: string } | null {
    const { start_date: start, end_date: end } = store.trip;
    if (!start || !end) return null;
    return isValid(validateNewDestinationDates(start, end, store.trip, store.trip.destinations)) ? { start, end } : null;
  }

  function choose(p: Exclude<PendingPlace, { kind: 'edit' }>): void {
    const fit = tripDatesFit();
    if (!fit) { showDateForm(p); return; }
    const dest = addWith(p, fit.start, fit.end);
    // The card shows the dates and its menu has "Change dates": nothing is silent, nothing is repeated under the search box.
    announce(tr('editor.route.addedWithTripDates', { name: dest.city_name, range: shortRange(fit.start, fit.end) }));
    box.focus();
  }

  function confirmAdd(): void {
    const p = pendingPlace;
    if (!p || !checkDates()) return;
    const sd = startInput.value || null;
    const ed = endInput.value || null;
    if (p.kind === 'edit') {
      store.patchDestination(p.destKey, { start_date: sd, end_date: ed });
      const d = store.dest(p.destKey);
      hideDateForm(null);
      if (d) announce(tr('editor.route.datesSaved', { name: d.city_name, range: shortRange(sd, ed) }));
      byKey(list, p.destKey)?.querySelector<HTMLElement>('[data-role="open"]')?.focus();
      return;
    }
    addWith(p, sd, ed);
    hideDateForm();
  }

  function addWith(p: Exclude<PendingPlace, { kind: 'edit' }>, sd: string | null, ed: string | null): EDest {
    let dest: EDest;
    if (p.kind === 'place') {
      dest = store.addDestination(p.place, { start_date: sd, end_date: ed });
    } else if (p.kind === 'link') {
      dest = store.addDestination(
        { name: placeNameFromMapsUrl(p.url, tr('editor.place.newDestination')), country: '', lat: p.pt.lat, lng: p.pt.lng },
        { start_date: sd, end_date: ed },
      );
    } else {
      dest = store.addDestination(
        { name: cleanText(p.text).slice(0, 255), country: '', lat: null, lng: null },
        { start_date: sd, end_date: ed },
      );
    }
    announce(tr('editor.route.added', { name: dest.city_name, n: store.trip.destinations.indexOf(dest) + 1 }));
    requestAnimationFrame(() => byKey(list, dest._key)?.scrollIntoView?.({ block: 'nearest' }));
    return dest;
  }

  startInput.addEventListener('input', () => {
    const sv = (startInput as HTMLInputElement).value;
    endInput.setAttribute('min', sv || (store.trip.start_date ?? ''));
    // Clear end if it's now before start
    const ev = (endInput as HTMLInputElement).value;
    if (sv && ev && ev < sv) (endInput as HTMLInputElement).value = sv;
    checkDates();
  });
  endInput.addEventListener('input', checkDates);
  confirmBtn.addEventListener('click', confirmAdd);
  cancelAddBtn.addEventListener('click', () => {
    const edited = pendingPlace?.kind === 'edit' ? pendingPlace.destKey : null;
    hideDateForm(edited ? null : box);
    if (edited) byKey(list, edited)?.querySelector<HTMLElement>('[data-role="open"]')?.focus();
  });

  // --- Place search box ---
  const box = createPlaceBox({
    label: tr('editor.route.addDestination'),
    placeholder: tr('editor.route.searchPlaceholder'),
    hint: tr('editor.route.searchHint'),
    // Restricted to the trip's countries: the chosen ones, else those of its stops; none known = unrestricted.
    search: ctx.createSearch(() => ({ center: null, cityName: '', countrycodes: tripCountryCodes(store.trip).codes })),
    inputId: 'dest-search',
    onPlace: (place) => { choose({ kind: 'place', place }); },
    onLink: (pt, url) => { choose({ kind: 'link', pt, url }); },
    onFreeText: (text) => { choose({ kind: 'text', text }); },
    freeTextLabel: (t) => tr('editor.route.freeText', { text: t }),
  });

  // Says which countries the search above is limited to (nothing when none are known: then it is not limited).
  const scopeHint = h('p', { class: 'form-hint te-scope-hint', id: 'dest-scope-hint', hidden: true });
  function renderScopeHint(): void {
    const { codes, source } = tripCountryCodes(store.trip);
    scopeHint.hidden = source === 'none';
    if (source === 'none') return;
    const countries = describeCountries(codes);
    scopeHint.textContent = source === 'chosen'
      ? tr('editor.route.scopeChosen', { countries })
      : tr(codes.length === 1 ? 'editor.route.scopeDerivedOne' : 'editor.route.scopeDerivedMany', { countries });
  }

  const list = h('ul', { class: 'te-dest-list', id: 'destinations-list', attrs: { 'aria-label': tr('editor.route.listLabel'), 'aria-describedby': 'destinations-order-hint' } });
  const orderHint = h('p', { class: 'form-hint te-order-hint', id: 'destinations-order-hint' });
  const controls = new WeakMap<HTMLElement, { grip: HTMLElement; up: HTMLElement; down: HTMLElement; actions: HTMLElement }>();
  // TRANSIT-01: the legs that leave each stop sit under its row.
  const zones = new WeakMap<HTMLElement, TransitZone>();
  const empty = h('div', { class: 'te-empty', id: 'destinations-empty' },
    h('h3', { text: tr('editor.route.emptyTitle') }),
    h('p', { text: tr('editor.route.emptyBody') }),
  );

  function build(dest: EDest): HTMLElement {
    const grip = h('button', { type: 'button', class: 'te-grip', attrs: { 'data-role': 'grip' } }, icon('grip', 18));
    const open = h('button', { type: 'button', class: 'te-dest-open', attrs: { 'data-role': 'open' } },
      h('strong', { class: 'te-dest-name' }), h('small', { class: 'te-dest-meta' }));
    const up = h('button', { type: 'button', class: 'btn btn-secondary btn-icon te-icon-btn', title: tr('editor.act.moveUp'), attrs: { 'data-role': 'up' } }, icon('up', 16));
    const down = h('button', { type: 'button', class: 'btn btn-secondary btn-icon te-icon-btn', title: tr('editor.act.moveDown'), attrs: { 'data-role': 'down' } }, icon('down', 16));
    // The main action says what comes next ("Add places" while the stop is empty, then "Plan days"); it opens the same stop view as the name.
    const editDays = h('button', { type: 'button', class: 'btn btn-secondary te-edit-days-btn', attrs: { 'data-role': 'edit-days' } });
    // Delete is not beside it: it sits in this menu (the Undo bar still holds the city, its days and its places).
    const menuId = `dest-menu-${dest._key}`;
    const more = h('button', { type: 'button', class: 'btn btn-secondary btn-icon te-icon-btn te-dest-more', attrs: { 'data-role': 'more', 'aria-expanded': 'false', 'aria-controls': menuId } }, icon('more', 16));
    const del = h('button', { type: 'button', class: 'btn btn-danger te-dest-delete', attrs: { 'data-role': 'delete' } }, icon('trash', 16), h('span', { text: tr('editor.route.deleteDestination') }));
    const changeDates = h('button', { type: 'button', class: 'btn btn-secondary te-dest-change-dates', attrs: { 'data-role': 'change-dates' } }, tr('editor.route.changeDates'));
    const menu = h('div', { class: 'te-dest-menu', id: menuId, hidden: true }, changeDates, del);
    const actions = h('div', { class: 'te-row-actions' }, up, down, editDays, more);
    const li = h('li', { class: 'te-dest' },
      grip,
      h('span', { class: 'te-num', attrs: { 'aria-hidden': 'true' } }),
      open,
      actions,
      menu,
    );
    const setMenu = (on: boolean): void => {
      menu.hidden = !on;
      more.setAttribute('aria-expanded', String(on));
    };
    more.addEventListener('click', () => setMenu(menu.hidden));
    li.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { setMenu(false); more.focus(); } });
    controls.set(li, { grip, up, down, actions });
    const zone = createTransitZone(store.transitEditor, ctx.access.can('owner_data'), ctx.access.can('edit_content'),
      ctx.access.can('owner_data') ? (draft) => { stageBudgetPrefill(draft); ctx.go({ step: 'budget' }); } : undefined);
    zones.set(li, zone);
    li.append(zone.el);
    open.addEventListener('click', () => ctx.go({ step: 'city', destKey: dest._key, date: null }));
    // F1: edit days button navigates to city step, same as clicking the dest name
    editDays.addEventListener('click', () => ctx.go({ step: 'city', destKey: dest._key, date: null }));
    up.addEventListener('click', () => move(dest._key, -1));
    down.addEventListener('click', () => move(dest._key, 1));
    changeDates.addEventListener('click', () => { setMenu(false); showDateForm({ kind: 'edit', destKey: dest._key }); });
    del.addEventListener('click', () => {
      // Undoable (the Undo bar holds the city, its days and its places for 10 s), so no dialog; the announcement says what went with it.
      const places = placesIn(dest);
      store.removeDestination(dest._key);
      announce(places > 0 ? tr('editor.route.deletedCity', { name: dest.city_name, places: plural('editor.count.places', places) }) : tr('editor.route.deleted', { name: dest.city_name }));
      box.focus();
    });
    return li;
  }

  function move(key: string, delta: number): void {
    const i = store.trip.destinations.findIndex((d) => d._key === key);
    if (i < 0) return;
    store.moveDestination(key, i + delta);
    const to = store.trip.destinations.findIndex((d) => d._key === key);
    if (to === i) return;
    announce(tr('editor.route.movedPosition', { name: store.trip.destinations[to]!.city_name, n: to + 1, total: store.trip.destinations.length }));
    restoreFocus(key, delta < 0 ? 'up' : 'down');
  }

  function restoreFocus(key: string, role: string): void {
    requestAnimationFrame(() => {
      const row = byKey(list, key);
      const target = row?.querySelector<HTMLElement>(`[data-role="${role}"]:not(:disabled)`) ?? row?.querySelector<HTMLElement>('[data-role="grip"]');
      target?.focus();
    });
  }

  /** The store keeps the destinations chronological (undated last), so this is the display order. */
  function getSortedDests(): EDest[] {
    return [...store.trip.destinations];
  }

  function render(): void {
    // B1: render in chronological order
    renderScopeHint();
    const dests = getSortedDests();
    const stops = routeStops({ destinations: dests });
    empty.hidden = dests.length > 0;
    list.hidden = dests.length === 0;
    reconcile(list, dests, (d) => d._key, build, undefined, true);
    const firstUndated = dests.findIndex(isUndatedDestination);
    const undated = firstUndated < 0 ? 0 : dests.length - firstUndated;
    orderHint.hidden = dests.length === 0;
    orderHint.textContent = undated > 0 ? tr('editor.route.orderHintUndated') : tr('editor.route.orderHint');
    dests.forEach((d, i) => {
      const li = byKey(list, d._key);
      if (!li) return;
      const stop = stops[i]!;
      const num = li.querySelector<HTMLElement>('.te-num')!;
      num.textContent = String(i + 1);
      paintMarker(num, dayColor(i));
      li.querySelector('.te-dest-name')!.textContent = d.city_name;
      const places = placesIn(d);
      const parts = [displayWrittenCountry(d.country), shortRange(d.start_date, d.end_date) || tr('editor.route.addDates'), plural('editor.count.places', places)];
      if (!stop.coords) parts.push(tr('editor.route.notOnMap'));
      li.querySelector('.te-dest-meta')!.textContent = parts.filter(Boolean).join(' · ');
      const open = li.querySelector<HTMLElement>('[data-role="open"]')!;
      open.setAttribute('aria-label', tr('editor.route.openLabel', { n: i + 1, name: d.city_name }));
      // A stop with dates sits where its dates put it: no handle, no arrows. Only stops without
      // dates (which stay after the dated ones) can be moved by hand.
      const c = controls.get(li)!;
      const movable = isUndatedDestination(d);
      li.classList.toggle('te-dest--fixed', !movable);
      if (movable) {
        if (!c.grip.isConnected) li.insertBefore(c.grip, li.firstChild);
        if (!c.up.isConnected) c.actions.prepend(c.up, c.down);
        (c.up as HTMLButtonElement).disabled = i === firstUndated;
        (c.down as HTMLButtonElement).disabled = i === dests.length - 1;
        c.grip.setAttribute('aria-label', tr('editor.route.reorderLabel', { name: d.city_name }));
        c.up.setAttribute('aria-label', tr('editor.route.moveUpLabel', { name: d.city_name }));
        c.down.setAttribute('aria-label', tr('editor.route.moveDownLabel', { name: d.city_name }));
      } else {
        c.grip.remove(); c.up.remove(); c.down.remove();
      }
      li.querySelector<HTMLElement>('[data-role="delete"]')!.setAttribute('aria-label', tr('editor.route.deleteLabel', { name: d.city_name }));
      li.querySelector<HTMLElement>('[data-role="more"]')!.setAttribute('aria-label', tr('editor.route.moreLabel', { name: d.city_name }));
      const days = li.querySelector<HTMLElement>('[data-role="edit-days"]')!;
      days.textContent = tr(places > 0 ? 'editor.route.planDays' : 'editor.route.addPlaces');
      days.setAttribute('aria-label', tr(places > 0 ? 'editor.route.planDaysLabel' : 'editor.route.addPlacesLabel', { name: d.city_name }));
      zones.get(li)?.update(d, dests[i + 1] ?? null);
    });
  }

  const stopSort = makeSortable(list, {
    handle: '[data-role="grip"]',
    // Motion v2: a stop dropped in a new place travels there. Only a drop: the buttons and the arrow keys stay instant, since
    // they come in quick succession (trip-edit/ui/slideRows.ts says why).
    onDrop: (commit) => runMotionTransition('reorder', commit, { named: () => Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-key]')) }),
    onMove: (from, to) => {
      const dest = store.trip.destinations[from];
      if (!dest) return;
      store.moveDestination(dest._key, to);
      const now = store.trip.destinations.findIndex((d) => d._key === dest._key);
      if (now !== from) announce(tr('editor.route.movedPosition', { name: dest.city_name, n: now + 1, total: store.trip.destinations.length }));
      restoreFocus(dest._key, 'grip');
    },
  });

  const el = h('div', { class: 'te-view te-route' },
    h('h2', { class: 'te-h2', text: tr('editor.route.title') }),
    card,
    box.el,
    scopeHint,
    dateSubForm,
    empty,
    list,
    orderHint,
  );
  render();
  renderSummary();
  setDetails(opts.detailsOpen);
  const stopTransits = store.transitEditor.subscribe(render);

  return {
    el,
    update(event) {
      tripForm.update(event);
      if (event.kind === 'trip' || event.kind === 'structure') renderSummary();
      if (event.kind !== 'trip') render(); else renderScopeHint();
    },
    openDetails() {
      setDetails(true);
      requestAnimationFrame(() => cardBody.querySelector<HTMLElement>('#trip-name')?.focus());
    },
    destroy() { stopSort(); stopTransits(); tripForm.destroy(); },
  };
}
