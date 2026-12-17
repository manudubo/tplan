/**
 * The parts of a demo city page that need the itinerary but not Leaflet: the day buttons, the activity list
 * ("legend") and the hotel card, plus the day filter over them.
 *
 * They used to be built inside the lazy map chunk, so the list of activities (most of the page) appeared only after
 * Leaflet had downloaded and pushed the footer around (CLS 0.3). main.ts now draws them as soon as it runs; the map
 * chunk later adds the markers and subscribes to the day filter through `onDayChange`.
 */
import type { Activity, CityData, Day, Hotel } from '@/types';
import { demoCity, demoText, placeKey } from './demoCity';
import { getMapsUrl } from '@/data/maps';
import { t } from '@/i18n';
import { demoDayLabel } from './demoLabels';
import { setStyle, setText } from './dom';
import { paintMarker } from './markerColors';
import { announceToScreenReader, createDirectionsUrl } from './utils';
import { selectDayAndFocusActivity } from './activityFocus';
import { dayTabTransition, prefersReducedMotion } from './motion';
import './itineraryStyles';

const PIN_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>';
const ARROW_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M3 11l19-9-9 19-2-8-8-2z"/></svg>';

export interface CityShell {
  readonly city: string;
  readonly data: CityData;
  readonly daySelector: HTMLElement | null;
  /** The day the filter shows, or null for all of them. */
  activeDay(): string | null;
  /** Called after the buttons and the list already show the new state (null = all days). */
  onDayChange(listener: (dayKey: string | null) => void): void;
}

export function moveHotelInfo(): void {
  const legend = document.querySelector('.legend');
  const hotelInfo = document.getElementById('hotel-info');
  if (legend && hotelInfo) legend.insertBefore(hotelInfo, legend.firstChild);
}

/** Markers on the map for a day: the activities that have coordinates (map.ts adds exactly those). */
function locatedCount(day: Day): number {
  return day.activities.filter((a) => a.coords).length;
}

// ---------------------------------------------------------------------------
// Day buttons
// ---------------------------------------------------------------------------

/** One button per day. The HTML already carries them (no layout shift); the missing ones are created, the rest relabelled. */
function renderDayButtons(daySelector: HTMLElement, data: CityData): void {
  daySelector.setAttribute('role', 'tablist');
  daySelector.setAttribute('aria-label', t('city.filterDay'));

  const existing = new Map<string, HTMLButtonElement>();
  daySelector.querySelectorAll<HTMLButtonElement>('.day-btn').forEach((b) => {
    if (b.dataset['day']) existing.set(b.dataset['day'], b);
  });

  Object.entries(data.days).forEach(([dateKey, day]) => {
    let btn = existing.get(dateKey);
    if (!btn) {
      btn = document.createElement('button');
      btn.dataset['day'] = dateKey;
      btn.setAttribute('aria-selected', 'false');
      daySelector.appendChild(btn);
    }
    const label = demoDayLabel(dateKey, day.label);
    btn.className = 'day-btn' + (day.hasOptions ? ' has-options' : '') + (btn.classList.contains('active') ? ' active' : '');
    btn.textContent = label;
    // Keep the markup's own i18n variable in step, so a later applyI18n pass cannot put the English label back.
    if (btn.hasAttribute('data-i18n-vars')) btn.setAttribute('data-i18n-vars', JSON.stringify({ label }));
    btn.setAttribute('role', 'tab');
    if (day.hasOptions) btn.title = t('demo.altOptions');
  });
}

// ---------------------------------------------------------------------------
// Legend (activity list)
// ---------------------------------------------------------------------------

function actionLink(href: string, kind: 'map' | 'directions', name: string): HTMLAnchorElement {
  const link = document.createElement('a');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener';
  link.className = kind === 'map' ? 'legend-action-btn' : 'legend-action-btn directions';
  link.title = kind === 'map' ? t('demo.viewOnGoogleMaps') : t('demo.directions');
  // The accessible name starts with the visible word (WCAG 2.5.3) and says which place it is for.
  link.setAttribute('aria-label', t(kind === 'map' ? 'map.action.mapFor' : 'map.action.directionsFor', { name }));
  link.innerHTML = kind === 'map' ? PIN_ICON : ARROW_ICON;
  const label = document.createElement('span');
  label.className = 'legend-action-label';
  label.textContent = t(kind === 'map' ? 'map.action.map' : 'map.action.directions');
  link.appendChild(label);
  return link;
}

function createActions(name: string, mapsUrl: string, coords: [number, number]): HTMLElement {
  const actions = document.createElement('div');
  actions.className = 'legend-actions';
  actions.appendChild(actionLink(mapsUrl, 'map', name));
  actions.appendChild(actionLink(createDirectionsUrl(coords), 'directions', name));
  return actions;
}

/**
 * The leading time column. A day where at least one stop has a time keeps the column for all of its stops (an empty,
 * hidden cell for the others) so the markers stay in one line; a day without any time has no column.
 */
function appendTimeColumn(item: HTMLElement, activity: Activity, day: Day): void {
  if (!activity.time && !day.activities.some((a) => a.time)) return;
  item.classList.add('has-times');
  const cell = document.createElement(activity.time ? 'time' : 'span');
  cell.className = 'legend-time' + (activity.time ? '' : ' legend-time--none');
  if (activity.time) {
    (cell as HTMLTimeElement).dateTime = activity.time;
    setText(cell, activity.time);
  } else {
    cell.setAttribute('aria-hidden', 'true');
  }
  item.appendChild(cell);
}

/** Where the buttons would be: a stop without a pin says so in words, never only by the missing buttons. */
function noLocationNote(activity: Activity): HTMLElement {
  const note = document.createElement('span');
  note.className = 'legend-nolocation';
  note.textContent = t(activity.coords ? 'map.areaOnly' : 'map.noLocation');
  return note;
}

function createLegendItem(activity: Activity, idx: number, day: Day): HTMLElement {
  const isOptional = !!activity.optional;
  const markerLabel = isOptional ? activity.optional! : idx + 1;
  const markerColor = isOptional ? '#af52de' : day.color;
  const mapsUrl = getMapsUrl(placeKey(activity));
  const item = document.createElement('li');
  item.className = 'legend-item' + (isOptional ? ' is-optional' : '');
  if (isOptional) item.dataset['optionalLabel'] = t('common.optional');
  item.dataset['activityIndex'] = String(idx);
  appendTimeColumn(item, activity, day);
  const noteText = activity.notes ? (activity.notes.length > 50 ? activity.notes.substring(0, 50) + '...' : activity.notes) : '';

  const markerDiv = document.createElement('div');
  markerDiv.className = 'legend-marker';
  paintMarker(markerDiv, String(markerColor));
  setText(markerDiv, String(markerLabel));
  item.appendChild(markerDiv);

  const contentDiv = document.createElement('div');
  contentDiv.className = 'legend-content';
  const nameEl = document.createElement('strong');
  setText(nameEl, activity.name);
  contentDiv.appendChild(nameEl);
  if (noteText) {
    const noteEl = document.createElement('small');
    setText(noteEl, noteText);
    contentDiv.appendChild(noteEl);
  }
  item.appendChild(contentDiv);

  if (!activity.isGeneric && mapsUrl && activity.coords) {
    item.appendChild(createActions(activity.name, mapsUrl, activity.coords));
  } else {
    item.appendChild(noLocationNote(activity));
  }
  return item;
}

function updateHotelInfo(hotel: Hotel | undefined): void {
  const hotelInfo = document.getElementById('hotel-info');
  if (!hotelInfo || !hotel) return;
  const mapsUrl = getMapsUrl(hotel.name);

  hotelInfo.innerHTML = '';
  const markerDiv = document.createElement('div');
  markerDiv.className = 'marker';
  markerDiv.textContent = 'H';
  hotelInfo.appendChild(markerDiv);

  const nameSpan = document.createElement('span');
  setText(nameSpan, hotel.name);
  hotelInfo.appendChild(nameSpan);

  if (mapsUrl && hotel.coords) hotelInfo.appendChild(createActions(hotel.name, mapsUrl, hotel.coords));
}

function generateLegendByDay(legendGrid: HTMLElement, data: CityData): void {
  legendGrid.innerHTML = '';
  legendGrid.setAttribute('role', 'region');
  legendGrid.setAttribute('aria-label', t('demo.legendList'));

  const frag = document.createDocumentFragment();
  Object.entries(data.days).forEach(([dateKey, day]) => {
    const dayGroup = document.createElement('div');
    dayGroup.className = 'day-group' + (day.hasOptions ? ' has-options' : '');
    dayGroup.dataset['day'] = dateKey;
    dayGroup.id = `day-${dateKey}`;
    const header = document.createElement('div');
    header.className = 'day-group-header';
    const colorDot = document.createElement('div');
    colorDot.className = 'day-group-color';
    setStyle(colorDot, 'background', day.color);
    header.appendChild(colorDot);
    const labelSpan = document.createElement('span');
    labelSpan.className = 'day-group-label';
    setText(labelSpan, demoDayLabel(dateKey, day.label));
    header.appendChild(labelSpan);
    if (day.hasOptions) {
      const badge = document.createElement('span');
      badge.className = 'day-group-badge';
      badge.textContent = t('demo.options');
      header.appendChild(badge);
    }
    dayGroup.appendChild(header);
    const activitiesList = document.createElement('ul');
    activitiesList.className = 'day-activities';
    activitiesList.setAttribute('role', 'list');
    day.activities.forEach((activity, idx) => activitiesList.appendChild(createLegendItem(activity, idx, day)));
    dayGroup.appendChild(activitiesList);
    frag.appendChild(dayGroup);
  });
  legendGrid.appendChild(frag);
  updateHotelInfo(data.hotel);
}

// ---------------------------------------------------------------------------
// Day filter (buttons + list; the map subscribes for the markers)
// ---------------------------------------------------------------------------

const shells = new WeakMap<HTMLElement, CityShell>();

function createShell(city: string, data: CityData, daySelector: HTMLElement | null): CityShell {
  let active: string | null = null;
  const listeners: Array<(dayKey: string | null) => void> = [];

  /** `animate`: a tap or key press of the person (motion v2 may slide the list in); a scripted click changes it at once. */
  const setActive = (dayKey: string | null, animate = false): void => {
    const was = active;
    active = dayKey;
    document.querySelectorAll<HTMLElement>('.day-btn').forEach((b) => {
      const on = dayKey !== null && b.dataset['day'] === dayKey;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const activeBtn = daySelector?.querySelector<HTMLElement>('.day-btn.active');
    if (daySelector && activeBtn && typeof daySelector.scrollTo === 'function') {
      // Centre the chosen day in the sideways bar without moving the page.
      daySelector.scrollTo({ left: activeBtn.offsetLeft - (daySelector.clientWidth - activeBtn.offsetWidth) / 2, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }
    const showDays = (): void => document.querySelectorAll<HTMLElement>('.day-group').forEach((g) => {
      g.style.display = dayKey === null || g.dataset['day'] === dayKey ? 'block' : 'none';
    });
    dayTabTransition(animate, showDays, Object.keys(data.days), was, dayKey);
    if (dayKey === null) {
      announceToScreenReader(t('demo.showingAll'));
    } else {
      const day = data.days[dayKey];
      if (day) announceToScreenReader(t('demo.showingDay', { day: demoDayLabel(dayKey, day.label), n: locatedCount(day) }));
    }
    listeners.forEach((fn) => fn(dayKey));
  };

  daySelector?.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('.day-btn');
    const selected = target?.dataset['day'];
    if (!target || !selected || !daySelector.contains(target)) return;
    setActive(active === selected ? null : selected, e.isTrusted);
  });

  return {
    city,
    data,
    daySelector,
    activeDay: () => active,
    onDayChange: (fn) => {
      listeners.push(fn);
    },
  };
}

/**
 * Draw the day buttons, the activity list and the hotel card for `city` and start the day filter. Safe to call
 * more than once for the same page: the second call returns the shell the first one made.
 */
export function renderCityShell(city: string): CityShell | null {
  // The names and notes in the app's language (P-01); each activity keeps its stable key for maps and deep links.
  const data = demoCity(city);
  if (!data) return null;
  const legendGrid = document.getElementById('legend-grid');
  const daySelector = document.getElementById('day-selector');

  const key = legendGrid ?? daySelector;
  const known = key ? shells.get(key) : undefined;
  if (known && known.city === city) return known;

  if (daySelector) renderDayButtons(daySelector, data);
  if (legendGrid) generateLegendByDay(legendGrid, data);
  moveHotelInfo();
  legendGrid?.setAttribute('data-ready', '');

  const shell = createShell(city, data, daySelector);
  if (key) shells.set(key, shell);
  return shell;
}

/**
 * Deep link (?day=...&activity=...[&activityId=...]) without the map: select the day and highlight the row in the
 * list. This is what keeps a search result useful while the Leaflet chunk is slow or has failed (the retry panel is
 * then the only thing missing); the map code later opens the marker for the same activity. The URL is left alone.
 */
export function applyCityDeepLink(shell: CityShell, search: string = window.location.search): boolean {
  const params = new URLSearchParams(search);
  const day = params.get('day');
  const activity = params.get('activity');
  if (!day || !activity) return false;
  // The link carries the place's stable key (any language); the list shows the name in the page's language (P-01).
  return selectDayAndFocusActivity(day, demoText(activity), shell.daySelector, null, shell.data, {}, { activityId: params.get('activityId') }) !== null;
}
