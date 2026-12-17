/**
 * Step 2, part 2 — one city: its dates, the day chips, the places of the
 * selected day (add by search, by pasted link or by dropping a pin; drag to
 * order; flag alternatives and general areas) and the hotel.
 */

import { plural, t as tr, intlLocale } from '@/i18n';
import { toCoords } from '@/modules/tripAdapter';
import { daysBetween } from '@/modules/dates';
import {
  cleanText, dayChips, findDestinationOverlap, shortRange, dayColor, DAY_COLORS, dayColorName, pinnedPlaceName, isValid, validateDestinationFields, placeNameFromMapsUrl, validateHttpUrl,
  LIMITS, type DayChip, type EActivity, type EDest,
} from '../model';
import { markerLabels } from '../previewModel';
import { field } from '../ui/fields';
import { h, icon, announce, append } from '../ui/h';
import { createPlaceBox } from '../ui/placeBox';
import { isCoarsePointer, pickHintText } from '../ui/pickHint';
import { reconcile, byKey } from '../ui/reconcile';
import { makeSortable } from '../ui/sortable';
import { dropMove } from '../ui/slideRows';
import { dayTabTransition } from '@/modules/motion';
import { buildActivityRow, disposeActivityRow, updateActivityRow } from './activityRow';
import type { CityCanvasPort, MountedView, ViewCtx } from './types';
import { displayWrittenCountry, tripCountryCodes } from '@/modules/countries';
import { googleMapsPlaceUrl } from '@/modules/mapsLink';
import type { SearchScope } from '@/modules/placeScope';
import { fetchSuggestionCandidates, pickSuggestions, type SuggestionCandidate } from '@/modules/suggestions';
import type { SuggestionWhy } from '@/modules/intel/suggestWhy';
import type { DayHintsView } from './dayHints';
import { withFieldAttrs } from '@/modules/formAttrs';
import { timeEntrySwitch } from '@/modules/typedTime';
import { isAddDefaultEnabled } from '@/modules/addPlaceFlag';
import { recallLastDay, rememberLastDay } from '../lastDay';
import type { AddHow, AddPlaceUi } from '../addPlace';
import { isReorderModeEnabled } from '@/modules/reorderModeFlag';
import type { ReorderMode } from './reorderMode';
import { isPlaceBankEnabled } from '@/modules/placeBankFlag';
import type { PlaceBankView } from './placeBank';
import { isMapCanvasEnabled } from '@/modules/mapCanvasFlag';

/**
 * A disclosure: a 44px toggle (`aria-expanded`, `aria-controls`) and the panel it shows or hides. Unlike <details> the toggle can
 * sit on a band of its own next to other controls while the panel opens under the band.
 */
function disclosure(id: string, controls: string, label: string, summary?: HTMLElement): HTMLButtonElement {
  return h('button', { type: 'button', class: 'te-disc', id, attrs: { 'aria-expanded': 'false', 'aria-controls': controls } },
    h('span', { class: 'te-disc-label', text: label }), summary ?? null);
}
function setDisclosure(toggle: HTMLElement, panel: HTMLElement, open: boolean): void {
  panel.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}

/** The day's name: its label, plus "Day n" unless the label already says it (a label of "Day 2" on day 2 read "Day 2 · Day 2"). */
export function dayHeading(chip: Pick<DayChip, 'label' | 'number'>): string {
  const says = new RegExp(`(^|\\D)${chip.number}(\\D|$)`).test(chip.label) && /\b(day|d[ií]a)\b/i.test(chip.label);
  return says ? chip.label : tr('editor.city.dayHeading', { label: chip.label, n: chip.number });
}

/** "22 Feb - 26 Feb, 5 days", or the not-set-yet line: what City details shows while closed. */
export function cityDetailsSummary(start: string | null, end: string | null): string {
  const range = shortRange(start, end);
  if (!range) return tr('editor.trip.cardNoDates');
  const span = start && end ? daysBetween(start, end) : null;
  return span !== null && span >= 0 ? `${range}, ${plural('common.days', span + 1)}` : range;
}

/** From this many places a day is "long": rows off screen are not laid out (content-visibility, trip-edit-activity.css). */
const LONG_DAY = 30;
/** What each day chip was last drawn from (see `render`). */
const chipSigs = new WeakMap<HTMLElement, string>();

export function mountCityView(ctx: ViewCtx, destKey: string, initialDate: string | null): MountedView {
  const { store } = ctx;
  let dest: EDest | undefined = store.dest(destKey);

  if (!dest) {
    const gone = h('div', { class: 'te-view' }, h('p', { class: 'te-empty', text: tr('editor.city.gone') }),
      h('button', { type: 'button', class: 'btn btn-secondary', on: { click: () => ctx.go({ step: 'route' }) } }, tr('editor.city.backToDestinations')));
    return { el: gone, update() {}, destroy() {} };
  }

  // WP-13: with the switch on, a city opens on the day last edited in this trip on this device (when it is one of this city's days),
  // else on the first day with places, else the first day: the add box below always says which day a place will go to.
  const addDefaultOn = isAddDefaultEnabled();
  const initialChips = dayChips(dest);
  const lastDay = addDefaultOn && !initialDate ? recallLastDay(store.trip.id) : null;
  const recalled = lastDay !== null && initialChips.some((c) => c.date === lastDay) ? lastDay : null;
  let date: string | null = initialDate && initialChips.some((c) => c.date === initialDate)
    ? initialDate
    : recalled ?? (initialChips.find((c) => c.activityCount > 0) ?? initialChips[0])?.date ?? null;
  let addUi: AddPlaceUi | null = null;
  // The place bank (docs/design/PLACE-BANK.md, VITE_FEATURE_PLACE_BANK): while it is shown, what the add box, the pin and the
  // suggestions add goes to the trip's ideas instead of the selected day. A trip without any place yet opens on it.
  const bankFlag = isPlaceBankEnabled();
  let bankOn = bankFlag && !initialDate && store.trip.destinations.every((x) => x.days.every((d) => d.activities.length === 0));
  let bank: PlaceBankView | null = null;
  let lastRemembered = '';
  const remember = (d: string | null): void => {
    if (!addDefaultOn || !d || d === lastRemembered) return;
    lastRemembered = d;
    rememberLastDay(store.trip.id, d);
  };

  // ---- header + details ---------------------------------------------------------
  const back = h('button', { type: 'button', class: 'te-back-btn', id: 'city-back', title: tr('editor.city.allDestinations'), on: { click: () => { ctx.pickOnMap(null); ctx.go({ step: 'route' }); } } }, icon('back', 24), h('span', { class: 'sr-only', text: tr('editor.city.allDestinations') }));
  const title = h('h2', { class: 'te-h2 te-city-title', id: 'city-title' });
  const subtitle = h('p', { class: 'te-city-sub', id: 'city-subtitle' });

  const cityInput = withFieldAttrs(h('input', { type: 'text', id: 'dest-city', maxLength: LIMITS.city }), 'place');
  const countryInput = withFieldAttrs(h('input', { type: 'text', id: 'dest-country', maxLength: LIMITS.country }), 'place');
  const zoomInput = h('input', { type: 'range', id: 'dest-zoom', min: '1', max: '19', step: '1' });
  const zoomOut = h('output', { class: 'te-zoom-out', htmlFor: 'dest-zoom' });
  const fCity = field(tr('editor.city.city'), cityInput);
  const fCountry = field(tr('editor.city.country'), countryInput);
  const moveCity = createPlaceBox({
    label: tr('editor.city.moveLabel'), placeholder: tr('editor.city.movePlaceholder'), search: ctx.createSearch(), inputId: 'dest-relocate',
    onPlace: (p) => { store.patchDestination(destKey, { lat: p.lat, lng: p.lng }, true); announce(tr('editor.city.locationUpdated')); },
    onLink: (pt) => { store.patchDestination(destKey, { lat: pt.lat, lng: pt.lng }, true); announce(tr('editor.city.locationUpdated')); },
  });
  const startInput = h('input', { type: 'date', id: 'dest-start' });
  const endInput = h('input', { type: 'date', id: 'dest-end' });
  const fStart = field(tr('editor.city.arrival'), startInput, { className: 'te-date' });
  const fEnd = field(tr('editor.city.departure'), endInput, { className: 'te-date' });
  const datesRow = h('div', { class: 'form-row te-dates' }, fStart.el, fEnd.el);
  // City details: a toggle on the city band (its line says the dates and the length) that opens the form under the band.
  const detailsSum = h('span', { class: 'te-disc-sum', id: 'city-details-summary' });
  const cityToggle = disclosure('city-details-toggle', 'city-details', tr('editor.city.details'), detailsSum);
  const cityDetails = h('div', { class: 'te-disc-body', id: 'city-details', hidden: true },
    datesRow,
    h('div', { class: 'form-row' }, fCity.el, fCountry.el),
    h('div', { class: 'form-group' }, h('label', { htmlFor: 'dest-zoom', text: tr('editor.city.zoom') }), h('div', { class: 'range-row' }, zoomInput, zoomOut),
      h('p', { class: 'form-hint', text: tr('editor.city.zoomHint') })),
    moveCity.el,
  );

  // ---- days ------------------------------------------------------------------------
  const chipsHost = h('div', { class: 'day-selector te-days', id: 'day-chips', attrs: { role: 'tablist', 'aria-label': tr('editor.city.daysLabel') } });
  const noDates = h('p', { class: 'te-empty te-empty--inline', id: 'no-dates', hidden: true, text: tr('editor.city.noDates') });
  const bankToggle = bankFlag
    ? h('button', { type: 'button', class: 'btn btn-secondary btn-small te-bank-toggle', id: 'place-bank-toggle', attrs: { 'aria-pressed': 'false', 'aria-controls': 'place-bank', 'data-allow-readonly': '' } })
    : null;
  const bankSlot = bankFlag ? h('div', { class: 'te-bank-slot' }) : null;
  // The day is named once, by its chip; this heading stays for the panel's name and the sheet's title, read but not drawn.
  const dayTitle = h('h3', { class: 'te-day-title sr-only', id: 'day-title' });
  const dayLabelInput = withFieldAttrs(h('input', { type: 'text', id: 'day-label', maxLength: 255, placeholder: tr('editor.city.dayTitlePlaceholder') }), 'title');
  const fDayLabel = field(tr('editor.city.dayTitle'), dayLabelInput);
  // The day's colour: its numbered markers on the map, the dot of its chip and its group in the list.
  // The demo hand-picks a colour per day; the default is the palette position, this lets the user match it.
  const colorRadios = DAY_COLORS.map((hex, i) => h('input', {
    type: 'radio', name: 'day-color', value: hex, class: 'te-swatch', title: dayColorName(i),
    attrs: { 'aria-label': dayColorName(i) }, style: `--swatch:${hex}`,
  }));
  const colorGroup = h('fieldset', { class: 'te-day-colors', id: 'day-color' },
    h('legend', { text: tr('editor.city.dayColour') }), h('div', { class: 'te-swatches' }, ...colorRadios));
  // V4-07: the options toggle says how many day hints there are (modules/intel, views/dayHints.ts); empty while there are none.
  const hintSum = h('span', { class: 'te-disc-sum', id: 'day-hints-summary' });
  const dayOptionsToggle = disclosure('day-options-toggle', 'day-options', tr('editor.city.dayOptions'), hintSum);
  dayOptionsToggle.hidden = true;
  const dayOptions = h('div', { class: 'te-disc-body', id: 'day-options', hidden: true }, fDayLabel.el, colorGroup);
  const list = h('ul', { class: 'te-acts', id: 'activity-list', attrs: { 'aria-label': tr('editor.city.placesLabel') } });
  const emptyDay = h('div', { class: 'te-empty', id: 'activities-empty' },
    h('h3', { text: tr('editor.city.emptyTitle') }),
    h('p', { text: tr('editor.city.emptyBody') }));

  // The "add a place" search never reaches further than MAX_PLACE_DISTANCE_KM from this stop's city
  // (modules/placeScope.ts); a stop with no coordinates falls back to the trip's countries.
  const actScope = (): SearchScope => {
    const c = dest ? toCoords(dest.lat, dest.lng) : undefined;
    return {
      center: c ? { lat: c[0], lng: c[1] } : null,
      cityName: dest?.city_name ?? '',
      countrycodes: tripCountryCodes(store.trip).codes,
    };
  };
  const actSearch = ctx.createSearch(actScope);

  const addBox = createPlaceBox({
    label: tr('editor.city.addPlace'), placeholder: tr('editor.city.addPlaceholder'), search: actSearch, inputId: 'act-search',
    onPlace: (p) => addPlace({ name: p.name, lat: p.lat, lng: p.lng }),
    // A link the owner pasted is the link they want: it wins over the one built from the name.
    onLink: (pt, url, info) => addPlace(info
      ? { name: info.name ?? pinnedPlaceName(), lat: pt.lat, lng: pt.lng, maps_url: info.url }
      : { name: placeNameFromMapsUrl(url), lat: pt.lat, lng: pt.lng, maps_url: validateHttpUrl(url) ? null : url }),
    onFreeText: (t) => addPlace({ name: cleanText(t).slice(0, LIMITS.activityName) }),
    freeTextLabel: (t) => tr('editor.city.freeText', { text: t }),
  });
  // VITE_FEATURE_MAP_CANVAS: the box's results are drawn on the map too (a tap on one opens the map's add sheet). The list
  // stays the way to add them without the map (WCAG 2.5.7).
  const canvasOn = isMapCanvasEnabled() && typeof ctx.showResults === 'function';
  const stopResults = canvasOn
    ? actSearch.subscribe((s) => {
      ctx.showResults?.(s.status === 'results' ? s.places.map((p) => ({ name: p.name, label: p.label, lat: p.lat, lng: p.lng })) : null);
    })
    : null;
  const pickBtn = h('button', { type: 'button', class: 'btn btn-secondary te-pick', id: 'pick-pin', attrs: { 'aria-pressed': 'false' } }, icon('pin', 16), tr('editor.city.dropPin'));
  const pickHintMsg = h('span', { id: 'pick-hint-text', attrs: { role: 'status' } });
  const pickHintCancel = h('button', { type: 'button', class: 'btn btn-secondary te-pick-cancel', id: 'pick-hint-cancel', hidden: true, on: { click: () => { ctx.pickOnMap(null); syncPick(); pickBtn.focus(); } } }, tr('common.cancel'));
  const pickHint = h('p', { class: 'te-pick-hint form-hint', id: 'pick-hint', hidden: true, attrs: { 'aria-hidden': 'true', inert: '' } }, pickHintMsg, pickHintCancel);
  // With the WP-13 switch on, the confirmation row sits right under the box and the extra buttons beside "Drop a pin"; their code is a lazy chunk.
  const addedSlot = addDefaultOn ? h('div', { class: 'te-added-slot' }) : null;
  const addTools = addDefaultOn ? h('div', { class: 'te-add-tools' }, pickBtn) : null;
  const composer = h('div', { class: 'te-composer', id: 'composer' }, addBox.el, addedSlot, h('div', { class: 'te-composer-or' }, h('span', { text: tr('editor.city.or') })), addTools ?? pickBtn, pickHint);

  // ---- hotel ----------------------------------------------------------------------------
  const hotelHost = h('section', { class: 'te-hotel', id: 'hotel-section', attrs: { 'aria-labelledby': 'hotel-title' } });

  // ---- suggestions ---------------------------------------------------------------------
  const suggestionsSection = h('div', { class: 'te-suggestions', hidden: true });

  // WP-07: the one "Type times" switch of this screen (every place's time field follows it); it is under the list, with the
  // place composer, so the first row stays where WP-06 put it, and it shows only while the day has places.
  const timeSwitch = timeEntrySwitch();
  // WP-14: the Reorder mode's toggle sits on the day's title line (the first place row keeps its place; see the doc). Off, the
  // panel is exactly as it was.
  const reorderOn = isReorderModeEnabled();
  const reorderBtn = reorderOn
    ? h('button', { type: 'button', class: 'btn btn-secondary btn-small te-reorder-btn', id: 'reorder-toggle', hidden: true, attrs: { 'aria-pressed': 'false' } }, icon('grip', 16), tr('editor.reorder.mode'))
    : null;
  const dayHead = h('div', { class: 'te-day-head' }, dayTitle, dayOptionsToggle, reorderBtn);
  const dayPanel = h('section', { class: 'te-day-panel', id: 'day-panel', attrs: { role: 'tabpanel', 'aria-labelledby': 'day-title' } }, dayHead, dayOptions, emptyDay, list, timeSwitch, bankSlot, composer);

  const el = h('div', { class: 'te-view te-city' },
    h('div', { class: 'te-city-top' }, back, h('header', { class: 'te-city-head' }, title, subtitle), cityToggle),
    cityDetails,
    bankToggle ? h('div', { class: 'te-days-row' }, bankToggle, chipsHost) : chipsHost,
    noDates,
    dayPanel,
    suggestionsSection,
    hotelHost,
  );

  // ---- behaviour ---------------------------------------------------------------------------
  cityToggle.addEventListener('click', () => setDisclosure(cityToggle, cityDetails, cityDetails.hidden));
  dayOptionsToggle.addEventListener('click', () => setDisclosure(dayOptionsToggle, dayOptions, dayOptions.hidden));
  function curChips(): DayChip[] { return dest ? dayChips(dest) : []; }
  function chipOf(d: string | null): DayChip | undefined { return curChips().find((c) => c.date === d); }

  /** `animate`: a tap or key press of the person on a day tab (motion v2 may slide the day in); anything else is instant. */
  function selectDate(next: string | null, animate = false): void {
    const was = date;
    bankOn = false;
    date = next;
    const apply = (): void => {
      ctx.go({ step: 'city', destKey, date });
      render();
      mode?.sync({ kind: 'structure' });
    };
    dayTabTransition(animate, apply, curChips().map((c) => c.date), was, next);
  }

  /**
   * `from`: where the add came from. After the search box the focus goes back to it (the next search); after a suggestion
   * card it goes to the next card's add button, never to a text field, so a phone does not open its keyboard over the
   * suggestions that are left (E-02 of docs/design/ux-ronda-4/heuristica-wcag22.md).
   */
  function addPlace(a: { name: string; lat?: number; lng?: number; maps_url?: string | null }, how: AddHow = 'place', from: 'box' | { suggestion: number } = 'box'): EActivity | null {
    if (bankOn) { addIdea(a, from); return null; }
    if (!date) return null;
    // maps_url: what the owner pasted, else a Google Maps search for "name, city" so "View on Maps" opens the
    // PLACE (free, no Places API; modules/mapsLink.ts). Null only when the name says nothing a search could find.
    const maps_url = a.maps_url ?? googleMapsPlaceUrl({ name: a.name, city: dest?.city_name, country: dest?.country, lat: a.lat, lng: a.lng });
    const act = store.addActivity(destKey, date, { name: a.name, lat: a.lat ?? null, lng: a.lng ?? null, maps_url });
    if (!act) return null;
    remember(date);
    // The confirmation row (WP-13) is a role=status region and says it once; before its chunk has loaded, and with the switch off, the shared announcer does.
    if (addUi) addUi.added(act, how);
    else announce(tr('editor.city.added', { name: a.name, day: chipOf(date)?.label ?? tr('editor.city.thisDay') }));
    requestAnimationFrame(() => {
      const row = byKey(list, act._key);
      row?.scrollIntoView?.({ block: 'nearest' });
      row?.classList.add('is-new');
      window.setTimeout(() => row?.classList.remove('is-new'), 1200);
      if (from !== 'box') focusAfterSuggestion(from.suggestion, row);
    });
    if (from === 'box') addBox.focus();
    return act;
  }

  /** The add button of the card now at `index` (the one that took the added card's place), else the last card's, else the added row's Details. */
  function focusAfterSuggestion(index: number, row: Element | null): void {
    if (destroyed) return;
    const adds = suggestionsSection.hidden ? [] : Array.from(suggestionsSection.querySelectorAll<HTMLButtonElement>('.te-suggestion-add'));
    const next = adds[Math.min(index, adds.length - 1)] ?? row?.querySelector<HTMLElement>('[data-role="toggle"]') ?? null;
    next?.focus();
  }

  /** Save a place as an idea of the trip (the bank is shown): no day yet. */
  function addIdea(a: { name: string; lat?: number; lng?: number; maps_url?: string | null }, from: 'box' | { suggestion: number } = 'box'): void {
    const maps_url = a.maps_url ?? googleMapsPlaceUrl({ name: a.name, city: dest?.city_name, country: dest?.country, lat: a.lat, lng: a.lng });
    // 0043: with two or more cities an idea added here is this city's; with one it stays an idea of the whole trip.
    const city = store.trip.destinations.length >= 2 ? destKey : null;
    store.addBankPlace({ name: a.name, lat: a.lat ?? null, lng: a.lng ?? null, maps_url, destKey: city });
    announce(tr('editor.bank.added', { name: a.name }));
    if (from === 'box') addBox.focus();
    else requestAnimationFrame(() => focusAfterSuggestion(from.suggestion, null));
  }

  /** VITE_FEATURE_MAP_CANVAS: the map canvas adds through the same store calls as the list (the outbox keeps them). */
  const canvas: CityCanvasPort | undefined = canvasOn ? {
    day() {
      const chip = date ? chipOf(date) : undefined;
      return chip && chip.date ? { date: chip.date, label: chip.label } : null;
    },
    add(place, to, from) {
      if (!ctx.access.can('edit_content')) return false;
      const maps_url = googleMapsPlaceUrl({ name: place.name, city: dest?.city_name, country: dest?.country, lat: place.lat, lng: place.lng });
      if (to === 'idea') {
        if (!bankFlag) return false;
        store.addBankPlace({ name: place.name, lat: place.lat, lng: place.lng, maps_url });
        announce(tr('editor.bank.added', { name: place.name }));
      } else {
        // The day the sheet named, even while the list shows the ideas: the press chose it.
        if (!date) return false;
        const act = store.addActivity(destKey, date, { name: place.name, lat: place.lat, lng: place.lng, maps_url });
        if (!act) return false;
        remember(date);
        if (addUi) addUi.added(act, 'place');
        else announce(tr('editor.city.added', { name: place.name, day: chipOf(date)?.label ?? tr('editor.city.thisDay') }));
      }
      if (from === 'result') addBox.clear();
      return true;
    },
    schedule(ideaKey) {
      if (!bankFlag || !date || !ctx.access.can('edit_content')) return false;
      const idea = store.idea(ideaKey);
      const act = store.scheduleBankPlace(ideaKey, destKey, date);
      if (!act) return false;
      remember(date);
      announce(tr('editor.bank.moved', { name: idea?.name ?? act.name, day: chipOf(date)?.label ?? tr('editor.city.thisDay') }));
      return true;
    },
  } : undefined;

  function setBank(on: boolean): void {
    if (!bankFlag || on === bankOn) return;
    bankOn = on;
    render();
  }
  bankToggle?.addEventListener('click', () => setBank(!bankOn));

  // ---- suggestions -----------------------------------------------------------------------------
  // The candidates are fetched once per visit; what is shown is re-picked from them on every change, so an
  // added place is replaced by the next candidate and a place that is already planned is never offered.
  let candidates: SuggestionCandidate[] | null = null;
  let shownKey = '';
  let destroyed = false;

  // The "why" maths is a lazy chunk shared with the day hints: it is loaded with the candidates, so the cards that need it already have it.
  let intel: { why: typeof import('@/modules/intel/whyBundle').suggestionWhy; km: typeof import('@/modules/intel/whyBundle').formatKm } | null = null;
  function whyText(why: SuggestionWhy, city: string): string {
    const tag = intlLocale();
    const formatKm = intel!.km;
    if (why.kind === 'near') return tr('hints.why.near', { place: why.place, distance: formatKm(why.km, tag) });
    if (why.kind === 'room') return plural('hints.why.room', why.places);
    return why.km === null ? tr('hints.why.cityOnly', { city }) : tr('hints.why.city', { distance: formatKm(why.km, tag) });
  }

  function renderSuggestions(): void {
    const shown = candidates && dest && date ? pickSuggestions(candidates, [...dest.days.flatMap((d) => d.activities), ...(bankFlag ? store.trip.bank : [])].map((x) => {
      const c = toCoords(x.lat, x.lng);
      return { name: x.name, lat: c?.[0], lng: c?.[1] };
    })) : [];
    if (shown.length === 0) { suggestionsSection.hidden = true; suggestionsSection.replaceChildren(); shownKey = ''; return; }
    if (!dest) return;
    const cur = dest;
    const dayPlaces = (date ? cur.days.find((d) => d.date === date)?.activities ?? [] : []).map((x) => {
      const c = toCoords(x.lat, x.lng);
      return { name: x.name, lat: c?.[0], lng: c?.[1] };
    });
    const centre = toCoords(cur.lat, cur.lng);
    const key = `${date}\u0001${dayPlaces.map((p) => p.name).join('\u0002')}\u0001${shown.map((s) => s.name).join('\u0000')}`;
    if (key === shownKey && !suggestionsSection.hidden) return; // unchanged: keep the cards (and their pictures) as they are
    shownKey = key;
    const listEl = h('div', { class: 'te-suggestions-list' });
    for (const [index, item] of shown.entries()) {
      const addBtn = h('button', { type: 'button', class: 'btn btn-sm te-suggestion-add', text: tr('editor.city.suggestAdd'), attrs: { 'aria-label': tr('editor.city.suggestAddLabel', { name: item.name }) } });
      addBtn.addEventListener('click', () => addPlace({ name: item.name, lat: item.lat, lng: item.lng }, 'place', { suggestion: index }));
      // No picture: no <img> (an empty one shows its alt text in a grey box); a broken one is dropped.
      let img: HTMLImageElement | null = null;
      if (item.imageUrl) {
        img = h('img', { class: 'te-suggestion-img', alt: '' }) as HTMLImageElement;
        img.addEventListener('error', () => img?.remove());
        img.src = item.imageUrl;
      }
      const why = intel?.why({ lat: item.lat, lng: item.lng }, dayPlaces, centre ? { lat: centre[0], lng: centre[1] } : null);
      listEl.appendChild(h('div', { class: 'te-suggestion-card' },
        img,
        h('div', { class: 'te-suggestion-body' },
          h('strong', { class: 'te-suggestion-name', text: item.name }),
          h('p', { class: 'te-suggestion-desc', text: item.description ?? '' }),
          why ? h('p', { class: 'te-suggestion-why form-hint', text: whyText(why, cur.city_name) }) : null,
          addBtn,
        ),
      ));
    }
    suggestionsSection.replaceChildren(h('h3', { class: 'te-suggestions-title', text: tr('editor.city.suggestions') }), listEl);
    suggestionsSection.hidden = false;
  }

  async function loadSuggestions(): Promise<void> {
    if (!dest) return;
    suggestionsSection.hidden = true;
    const c = toCoords(dest.lat, dest.lng);
    const got = await fetchSuggestionCandidates({ lat: c?.[0] ?? null, lng: c?.[1] ?? null, city: dest.city_name });
    if (destroyed) return;
    candidates = got; // null (a failed request) keeps the panel hidden
    renderSuggestions();
    if (got && !intel) {
      // The cards are on screen; the why line joins them as soon as its chunk (the maths and the texts) has loaded.
      void import('@/modules/intel/whyBundle').then((w) => {
        intel = { why: w.suggestionWhy, km: w.formatKm };
        if (!destroyed) { shownKey = ''; renderSuggestions(); }
      }, () => { /* the cards stay without the why line */ });
    }
  }

  function onPin(lat: number, lng: number): void {
    ctx.pickOnMap(null);
    syncPick();
    if (bankOn) { addIdea({ name: pinnedPlaceName(), lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 }); return; }
    if (!date) return;
    const act = store.addActivity(destKey, date, { name: pinnedPlaceName(), lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 });
    if (!act) return;
    remember(date);
    announce(tr('editor.city.pinDropped'));
    requestAnimationFrame(() => {
      const row = byKey(list, act._key);
      const input = row?.querySelector<HTMLInputElement>('[data-role="name"]');
      row?.scrollIntoView?.({ block: 'nearest' });
      input?.focus();
      input?.select();
    });
  }

  function syncPick(): void {
    const on = ctx.isPicking();
    pickBtn.setAttribute('aria-pressed', String(on));
    pickBtn.classList.toggle('is-on', on);
    pickHint.hidden = !on;
    // Off screen means out of the accessibility tree too: a live region must not read a hint nobody sees.
    if (on) { pickHint.removeAttribute('aria-hidden'); pickHint.removeAttribute('inert'); }
    else { pickHint.setAttribute('aria-hidden', 'true'); pickHint.setAttribute('inert', ''); }
    if (on) {
      const coarse = isCoarsePointer();
      pickHintMsg.textContent = pickHintText(coarse);
      pickHintCancel.hidden = !coarse;
    }
  }
  pickBtn.addEventListener('click', () => {
    if (ctx.isPicking()) ctx.pickOnMap(null);
    else ctx.pickOnMap(onPin);
    syncPick();
  });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && ctx.isPicking()) { ctx.pickOnMap(null); syncPick(); }
  };
  document.addEventListener('keydown', onKey);
  document.addEventListener('te-pick-off', syncPick);

  // dates + details inputs
  const readDest = (): { city_name: string; country: string; start_date: string | null; end_date: string | null } => ({
    city_name: cleanText(cityInput.value).trim(),
    country: cleanText(countryInput.value).trim(),
    start_date: startInput.value || null,
    end_date: endInput.value || null,
  });
  const onDestInput = (): void => {
    const v = readDest();
    const errors = validateDestinationFields(v);
    fCity.setError(errors.city_name ?? null);
    fCountry.setError(errors.country ?? null);
    endInput.min = startInput.value;
    startInput.max = endInput.value;

    // B3: overlap validation against sibling destinations
    if (!errors.start_date && !errors.end_date && v.start_date && v.end_date) {
      const clash = findDestinationOverlap(v.start_date, v.end_date, store.trip.destinations.filter((d) => d._key !== destKey));
      if (clash) {
        const overlapMsg = tr('editor.city.overlaps', { city: clash.city_name });
        errors.start_date = overlapMsg;
        errors.end_date = overlapMsg;
      }
    }

    fStart.setError(errors.start_date ?? null);
    fEnd.setError(errors.end_date ?? null);
    // A problem with the dates is never left inside a closed panel.
    if (errors.start_date || errors.end_date || errors.city_name || errors.country) setDisclosure(cityToggle, cityDetails, true);
    if (!isValid(errors)) return;
    store.patchDestination(destKey, { city_name: v.city_name, country: v.country, start_date: v.start_date, end_date: v.end_date });
  };
  for (const input of [cityInput, countryInput, startInput, endInput]) input.addEventListener('input', onDestInput);
  for (const input of [cityInput, countryInput]) {
    input.addEventListener('blur', () => {
      if (dest && !input.value.trim()) { cityInput.value = dest.city_name; countryInput.value = dest.country; onDestInput(); }
    });
  }
  zoomInput.addEventListener('input', () => {
    zoomOut.value = zoomInput.value;
    store.patchDestination(destKey, { zoom_level: Number(zoomInput.value) });
  });
  colorGroup.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    const d = date ? dest?.days.find((x) => x.date === date) : undefined;
    if (d && input.checked) {
      store.patchDay(d._key, { color_hex: input.value });
      announce(tr('editor.city.colourSet', { color: DAY_COLORS.includes(input.value) ? dayColorName(DAY_COLORS.indexOf(input.value)) : input.value }));
    }
  });
  dayLabelInput.addEventListener('input', () => {
    const d = date ? dest?.days.find((x) => x.date === date) : undefined;
    if (d) store.patchDay(d._key, { label: cleanText(dayLabelInput.value).trim() || null });
  });

  chipsHost.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-date]');
    if (!btn?.dataset['date']) return;
    selectDate(btn.dataset['date'], e.isTrusted);
    // UX-03: a tap on a day with no places yet is the next step of planning: the focus goes to that day's place search,
    // inside the tap so a phone keeps its keyboard up (one tap less per day). A day with places is for looking, and a chip
    // pressed from the keyboard (Enter or Space: detail 0) keeps the focus on the tab, as the arrow keys do.
    if (e.detail > 0 && chipOf(date)?.activityCount === 0 && mode === null && !ctx.isPicking() && !addBox.input.disabled) {
      addBox.input.focus({ preventScroll: true });
    }
  });
  chipsHost.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const chips = curChips();
    const i = chips.findIndex((c) => c.date === date);
    if (i < 0) return;
    const to = e.key === 'ArrowRight' ? Math.min(chips.length - 1, i + 1) : Math.max(0, i - 1);
    e.preventDefault();
    selectDate(chips[to]!.date, e.isTrusted);
    requestAnimationFrame(() => byKey(chipsHost, chips[to]!.date)?.focus());
  });

  // V4-07: day hints and "Sort by proximity" (lazy: the chunk loads when the shown day has two places or more).
  let hints: DayHintsView | null = null;
  let hintsLoading = false;
  const readHints = () => {
    const d = shownDay();
    if (!d || !dest) return null;
    const hotel = dest.hotel ? toCoords(dest.hotel.lat, dest.hotel.lng) : undefined;
    return {
      dayKey: d._key,
      stops: d.activities.map((a) => { const c = toCoords(a.lat, a.lng); return { key: a._key, name: a.name, lat: c?.[0], lng: c?.[1], time: a.time }; }),
      hotel: hotel ? { lat: hotel[0], lng: hotel[1] } : null,
    };
  };
  function syncHints(): void {
    if (hints) { hints.update(); return; }
    if (hintsLoading || (shownDay()?.activities.length ?? 0) < 2) return;
    hintsLoading = true;
    void import('./dayHints').then((m) => {
      if (destroyed || hints) return;
      hints = m.mountDayHints({ store, el: dayOptions, summary: hintSum, read: readHints });
    }, () => { /* the chunk did not load: the day works as before, without hints */ }).finally(() => { hintsLoading = false; });
  }

  // The Reorder mode (WP-14): a lazy chunk, loaded when it is first turned on. `mode` is set while it is on.
  let mode: ReorderMode | null = null;
  let modeLoading = false;
  const shownDay = () => (date ? dest?.days.find((d) => d.date === date) : undefined);
  function syncReorderBtn(): void {
    if (!reorderBtn) return;
    reorderBtn.hidden = mode !== null || (shownDay()?.activities.length ?? 0) < 2;
    reorderBtn.setAttribute('aria-pressed', String(mode !== null));
  }
  reorderBtn?.addEventListener('click', () => {
    if (mode || modeLoading) return;
    modeLoading = true;
    void import('./reorderMode').then((m) => {
      if (destroyed || mode) return;
      mode = m.startReorderMode({
        list, panel: dayPanel,
        day: () => { const d = shownDay(); return d ? { id: d._key, keys: d.activities.map((a) => a._key) } : null; },
        nameOf: (key) => shownDay()?.activities.find((a) => a._key === key)?.name ?? '',
        move: (key, to) => { store.moveActivity(key, to); },
        onDone: () => { mode = null; syncReorderBtn(); reorderBtn.focus(); },
      });
      syncReorderBtn();
    }, () => announce(tr('editor.reorder.loadFailed'))).finally(() => { modeLoading = false; });
  });

  const stopSort = makeSortable(list, {
    handle: '[data-role="grip"]',
    enhance: reorderOn ? {
      say: (state, row, index, total) => {
        const name = (row.querySelector('[data-role="name"]') as HTMLInputElement | null)?.value ?? '';
        announce(tr(state === 'pick' ? 'editor.reorder.picked' : state === 'drop' ? 'editor.reorder.dropped' : 'editor.reorder.cancelled', { name, n: index + 1, total }));
      },
      drop: dropMove,
    } : undefined,
    dropTarget: '#day-chips [data-date]',
    onDropOn: (from, target) => {
      const toDate = target.dataset['date'];
      const day = date ? dest?.days.find((d) => d.date === date) : undefined;
      const act = day?.activities[from];
      if (!act || !toDate || toDate === date) return;
      if (store.moveActivityToDate(act._key, toDate)) announce(tr('editor.city.movedTo', { name: act.name, day: chipOf(toDate)?.label ?? tr('editor.city.anotherDay') }));
    },
    onMove: (from, to) => {
      const day = date ? dest?.days.find((d) => d.date === date) : undefined;
      const act = day?.activities[from];
      if (!act) return;
      store.moveActivity(act._key, to);
      announce(tr('editor.city.movedPosition', { name: act.name, n: to + 1, total: day!.activities.length }));
      requestAnimationFrame(() => byKey(list, act._key)?.querySelector<HTMLElement>('[data-role="grip"]')?.focus());
    },
  });

  // ---- hotel section ---------------------------------------------------------------------------
  let hotelKey: string | null | undefined;
  function renderHotel(): void {
    if (!dest) return;
    const hotel = dest.hotel ?? null;
    const key = hotel?._key ?? null;
    if (key === hotelKey && hotelHost.childElementCount > 0) {
      const input = hotelHost.querySelector<HTMLInputElement>('#hotel-name');
      if (input && hotel && document.activeElement !== input) input.value = hotel.name;
      return;
    }
    hotelKey = key;
    hotelHost.replaceChildren(h('h3', { class: 'te-h3', id: 'hotel-title', text: tr('editor.city.hotel') }));
    if (hotel) {
      const nameInput = withFieldAttrs(h('input', { type: 'text', id: 'hotel-name', maxLength: LIMITS.hotelName, value: hotel.name, attrs: { 'aria-label': tr('editor.city.hotelName') } }), 'title');
      nameInput.title = hotel.name;
      nameInput.addEventListener('change', () => {
        const v = cleanText(nameInput.value).trim();
        if (!v) { nameInput.value = hotel.name; return; }
        store.setHotel(destKey, { name: v, lat: toCoords(hotel.lat, hotel.lng)?.[0] ?? null, lng: toCoords(hotel.lat, hotel.lng)?.[1] ?? null });
      });
      const where = toCoords(hotel.lat, hotel.lng);
      append(hotelHost, [h('div', { class: 'hotel-info te-hotel-card' },
        h('div', { class: 'marker', text: 'H' }),
        nameInput,
        h('button', { type: 'button', class: 'btn btn-danger btn-small', id: 'hotel-remove', on: { click: () => { store.removeHotel(destKey); announce(tr('editor.city.hotelRemoved')); } } }, tr('editor.common.remove')),
      ), where ? null : h('p', { class: 'form-hint', text: tr('editor.city.hotelNoLocation') })]);
    } else {
      const box = createPlaceBox({
        label: tr('editor.city.hotelQuestion'), placeholder: tr('editor.city.hotelPlaceholder'), search: ctx.createSearch(), inputId: 'hotel-search',
        hint: tr('editor.city.hotelHint'),
        onPlace: (p) => { store.setHotel(destKey, { name: p.name, lat: p.lat, lng: p.lng }); announce(tr('editor.city.hotelSet', { name: p.name })); },
        onLink: (pt, url) => store.setHotel(destKey, { name: placeNameFromMapsUrl(url, tr('editor.city.hotel')), lat: pt.lat, lng: pt.lng }),
        onFreeText: (t) => store.setHotel(destKey, { name: cleanText(t).slice(0, LIMITS.hotelName), lat: null, lng: null }),
        freeTextLabel: (t) => tr('editor.city.hotelFreeText', { text: t }),
      });
      hotelHost.append(box.el);
    }
  }

  // On a phone the chips are one row that scrolls sideways: keep the chosen day in view (only this row moves).
  function centreActiveChip(): void {
    if (chipsHost.scrollWidth <= chipsHost.clientWidth) return;
    const on = date ? byKey(chipsHost, date) : null;
    if (!on) return;
    const box = chipsHost.getBoundingClientRect();
    const at = on.getBoundingClientRect();
    chipsHost.scrollLeft += at.left - box.left - (box.width - at.width) / 2;
  }

  // The bank's own panel is a lazy chunk (views/placeBank.ts), loaded the first time it is shown.
  let bankLoading = false;
  function renderBank(dayCount: number): void {
    if (!bankToggle || !bankSlot) return;
    const n = store.ideasFor(destKey).length;
    bankToggle.textContent = tr('editor.bank.toggle', { n });
    bankToggle.setAttribute('aria-pressed', String(bankOn));
    bankToggle.classList.toggle('is-on', bankOn);
    // The bank works without days too (a city with no dates yet): the panel and the add box stay.
    bankToggle.hidden = false;
    if (bankOn) {
      dayPanel.hidden = false;
      for (const part of [dayHead, emptyDay, list, timeSwitch]) part.hidden = true;
      setDisclosure(dayOptionsToggle, dayOptions, false);
      dayPanel.setAttribute('aria-labelledby', 'place-bank-toggle');
    } else {
      dayHead.hidden = false;
      dayPanel.setAttribute('aria-labelledby', 'day-title');
      dayPanel.hidden = dayCount === 0;
    }
    bankSlot.hidden = !bankOn;
    if (bank) { bank.update(); return; }
    if (!bankOn || bankLoading) return;
    bankLoading = true;
    void import('./placeBank').then((m) => {
      if (destroyed || bank) return;
      bank = m.mountPlaceBank({
        store,
        destKey: () => destKey,
        days: curChips,
        centre: () => { const c = dest ? toCoords(dest.lat, dest.lng) : undefined; return c ? { lat: c[0], lng: c[1] } : null; },
        afterLast: () => addBox.focus(),
        readOnly: () => ctx.access.readOnly,
      });
      bankSlot.replaceChildren(bank.el);
    }, () => announce(tr('editor.bank.loadFailed'))).finally(() => { bankLoading = false; });
  }

  // ---- render ---------------------------------------------------------------------------------------
  function render(): void {
    dest = store.dest(destKey);
    if (!dest) { ctx.go({ step: 'route' }); return; }
    const d = dest;

    title.textContent = d.city_name;
    detailsSum.textContent = cityDetailsSummary(d.start_date, d.end_date);
    subtitle.textContent = displayWrittenCountry(d.country);
    const active = document.activeElement;
    if (active !== cityInput) cityInput.value = d.city_name;
    if (active !== countryInput) countryInput.value = d.country;
    if (active !== startInput) startInput.value = d.start_date ?? '';
    if (active !== endInput) endInput.value = d.end_date ?? '';
    endInput.min = startInput.value;
    startInput.max = endInput.value;
    zoomInput.value = String(d.zoom_level ?? 12);
    zoomOut.value = zoomInput.value;

    const chips = dayChips(d);
    if (date && !chips.some((c) => c.date === date)) date = chips.find((c) => c.activityCount > 0)?.date ?? chips[0]?.date ?? null;
    if (!date && chips.length > 0) date = chips[0]!.date;
    const hasChips = chips.length > 0;
    chipsHost.hidden = !hasChips;
    noDates.hidden = hasChips;
    dayPanel.hidden = !hasChips;

    reconcile(chipsHost, chips, (c) => c.date, (c) => h('button', { type: 'button', class: 'day-btn te-day', attrs: { role: 'tab', 'data-date': c.date } }));
    chips.forEach((c) => {
      const btn = byKey(chipsHost, c.date);
      if (!btn) return;
      // With the bank shown no day is the selected one; the chosen day keeps the tab stop, so the arrows still reach the days.
      const on = !bankOn && c.date === date;
      // The chip is redrawn from everything it shows; the same signature means the DOM already says it (a delete changes the
      // count on one chip, not on all of them).
      const sig = JSON.stringify([c.label, c.color, c.activityCount, c.outOfRange, c.number, on, document.documentElement.lang]);
      if (chipSigs.get(btn) === sig) return;
      chipSigs.set(btn, sig);
      btn.replaceChildren();
      append(btn, [
        h('span', { class: 'te-day-dot', attrs: { 'aria-hidden': 'true' } }),
        h('span', { class: 'te-day-text', text: c.label }),
        c.activityCount > 0 ? h('span', { class: 'te-day-count', text: String(c.activityCount), attrs: { 'aria-label': plural('editor.count.places', c.activityCount) } }) : null,
      ]);
      (btn.querySelector('.te-day-dot') as HTMLElement).style.setProperty('background', c.color);
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = c.date === date ? 0 : -1;
      btn.title = c.outOfRange ? tr('editor.city.chipOutside', { label: c.label }) : c.label;
    });
    centreActiveChip();

    const chip = chips.find((c) => c.date === date);
    dayTitle.textContent = chip ? dayHeading(chip) : '';
    const day = date ? d.days.find((x) => x.date === date) : undefined;
    const acts = day?.activities ?? [];
    emptyDay.hidden = acts.length > 0;
    timeSwitch.hidden = acts.length === 0;
    list.hidden = acts.length === 0;
    syncReorderBtn();
    syncHints();
    dayOptionsToggle.hidden = !day;
    if (!day) setDisclosure(dayOptionsToggle, dayOptions, false);
    if (day && document.activeElement !== dayLabelInput) dayLabelInput.value = day.label ?? '';
    for (const r of colorRadios) r.checked = !!chip && r.value.toLowerCase() === chip.color.toLowerCase();

    const labels = markerLabels(acts);
    const moveTargets = chips.filter((c) => c.date && c.date !== date).map((c) => ({ date: c.date, label: tr('editor.city.moveTarget', { label: c.label, n: c.number }) }));
    list.classList.toggle('is-long', acts.length >= LONG_DAY);
    const rows = reconcile(list, acts, (a) => a._key, (a) => buildActivityRow(ctx, a._key), undefined, true, disposeActivityRow);
    const color = chip?.color ?? dayColor(0);
    acts.forEach((a, i) => updateActivityRow(rows.get(a._key)!, { act: a, index: i, count: acts.length, label: labels[i]!, color, moveTargets }));

    if (bankFlag) renderBank(chips.length);
    const label = bankOn ? tr('editor.bank.addLabel') : chip ? tr('editor.city.addToDay', { label: chip.label }) : tr('editor.city.addPlace');
    addBox.el.querySelector('label')!.textContent = label;
    syncPick();
    renderHotel();
    renderSuggestions();
  }

  render();
  void loadSuggestions();
  if (addDefaultOn && addedSlot && addTools) {
    void import('../addPlace').then((m) => {
      if (destroyed) return;
      addUi = m.mountAddPlace({
        store, search: actSearch, rowSlot: addedSlot, tools: addTools,
        chips: curChips,
        showDate: (d) => { remember(d); if (d !== date) selectDate(d); },
        add: (place, how) => addPlace(place, how),
        focusName: (key) => {
          const input = byKey(list, key)?.querySelector<HTMLInputElement>('[data-role="name"]');
          input?.focus();
          input?.select();
        },
      });
    }).catch(() => { /* the chunk did not load: the add box works as before, without the extras */ });
    // A remembered day is not in the address yet: say it, once the view is mounted, so the map shows the same day.
    if (recalled && recalled === date) requestAnimationFrame(() => { if (!destroyed && date === recalled) ctx.go({ step: 'city', destKey, date }); });
  }

  // A place's name feeds the suggestions (a planned place is never offered): re-pick once typing pauses.
  let suggestTimer: ReturnType<typeof setTimeout> | undefined;

  return {
    el,
    update(event) {
      if (event.kind === 'trip') return;
      if (addDefaultOn) {
        addUi?.onStoreEvent(event);
        // Editing a place makes its day the one last edited.
        if (event.kind === 'field' && event.key !== undefined) {
          const at = store.locate(event.key);
          if (at?.act && at.day && at.dest._key === destKey) remember(at.day.date);
        }
      }
      if (event.kind === 'field' && event.key !== undefined) {
        // One place was edited: its own row repaints itself (store.rowSignal); the day has nothing else to redo.
        if (event.fields?.includes('time')) hints?.update();
        if (event.fields?.includes('name')) {
          clearTimeout(suggestTimer);
          suggestTimer = setTimeout(renderSuggestions, 400);
        }
        return;
      }
      render();
      mode?.sync(event);
    },
    setDate(next) {
      if (next === date) return;
      date = next;
      render();
      mode?.sync({ kind: 'structure' });
    },
    ...(canvas ? { canvas } : {}),
    destroy() {
      destroyed = true;
      if (stopResults) { stopResults(); ctx.showResults?.(null); }
      addUi?.destroy();
      mode?.stop();
      hints?.destroy();
      bank?.destroy();
      clearTimeout(suggestTimer);
      for (const row of Array.from(list.children)) disposeActivityRow(row as HTMLElement);
      stopSort();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('te-pick-off', syncPick);
      ctx.pickOnMap(null);
    },
  };
}
