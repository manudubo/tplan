import '@/modules/formNormalizationInit';
/**
 * Trip page (trip.html): a saved trip, shown the way the demo is.
 *
 * Two views over the same loaded trip, switched without a reload:
 *  - overview (no `destIndex`): trip header with dates/countdown/stats, a map with every city
 *    numbered in visiting order and joined by a dashed line, and one card per city;
 *  - city (`destIndex=n`): that city's day filter, map, activities by day and hotel.
 *
 * URL format: trip.html?tripId=<id>[&destIndex=<n>]   (owner)
 *             trip.html?slug=<public slug>[&destIndex=<n>]   (shared, no sign-in)
 *
 * The pure logic (summary, stops, URLs, error wording) lives in modules/tripView.ts; the data is
 * adapted from the API by modules/tripAdapter.ts; maps come from modules/baseMap.ts (OSM tiles,
 * attribution), modules/overviewMap.ts and modules/declutter.ts, like the demo pages.
 */

import '@/i18n/areas/trip';
import '@/i18n/areas/trips';
import '@/i18n/areas/mapText';
import { initI18n, plural, t } from '@/i18n';
import '@/styles/core.css';
import '@/styles/landing.css';
import '@/styles/auth-ui.css';
import '@/styles/print.css';
import '@/styles/print-doc.css';
import '@/styles/trip-view.css';
import '@/styles/trip-city.css';
import { loadWidgetStyles } from '@/modules/itineraryStyles';
import '@/styles/trip-save.css';
import '@/styles/today-now.css';
import '@/components/Navbar';
import '@/components/SearchBar';

// Leaflet and the map modules are fetched only when a map is about to show (see loadMapKit): the trip's text,
// cards and activity list do not wait for ~60 KB of map code.
import type * as L from 'leaflet';
import { initTheme } from '@/modules/theme';
import { mountCommandPalette, setTripPaletteContext } from '@/modules/commandPalette/launcher';
import { dayTabTransition, runViewTransition } from '@/modules/motion';
import { initOfflineBanner } from '@/modules/offlineBanner';
import { registerView, clearView, isEntryStartDeferred, type AppView } from '@/modules/appViews';
import { isInDocHandoffEnabled } from '@/modules/handoffFlag';
import { copyLink, copyText } from '@/modules/share';
import type { OverviewMap, OverviewStop } from '@/modules/overviewMap';
import type { DeclutteredMarker } from '@/modules/declutter';
import { initCountdown } from '@/modules/countdown';
import { login, getAuthStatus } from '@/auth/keycloak';
import { registrationEnabled, wireSignUpButton, takeSignUpOutcome } from '@/auth/registration';
import {
  watchAuth,
  showAuthPending,
  hideAuthPending,
  showAuthUnavailableState,
  clearAuthUnavailableState,
  showAuthNotice,
  showSignUpNotice,
  hideSessionEndedNotice,
} from '@/auth/authStatusUI';
import { getTrip, getPublicTrip, getPublicCoverBlob } from '@/api/client';
import { coverSourceOf, coverPhotoUrl, coverBandKey, coverEditHref, publicCoverDeps, type CoverSource } from '@/modules/tripCover';
import { themeFromCover } from '@/modules/coverThemeFlag';
import { focusFailure, renderFailure, type Failure } from '@/modules/failure';
import { getUserInfo } from '@/auth/keycloak';
import { tripCache, offlineBannerText, isNetworkFailure, type TripRecord } from '@/modules/tripCache';
import { apiDestinationToCityData, safeHttpUrl, toCoords } from '@/modules/tripAdapter';
import { sortDestinationsChronologically } from '@/modules/destinationOrder';
import {
  buildTripStops,
  describeCounts,
  describeTripError,
  destinationCoords,
  FOCUS_PARAMS,
  parseTripLocation,
  resolveDestIndex,
  summarizeTrip,
  tripDateSpan,
  tripHref,
  type TripProblem,
  type TripRef,
  type TripStop,
} from '@/modules/tripView';
import { selectDayAndFocusActivity, type FocusResult } from '@/modules/activityFocus';
import { findDestinationOfActivity, isEmptyRequest, type FocusRequest } from '@/modules/focusTarget';
import { renderTodayCard, findActiveStop, todayCardState } from '@/modules/todayCard';
import { renderTodayNow } from '@/modules/todayNowCard';
import { findTodayDay } from '@/modules/todayNow';
import { isTodayEnabled } from '@/modules/todayFlag';
import { isOfflineTripEnabled } from '@/modules/offlineTripFlag';
import { isChangeQueueEnabled } from '@/modules/changeQueueFlag';
import { isTripDocsEnabled } from '@/modules/tripDocsFlag';
import type { DocsHandle } from '@/modules/tripDocs/mount';
import type { TodayExtras } from '@/modules/todayExtras';
import type { TripMoreSources } from '@/modules/tripMore';
import { syncAdoptInvite } from '@/modules/tripAdopt';
import { captureInstallPrompt } from '@/modules/offlineTrip/installCapture';
import type { OfflinePlace } from '@/modules/offlineTrip/mapNote';
import { resolveActivityMapsUrl } from '@/modules/activityLinks';
import { toIsoDate } from '@/modules/dates';
import { createDirectionsUrl, announceToScreenReader, escapeHtml } from '@/modules/utils';
import { googleMapsPlaceUrl } from '@/modules/mapsLink';
import { tripCountryLabels } from '@/modules/countries';
import { transitLegViews } from '@/modules/transits';
import { renderTransitList } from '@/modules/transitView';
import type { ApiDestination, ApiHotel, ApiTrip, CityData, Activity, Day, Hotel } from '@/types';
import DOMPurify from 'dompurify';
import { accessOf } from '@/modules/collaboration';
import { isCollabVisibleEnabled } from '@/modules/collabVisibleFlag';
import { observeOverviewMap } from '@/modules/overviewLazy';
import { setText, setStyle } from '@/modules/dom';
import { paintMarker } from '@/modules/markerColors';
import { installGlobalErrorHandler } from '@/modules/toast';
import { foldAll } from '@/modules/widgetFold';
import { mountPrintDoc, type PrintDocHandle } from '@/modules/printDoc';

/** After this long without an answer the page says so and offers "Try again" (the request keeps going). */
export const SLOW_LOAD_MS = 3000;

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

/** "Save for the trip", the saved copy, the install offer and the offline map state (WP-10); off: the page as it was. */
const offlineTripOn = isOfflineTripEnabled();
/** The change queue and the quick actions of the Today card (WP-11); off: the page as it was. */
const changeQueueOn = isChangeQueueEnabled();
/** Documents kept only on this phone (WP-19): the Documents section and the Today entry; off: the page as it was. */
const tripDocsOn = isTripDocsEnabled();

// ---------------------------------------------------------------------------
// Lazy map code (Leaflet, base map, marker declutter) and below-the-fold widgets
// ---------------------------------------------------------------------------

interface MapKit {
  L: typeof L;
  baseMap: typeof import('@/modules/baseMap');
  declutter: typeof import('@/modules/declutter');
  dayFocus: typeof import('@/modules/dayFocus');
  markerScale: typeof import('@/modules/markerScale');
}

let mapKitPromise: Promise<MapKit> | null = null;
/** Loaded once; a failed load (offline, stale chunk) is forgotten so the next attempt tries again. */
function loadMapKit(): Promise<MapKit> {
  if (!mapKitPromise) {
    mapKitPromise = Promise.all([
      import('leaflet'),
      import('leaflet/dist/leaflet.css'),
      import('@/modules/baseMap'),
      import('@/modules/declutter'),
      import('@/modules/dayFocus'),
      import('@/modules/markerScale'),
    ]).then(([leaflet, , baseMap, declutter, dayFocus, markerScale]) => ({ L: leaflet, baseMap, declutter, dayFocus, markerScale }));
    mapKitPromise.catch(() => { mapKitPromise = null; });
  }
  return mapKitPromise;
}
/** The kit once loaded, for code that runs later (theme switch, teardown); null before the first map. */
let mapKit: MapKit | null = null;

/** Runs `job` on the next idle moment (a short timer where requestIdleCallback is missing, e.g. Safari). */
function whenIdle(job: () => void, timeout = 2000): void {
  const ric = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric.call(window, job, { timeout });
  else setTimeout(job, 200);
}

/** Bumped on every teardown: a map or widget that finishes loading after its view was left is discarded. */
let viewSeq = 0;
/** How long a map that is not on screen waits before loading anyway, on an idle moment. */
const MAP_IDLE_DELAY_MS = 1500;

/**
 * Builds a map when its slot is about to scroll into view or, failing that, once the browser is idle
 * (whichever comes first). The returned `start()` loads it now, so a tap on the day filter or the hotel
 * button does not wait. `eager` skips the wait (a search deep link needs the map and its markers at once).
 */
function whenMapWanted(slot: HTMLElement, build: (kit: MapKit) => void, eager: boolean): () => Promise<void> {
  const seq = viewSeq;
  let started: Promise<void> | null = null;
  const start = (): Promise<void> => {
    started ??= loadMapKit()
      .then((kit) => {
        mapKit = kit;
        if (seq === viewSeq) build(kit);
      })
      .catch(() => {
        started = null; // the slot stays a placeholder; a later tap tries again
      });
    return started;
  };
  if (eager) void start();
  else {
    observeOverviewMap(slot, () => { void start(); }, '300px');
    setTimeout(() => { if (seq === viewSeq) whenIdle(() => { void start(); }, 4000); }, MAP_IDLE_DELAY_MS);
  }
  return start;
}

/**
 * Mounts a below-the-fold widget (weather, news) on an idle moment, so its code is a separate chunk that
 * does not compete with the trip itself. Returns the stop function right away; stopping before the widget
 * has loaded cancels it.
 */
function mountWidget(load: () => Promise<() => void>): () => void {
  let stop: (() => void) | null = null;
  let cancelled = false;
  whenIdle(() => {
    if (cancelled) return;
    void load()
      .then((dispose) => { if (cancelled) dispose(); else stop = dispose; })
      .catch(() => { /* optional widget: the section stays hidden */ });
  });
  return () => {
    cancelled = true;
    stop?.();
  };
}

// ---------------------------------------------------------------------------
// Popups and legend items (exported for tests)
// ---------------------------------------------------------------------------

const PIN_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>';
const ARROW_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M3 11l19-9-9 19-2-8-8-2z"/></svg>';

// Moved to modules/activityLinks.ts (shared with the Today card); kept exported from here for its callers.
export { resolveActivityMapsUrl };

function popupLinks(mapsUrl: string, coords: [number, number]): string {
  return `<div class="popup-links">
      <a href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener" class="popup-link">${PIN_ICON}<span>${escapeHtml(t('tripPage.viewOnMaps'))}</span></a>
      <a href="${escapeHtml(createDirectionsUrl(coords))}" target="_blank" rel="noopener" class="popup-link directions">${ARROW_ICON}<span>${escapeHtml(t('tripPage.directions'))}</span></a>
    </div>`;
}

export function buildPopup(activity: Activity, day: Day, mapsUrl: string | null): string {
  const badge = activity.optional ? `<span class="optional-badge">${escapeHtml(t('tripPage.option', { option: activity.optional }))}</span>` : '';
  const time = activity.time ? ` · <time class="popup-time">${escapeHtml(activity.time)}</time>` : '';
  let html = `<div class="day-label">${escapeHtml(day.label)}${time}${badge}</div><h4>${escapeHtml(activity.name)}</h4>`;
  if (activity.notes) html += `<p>${escapeHtml(activity.notes)}</p>`;
  if (!activity.isGeneric && mapsUrl && activity.coords) html += popupLinks(mapsUrl, activity.coords);
  return DOMPurify.sanitize(html);
}

export function buildHotelPopup(hotel: Hotel, mapsUrl: string | null): string {
  let html = `<h4>${escapeHtml(hotel.name)}</h4><p>${escapeHtml(t('tripPage.accommodation'))}</p>`;
  if (mapsUrl && hotel.coords) html += popupLinks(mapsUrl, hotel.coords);
  return DOMPurify.sanitize(html);
}

function actionLink(href: string, className: string, title: string, icon: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  a.className = className;
  a.title = title;
  a.setAttribute('aria-label', title);
  a.innerHTML = icon.replace('width="14" height="14"', '');
  return a;
}

function buildActions(mapsUrl: string, coords: [number, number], subject: string): HTMLElement {
  const actions = document.createElement('div');
  actions.className = 'legend-actions';
  actions.appendChild(actionLink(mapsUrl, 'legend-action-btn', t('tripPage.viewSubject', { subject }), PIN_ICON));
  actions.appendChild(
    actionLink(createDirectionsUrl(coords), 'legend-action-btn directions', t('tripPage.directionsTo', { subject }), ARROW_ICON),
  );
  return actions;
}

export function buildLegendItem(activity: Activity, idx: number, day: Day, city?: string): HTMLElement {
  const isOptional = !!activity.optional;
  const markerLabel = isOptional ? activity.optional! : idx + 1;
  const markerColor = isOptional ? '#af52de' : day.color;
  const mapsUrl = resolveActivityMapsUrl(activity, city);
  const item = document.createElement('li');
  item.className = 'legend-item' + (isOptional ? ' is-optional' : '');
  if (isOptional) item.dataset['optionalLabel'] = t('common.optional');
  // Lets a search deep link find the row to highlight (see selectDayAndFocusActivity in map.ts).
  item.dataset['activityIndex'] = String(idx);
  if (activity.id) item.dataset['activityId'] = activity.id;
  const noteText = activity.notes
    ? activity.notes.length > 50
      ? activity.notes.substring(0, 50) + '...'
      : activity.notes
    : '';
  // The time is the leading column of the row (the same cell the demo's rows use): a day where any stop has a time keeps
  // the column for all of its stops so the markers stay in a line.
  if (activity.time || day.activities.some((a) => a.time)) {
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
  const markerDiv = document.createElement('div');
  markerDiv.className = 'legend-marker';
  paintMarker(markerDiv, String(markerColor));
  setText(markerDiv, String(markerLabel));
  item.appendChild(markerDiv);

  const contentDiv = document.createElement('div');
  contentDiv.className = 'legend-content';
  const nameEl = document.createElement('strong');
  nameEl.appendChild(document.createTextNode(activity.name));
  contentDiv.appendChild(nameEl);
  if (noteText) {
    const noteEl = document.createElement('small');
    setText(noteEl, noteText);
    contentDiv.appendChild(noteEl);
  }
  // WP-16: who added the place, as words, on a trip somebody else works on (the server sends it only then).
  if (activity.addedBy && isCollabVisibleEnabled()) {
    const by = document.createElement('small');
    by.className = 'legend-added-by';
    setText(by, activity.addedBy.you ? t('tripPage.addedByYou') : t('tripPage.addedBy', { name: activity.addedBy.name }));
    contentDiv.appendChild(by);
  }
  item.appendChild(contentDiv);

  if (!activity.isGeneric && mapsUrl && activity.coords) {
    item.appendChild(buildActions(mapsUrl, activity.coords, activity.name));
  } else if (!activity.coords || activity.isGeneric) {
    // No pin: say so in words where the buttons would be, instead of a row that just looks unfinished.
    const note = document.createElement('span');
    note.className = 'legend-nolocation';
    note.textContent = t(activity.coords ? 'tripPage.stopAreaOnly' : 'tripPage.stopNoLocation');
    item.appendChild(note);
  }
  return item;
}

// ---------------------------------------------------------------------------
// Page state
// ---------------------------------------------------------------------------

type Mode = 'owner' | 'public';

let mode: Mode = 'owner';
let ref: TripRef = {};
let trip: ApiTrip | null = null;
let destinations: ApiDestination[] = [];
let stops: TripStop[] = [];

let overviewMap: OverviewMap | null = null;
let cityMap: L.Map | null = null;
let cityTileLayer: L.TileLayer | null = null;
let stopCountdown: (() => void) | null = null;
let stopWeather: (() => void) | null = null;
let stopFeed: (() => void) | null = null;
let stopToday: ((() => void) & { refresh(extras?: TodayExtras): void }) | null = null;
let dayFilterObserver: MutationObserver | null = null;
/** The stop and day that are today while the trip is under way (WP-09); null otherwise or with the feature off. */
let todayModel: { index: number; dayKey: string | null } | null = null;
/** The city shown now (null: the overview), so a day rollover can redo the Today card in place. */
let shownIndex: number | null = null;

let loadSeq = 0;
/** The trip laid out for paper (modules/printDoc.ts); built from `trip`, so every city prints, not only the one on screen. */
let printDoc: PrintDocHandle | null = null;
/**
 * Set by teardownTripPage(): the page was removed from a document that goes on living (the trip -> editor handoff,
 * docs/design/FEWER-DOCUMENTS-SESSION-CHECKS.md). Every answer that arrives later (the trip, a chunk, a saved copy) is
 * dropped, because byId() would now find the other view's elements.
 */
let gone = false;
/**
 * Counts the times the page was started in this document (mountTripPage). An answer that was asked for in an earlier
 * run must be dropped even though `gone` is false again: each async path remembers the epoch it began in.
 */
let epoch = 0;
const stale = (born: number): boolean => gone || born !== epoch;
/** Aborted by teardownTripPage(): every window listener this page adds carries its signal. Replaced on a new start. */
let life = new AbortController();
let unwatchAuth: (() => void) | null = null;
/** True while the page shows the saved offline copy (a later network answer replaces it). */
let showingOffline = false;
let slowTimer: ReturnType<typeof setTimeout> | undefined;
let slowCopyTimer: ReturnType<typeof setTimeout> | undefined;

function teardownMaps(): void {
  viewSeq++; // a map still loading for the view being left is dropped when it arrives
  overviewMap?.destroy();
  overviewMap = null;
  if (cityMap && mapKit) mapKit.baseMap.destroyMap(cityMap);
  cityMap = null;
  cityTileLayer = null;
  window.currentMap = null;
  window.currentTileLayer = null;
  stopCountdown?.();
  stopCountdown = null;
  stopWeather?.();
  stopWeather = null;
  stopFeed?.();
  stopFeed = null;
  dayFilterObserver?.disconnect();
  dayFilterObserver = null;
  byId('trip-weather')?.setAttribute('hidden', '');
  byId('trip-feed')?.setAttribute('hidden', '');
  document.querySelectorAll('.offline-map-note').forEach((n) => n.remove());
}

/** No connection: the map has no tiles to draw (WP-12 option A). Only the browser's own word for it; a slow tile server is baseMap's notice. */
function mapOffline(): boolean {
  return offlineTripOn && navigator.onLine === false;
}

function showOfflineMapNote(slot: HTMLElement, kind: 'overview' | 'city', places: OfflinePlace[]): Promise<void> {
  const seq = viewSeq;
  return import('@/modules/offlineTrip/mapNote')
    .then((m) => { if (seq === viewSeq) m.renderOfflineMapNote(slot, kind, places); })
    .catch(() => undefined); // the map still works without its note
}

function mountMapElement(slot: HTMLElement, label: string, describedBy?: string): HTMLElement {
  // One static #map in trip.html (role + name for the a11y audit), moved into whichever view is shown.
  const el = byId('map') ?? Object.assign(document.createElement('div'), { id: 'map' });
  el.className = '';
  el.innerHTML = '';
  el.removeAttribute('tabindex');
  el.setAttribute('role', 'group'); // not 'application': the map has a list alternative (days, stops), so screen readers keep browse mode
  el.setAttribute('aria-label', label);
  if (describedBy) el.setAttribute('aria-describedby', describedBy);
  else el.removeAttribute('aria-describedby');
  slot.prepend(el);
  return el;
}

function setNote(id: string, text: string | null): void {
  const note = byId(id);
  if (!note) return;
  note.hidden = text === null;
  note.textContent = text ?? '';
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

interface HeaderContent {
  title: string;
  subtitle: string;
  /** Country names of the trip; shown under the dates. */
  countries?: string[];
  chip?: string;
  chipPhase?: string;
  description?: string | null;
  stats?: string[];
  back?: { href: string; text: string };
  /** The trip's cover (overview only); absent or `none` = no band, nothing reserved. */
  cover?: CoverSource;
  /** The owner's quiet "Edit cover" link (overview only). */
  coverEdit?: { href: string; text: string };
}

let coverShown: string | null = null;

/** Show, keep or remove the cover band. The box is sized by CSS, so the picture arriving moves nothing. */
function renderCover(source: CoverSource | undefined): void {
  const box = byId('trip-cover');
  if (!box) return;
  // VITE_FEATURE_COVER_THEME: the header's accent from the photo (off: nothing is loaded or touched).
  themeFromCover(byId('trip-header'), source ?? { kind: 'none' }, {
    deps: mode === 'public' && ref.slug ? publicCoverDeps(ref.slug, getPublicCoverBlob) : undefined,
  });
  const key = source ? coverBandKey(source) : null;
  if (key === coverShown && (key === null || box.querySelector('img')?.getAttribute('src'))) return; // same picture already there
  coverShown = key;
  box.replaceChildren();
  box.hidden = key === null;
  if (!source || key === null) return;
  // Made here, not written in trip.html: the page has no <img> of its own until a cover exists.
  const img = document.createElement('img');
  img.alt = '';
  img.width = 1280;
  img.height = 720;
  img.loading = 'lazy';
  img.decoding = 'async';
  box.appendChild(img);
  const drop = (): void => { if (coverShown === key) { box.hidden = true; box.replaceChildren(); coverShown = null; } };
  img.onerror = drop; // a link the page's CSP or the network refuses: no band, never a broken-image icon
  if (source.kind === 'link') { img.src = source.url; return; }
  if (source.kind !== 'photo') return;
  const deps = mode === 'public' && ref.slug ? publicCoverDeps(ref.slug, getPublicCoverBlob) : undefined;
  void coverPhotoUrl(source, deps).then((url) => {
    if (coverShown !== key) return; // another trip or no cover by now
    if (url) img.src = url;
    else drop(); // offline and never seen on this device, or removed: the tint box would only look broken
  });
}

function renderHeader(h: HeaderContent): void {
  const title = byId('trip-title');
  if (title) {
    setText(title, h.title);
    title.tabIndex = -1;
  }
  const subtitle = byId('trip-subtitle');
  if (subtitle) {
    setText(subtitle, h.subtitle);
    subtitle.hidden = !h.subtitle;
  }

  const countries = byId('trip-countries');
  if (countries) {
    const list = h.countries ?? [];
    countries.hidden = list.length === 0;
    setText(countries, list.length ? t(list.length === 1 ? 'tripPage.country' : 'tripPage.countries', { list: list.join(', ') }) : '');
  }

  const chip = byId('trip-chip');
  if (chip) {
    chip.hidden = !h.chip;
    setText(chip, h.chip ?? '');
    chip.dataset['phase'] = h.chipPhase ?? '';
  }

  const description = byId('trip-description');
  if (description) {
    description.hidden = !h.description;
    setText(description, h.description ?? '');
  }

  const statsEl = byId('trip-stats');
  if (statsEl) {
    statsEl.innerHTML = '';
    for (const text of h.stats ?? []) {
      const li = document.createElement('li');
      setText(li, text);
      statsEl.appendChild(li);
    }
    statsEl.hidden = !h.stats?.length;
  }

  renderCover(h.cover);
  const coverEdit = byId<HTMLAnchorElement>('trip-cover-edit');
  if (coverEdit) {
    coverEdit.hidden = !h.coverEdit;
    if (h.coverEdit) {
      coverEdit.href = h.coverEdit.href;
      setText(coverEdit, h.coverEdit.text);
    }
  }

  const back = byId<HTMLAnchorElement>('trip-back');
  if (back) {
    back.hidden = !h.back;
    if (h.back) {
      back.setAttribute('href', h.back.href);
      setText(back, h.back.text);
    }
  }
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function overviewStop(stop: TripStop): OverviewStop {
  return {
    key: stop.key,
    number: stop.number,
    // The popup title is the city's name, as in the demo ("Tokyo" for the return stay too);
    // the unique label stays on the marker's alt text and the card.
    name: stop.name,
    label: stop.label,
    dates: stop.dates,
    coords: stop.coords!,
    color: stop.color,
    link: tripHref(ref, stop.index),
  };
}

function cityCountParts(stop: TripStop): string[] {
  const parts = [stop.dates];
  if (stop.dayCount) parts.push(plural('trip.count.days', stop.dayCount));
  if (stop.placeCount) parts.push(plural('trip.count.places', stop.placeCount));
  const shown = parts.filter(Boolean);
  return shown.length ? shown : [t('trip.phase.undated')];
}

export function buildCityCard(stop: TripStop, href: string): HTMLAnchorElement {
  const card = document.createElement('a');
  card.className = 'city-card';
  card.href = href;
  card.dataset['city'] = stop.key;

  const marker = document.createElement('span');
  marker.className = 'city-marker' + (stop.coords ? '' : ' is-unlocated');
  marker.setAttribute('aria-hidden', 'true');
  if (stop.coords) paintMarker(marker, stop.color);
  setText(marker, String(stop.number));
  card.appendChild(marker);

  const info = document.createElement('div');
  info.className = 'city-info';
  const name = document.createElement('strong');
  setText(name, stop.label);
  info.appendChild(name);
  const small = document.createElement('small');
  // One nowrap span per segment: the line breaks between them, never inside "3 days" or a date range.
  cityCountParts(stop).forEach((part, i) => {
    if (i) small.append(' · ');
    const seg = document.createElement('span');
    seg.className = 'city-stat';
    seg.textContent = part;
    small.appendChild(seg);
  });
  info.appendChild(small);
  if (!stop.coords) {
    const tag = document.createElement('span');
    tag.className = 'city-nopin';
    tag.textContent = t('tripPage.noLocation');
    info.appendChild(tag);
  }
  card.appendChild(info);
  return card;
}

/**
 * WP-16: the access status in words for the header chip: "Owner" on a trip somebody else is on, "You can edit" for an
 * Editor, "View only" for a Viewer. Null for a public visitor and for a private trip of one person (no noise).
 */
export function accessChipText(tr: ApiTrip): string | null {
  if (mode === 'public') return null;
  const role = tr.role ?? 'owner';
  if (role === 'viewer') return t('tripPage.access.viewer');
  if (role === 'editor') return t('tripPage.access.editor');
  return tr.shared_with_others ? t('tripPage.access.owner') : null;
}

function renderOverview(): void {
  if (!trip) return;
  const sum = summarizeTrip(trip);
  const owner = mode === 'owner';

  // Cover: the band for anyone who can open the trip; the edit link only for the owner (an editor or viewer cannot change it).
  const cover = coverSourceOf(trip);
  const access = accessOf(trip);
  const canEditCover = owner && access.isOwner && !access.readOnly;

  const chipParts: string[] = [];
  if (mode === 'public') chipParts.push(t('tripPage.sharedChip'));
  // WP-16: what the signed-in person may do, in words, when somebody else is on the trip (nothing on a private trip of one).
  const accessChip = isCollabVisibleEnabled() ? accessChipText(trip) : null;
  if (accessChip) chipParts.push(accessChip);
  if (sum.phase !== 'undated') chipParts.push(sum.phaseLabel);
  renderHeader({
    title: trip.name,
    subtitle: sum.dateRange || t('cards.noDates'),
    countries: tripCountryLabels(trip),
    chip: chipParts.join(' · '),
    chipPhase: sum.phase,
    description: trip.description,
    stats: stops.length ? describeCounts(sum) : [],
    back: owner ? { href: 'dashboard.html', text: t('tripPage.backToTrips') } : undefined,
    cover,
    coverEdit: canEditCover
      ? { href: coverEditHref(trip.id), text: t(cover.kind === 'none' ? 'tripPage.coverAdd' : 'tripPage.coverEdit') }
      : undefined,
  });
  document.title = t('tripPage.docTitle', { name: trip.name });

  byId('view-city')!.hidden = true;
  byId('view-overview')!.hidden = false;

  // Countdown while the trip is ahead; progress while it is under way.
  const wrap = byId('demo-countdown-wrap');
  const span = tripDateSpan(trip);
  if (wrap) {
    if (sum.phase === 'upcoming' && span.start) {
      wrap.dataset['tripStart'] = span.start;
      wrap.hidden = false;
      stopCountdown = initCountdown();
    } else {
      wrap.hidden = true;
    }
  }
  const progress = byId('trip-progress');
  if (progress) {
    progress.hidden = sum.phase !== 'active';
    if (sum.phase === 'active') {
      const bar = progress.querySelector<HTMLElement>('[role="progressbar"]')!;
      bar.setAttribute('aria-valuenow', String(sum.progress ?? 0));
      bar.setAttribute('aria-valuetext', sum.phaseLabel);
      setStyle(byId('trip-progress-fill')!, 'width', `${sum.progress ?? 0}%`);
      setText(byId('trip-progress-label')!, t('tripPage.progress', { phase: sum.phaseLabel, n: sum.progress ?? 0 }));
    }
  }

  const list = byId('overview-cities')!;
  const empty = byId('trip-empty')!;
  list.innerHTML = '';
  const slot = byId('overview-map-slot')!;
  const located = stops.filter((s) => s.coords);

  if (stops.length === 0) {
    slot.hidden = true;
    setNote('overview-map-note', null);
    list.hidden = true;
    empty.hidden = false;
    empty.innerHTML = '';
    const p = document.createElement('p');
    p.textContent = owner
      ? t('tripPage.emptyOwner')
      : t('tripPage.emptyViewer');
    empty.appendChild(p);
    if (owner) {
      const edit = document.createElement('a');
      edit.className = 'btn btn-primary';
      edit.href = `trip-edit.html?tripId=${encodeURIComponent(trip.id)}`;
      edit.textContent = t('tripPage.addCity');
      empty.appendChild(edit);
    }
    announceToScreenReader(t('tripPage.noCitiesAnnounce', { name: trip.name }));
    return;
  }

  empty.hidden = true;
  list.hidden = false;
  stops.forEach((s) => list.appendChild(buildCityCard(s, tripHref(ref, s.index))));
  // Legs between the stops (TRANSIT-01); the section stays hidden when the trip has none.
  renderTransitList(byId('overview-transit-list')!, transitLegViews(trip.transits, destinations));

  if (located.length === 0) {
    slot.hidden = true;
    setNote('overview-map-note', t('tripPage.noMapAtAll'));
    return;
  }
  slot.hidden = false;
  const missing = stops.length - located.length;
  setNote(
    'overview-map-note',
    missing > 0
      ? plural('tripPage.missingLocations', missing, { total: stops.length })
      : null,
  );

  const mapEl = mountMapElement(slot, t('tripPage.mapOf', { name: trip.name }), 'overview-map-help');
  const overviewStops = located.map(overviewStop);
  const seq = viewSeq;
  whenMapWanted(slot, () => {
    // Without a connection the markers stay on a plain background, with a note and Open in Maps buttons (WP-12 option A).
    const offline = mapOffline();
    if (offline) {
      void showOfflineMapNote(slot, 'overview', located.map((s) => ({ name: s.name, label: s.label, country: destinations[s.index]?.country, lat: s.coords![0], lng: s.coords![1] })));
    }
    // overviewMap.ts brings Leaflet, its stylesheet and the marker code with it.
    void import('@/modules/overviewMap').then(({ createOverviewMap }) => {
      if (seq === viewSeq && !overviewMap) overviewMap = createOverviewMap(overviewStops, mapEl, list, { view: 'fit', declutter: true, tiles: !offline });
    });
  }, false);
}

// ---------------------------------------------------------------------------
// City view
// ---------------------------------------------------------------------------

function createMarkerIcon(lf: typeof L, label: string | number, color: string, isOptional = false): L.DivIcon {
  const div = document.createElement('div');
  div.className = isOptional ? 'numbered-marker optional' : 'numbered-marker';
  paintMarker(div, color);
  div.textContent = String(label);
  return lf.divIcon({ className: 'custom-marker', html: div, iconSize: [28, 28], iconAnchor: [14, 14] });
}

function createHotelIcon(lf: typeof L): L.DivIcon {
  return lf.divIcon({
    className: 'custom-marker',
    html: '<div class="hotel-marker">H</div>',
    iconSize: [32, 32],
    iconAnchor: [16, 16],
  });
}

function hotelView(hotel: ApiHotel, city?: string): { hotel: Hotel; mapsUrl: string | null } {
  const coords = toCoords(hotel.lat, hotel.lng);
  const view: Hotel = { name: hotel.name, coords };
  // The hotel's own link, else a search for it: never the demo's table (DS-04).
  const mapsUrl = safeHttpUrl(hotel.url)
    ?? (coords ? googleMapsPlaceUrl({ name: hotel.name, city, lat: coords[0], lng: coords[1] }) : null);
  return { hotel: view, mapsUrl };
}

function renderCity(index: number, focus: FocusRequest | null = null): void {
  if (!trip) return;
  const stop = stops[index]!;
  const dest = destinations[index]!;
  const data = apiDestinationToCityData(dest);
  // Days of stay, as on the overview card and the trip header, not the days that have places (PRD-01).
  const dayCount = stop.dayCount || Object.keys(data.days).length;

  renderHeader({
    title: stop.name,
    subtitle: [stop.dates, plural('trip.count.days', dayCount), stop.placeCount ? plural('trip.count.places', stop.placeCount) : '']
      .filter(Boolean)
      .join(' · '),
    back: { href: tripHref(ref), text: trip.name },
  });
  document.title = t('tripPage.docTitleCity', { city: stop.label, name: trip.name });

  byId('view-overview')!.hidden = true;
  byId('view-city')!.hidden = false;
  buildCityTabs(index);
  // The legs that reach or leave this stop, between the tabs and the day filter.
  renderTransitList(
    byId('city-transit-list')!,
    transitLegViews(trip.transits, destinations).filter((l) => l.fromIndex === index || l.toIndex === index),
    index,
  );

  const hotelInfo = dest.hotel ? hotelView(dest.hotel, dest.city_name) : null;
  const hasLocation =
    destinationCoords(dest) !== null ||
    Object.values(data.days).some((d) => d.activities.some((a) => a.coords));
  const slot = byId('city-map-slot')!;
  const hotelBtn = byId<HTMLButtonElement>('hotel-btn')!;
  const daySelector = byId('day-selector')!;

  generateLegend(data, hotelInfo);

  // Weather only for a destination with its own coordinates (not a guess from the hotel or a pin).
  const weather = byId('trip-weather');
  if (weather) {
    setText(byId('trip-weather-title')!, t('tripPage.weatherIn', { city: stop.name }));
    const input = { lat: dest.lat, lng: dest.lng, start: dest.start_date, end: dest.end_date };
    stopWeather = mountWidget(async () => {
      const m = await import('@/modules/tripWeather');
      const saved = await savedWeather(dest);
      return m.mountTripWeather(weather, input, saved ? { saved } : {});
    });
  }

  // News and events for the city (needs only its name; hidden for a signed-out viewer of a shared link).
  const feed = byId('trip-feed');
  if (feed) {
    setText(byId('trip-feed-title')!, t('tripPage.feedIn', { city: stop.name }));
    const input = { city: dest.city_name, country: dest.country };
    stopFeed = mountWidget(() => import('@/modules/cityFeed').then((m) => m.mountCityFeed(feed, input)));
  }

  // The jump to the map only exists where the map is; hidden from 1024 px up by CSS (the map is beside the list there).
  const mapJump = byId('legend-map-jump');
  if (mapJump) mapJump.hidden = !hasLocation;

  if (!hasLocation) {
    slot.hidden = true;
    daySelector.hidden = true;
    daySelector.innerHTML = '';
    setNote('city-map-note', t('tripPage.noMapCity', { name: stop.name }));
    applyDeepLink(index, focus, data, { daySelector: null, map: null, markersByDay: {} });
    return;
  }
  slot.hidden = false;
  daySelector.hidden = false;
  setNote('city-map-note', null);

  const mapEl = mountMapElement(slot, t('tripPage.mapOf', { name: stop.name }));
  daySelector.innerHTML = '';
  Object.entries(data.days).forEach(([dateKey, day]) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'day-btn' + (day.hasOptions ? ' has-options' : '');
    btn.textContent = day.label;
    btn.dataset['day'] = dateKey;
    btn.setAttribute('aria-pressed', 'false');
    if (day.hasOptions) btn.title = t('tripPage.dayOptions');
    daySelector.appendChild(btn);
  });
  watchDayFilter(daySelector, index);

  const hotelCoords = hotelInfo?.hotel.coords;
  hotelBtn.hidden = !hotelCoords;
  hotelBtn.onclick = null;

  // The day filter and the hotel button are on screen before the map is: a tap on either loads it at once
  // and then repeats the tap on the real handler (installed by buildCityMap).
  const replayAfterLoad = (el: HTMLElement) => (): void => {
    void startMap().then(() => { if (cityMap) el.click(); });
  };
  daySelector.onclick = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('.day-btn');
    if (btn) replayAfterLoad(btn)();
  };
  if (hotelCoords) hotelBtn.onclick = replayAfterLoad(hotelBtn);

  // A search deep link needs the markers right away; otherwise the map waits for the viewport (or idle).
  const eager = !!focus && !isEmptyRequest(focus);
  const startMap = whenMapWanted(slot, (kit) => {
    buildCityMap(kit, { index, focus, stop, data, hotelInfo, mapEl, daySelector, hotelBtn });
  }, eager);
}

interface CityMapInput {
  index: number;
  focus: FocusRequest | null;
  stop: TripStop;
  data: CityData;
  hotelInfo: { hotel: Hotel; mapsUrl: string | null } | null;
  mapEl: HTMLElement;
  daySelector: HTMLElement;
  hotelBtn: HTMLButtonElement;
}

/** The city map, its markers and the day filter, once Leaflet is here. */
function buildCityMap(kit: MapKit, c: CityMapInput): void {
  const { index, focus, stop, data, hotelInfo, mapEl, daySelector, hotelBtn } = c;
  const { DeclutteredMarker, declutterMarkers } = kit.declutter;
  const offline = mapOffline();
  const { map, tileLayer } = kit.baseMap.createBaseMap(mapEl, data.center, data.zoom, {}, { tiles: !offline });
  if (offline && mapEl.parentElement) {
    const where = stop.coords ? [{ name: stop.name, label: stop.label, country: destinations[index]?.country, lat: stop.coords[0], lng: stop.coords[1] }] : [];
    void showOfflineMapNote(mapEl.parentElement, 'city', where);
  }
  cityMap = map;
  cityTileLayer = tileLayer;
  window.currentMap = map;
  window.currentTileLayer = tileLayer;

  const markersByDay: Record<string, DeclutteredMarker[]> = {};
  const allMarkers: DeclutteredMarker[] = [];
  Object.entries(data.days).forEach(([dateKey, day]) => {
    markersByDay[dateKey] = [];
    day.activities.forEach((activity, idx) => {
      if (!activity.coords) return;
      const isOptional = !!activity.optional;
      const marker = new DeclutteredMarker(activity.coords, {
        icon: createMarkerIcon(kit.L, isOptional ? activity.optional! : idx + 1, isOptional ? '#af52de' : day.color, isOptional),
        alt: activity.name,
      });
      marker.bindPopup(buildPopup(activity, day, resolveActivityMapsUrl(activity, data.name)));
      markersByDay[dateKey]!.push(marker);
      allMarkers.push(marker);
    });
  });

  let hotelMarker: DeclutteredMarker | null = null;
  if (hotelInfo?.hotel.coords) {
    hotelMarker = new DeclutteredMarker(hotelInfo.hotel.coords, { icon: createHotelIcon(kit.L), alt: hotelInfo.hotel.name });
    hotelMarker.bindPopup(buildHotelPopup(hotelInfo.hotel, hotelInfo.mapsUrl)).addTo(map);
  }
  allMarkers.forEach((m) => m.addTo(map));
  // Overlapping markers are nudged apart (A11Y-04 target size); redone on zoom and day changes.
  const declutter = (): void => {
    declutterMarkers(map, hotelMarker ? [hotelMarker, ...allMarkers] : allMarkers, kit.markerScale.markerSpacingForZoom(map.getZoom()));
  };
  declutter();
  // The same passes as the demo city pages (modules/map.ts), so both draw the same map: one per frame on zoom, and
  // again when the map's size or the attribution's font changes where the controls sit (markers stay out from under them).
  let declutterQueued = false;
  // A frame (or the fonts) can answer after the map was removed by a switch of stop: nothing is left to lay out then.
  let mapRemoved = false;
  map.on('unload', () => { mapRemoved = true; });
  const queueDeclutter = (): void => {
    if (declutterQueued || mapRemoved) return;
    declutterQueued = true;
    requestAnimationFrame(() => { declutterQueued = false; if (!mapRemoved) declutter(); });
  };
  map.on('zoomend', queueDeclutter);
  map.on('resize', queueDeclutter);
  void document.fonts?.ready.then(queueDeclutter);
  setupDayFilter(kit, daySelector, map, data, markersByDay, declutter);

  const hotelCoords = hotelInfo?.hotel.coords;
  hotelBtn.onclick = hotelCoords ? () => map.setView(hotelCoords, 15) : null;

  announceToScreenReader(t('tripPage.mapLoaded', { name: stop.name, n: allMarkers.length }));
  applyDeepLink(index, focus, data, { daySelector, map, markersByDay });
}

interface FocusContext {
  daySelector: HTMLElement | null;
  map: L.Map | null;
  markersByDay: Record<string, L.Marker[]>;
}

/**
 * Search deep link (`day`, `activity`, `activityId`): select the day and focus the activity.
 * Unknown values fall back to less (the day, or nothing) without an error; a failure here must
 * never take the page down, so it is contained.
 */
function applyDeepLink(index: number, focus: FocusRequest | null, data: CityData, ctx: FocusContext): void {
  if (!focus || isEmptyRequest(focus)) return;
  try {
    const result = selectDayAndFocusActivity(focus.day ?? null, focus.activity ?? null, ctx.daySelector, ctx.map, data, ctx.markersByDay, {
      activityId: focus.activityId,
    });
    if (!result) return;
    const activity = result.activityIndex === null ? null : data.days[result.dayKey]?.activities[result.activityIndex];
    if (ctx.map && activity && !result.onMap) {
      setNote('city-map-note', t('tripPage.activityNoLocation', { name: activity.name }));
    }
    keepDeepLinkInUrl(index, result, activity ?? null);
  } catch {
    /* a bad link must not break the trip page */
  }
}

/**
 * Rewrite the address bar to the resolved target with replaceState (no new history entry):
 * the link stays shareable, tripId/slug and any other parameter are kept, and a link that matched
 * through the name alone gains the stable activityId.
 */
function keepDeepLinkInUrl(index: number, result: FocusResult, activity: Activity | null): void {
  const url = new URL(window.location.href);
  url.searchParams.set('destIndex', String(index));
  url.searchParams.set('day', result.dayKey);
  if (activity) {
    url.searchParams.set('activity', activity.name);
    if (activity.id) url.searchParams.set('activityId', activity.id);
    else url.searchParams.delete('activityId');
  } else {
    url.searchParams.delete('activity');
    url.searchParams.delete('activityId');
  }
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url.href);
}

function buildCityTabs(activeIndex: number): void {
  const tabs = byId('dest-tabs');
  if (!tabs) return;
  tabs.innerHTML = '';
  tabs.hidden = stops.length < 2;
  stops.forEach((s) => {
    const a = document.createElement('a');
    a.className = 'dest-tab' + (s.index === activeIndex ? ' is-active' : '');
    a.href = tripHref(ref, s.index);
    a.title = s.label;
    setText(a, s.label);
    if (s.index === activeIndex) a.setAttribute('aria-current', 'page');
    tabs.appendChild(a);
  });
}

function setupDayFilter(
  kit: MapKit,
  daySelector: HTMLElement,
  map: L.Map,
  data: CityData,
  markersByDay: Record<string, L.Marker[]>,
  onMarkersChanged: () => void,
): void {
  let activeDay: string | null = null;
  const groups = (): NodeListOf<HTMLElement> => document.querySelectorAll<HTMLElement>('#legend-grid .day-group');
  const clearPressed = (): void => {
    daySelector.querySelectorAll('.day-btn').forEach((b) => {
      b.classList.remove('active');
      b.setAttribute('aria-pressed', 'false');
    });
  };
  // The other days are dimmed, not removed (modules/dayFocus.ts); its "All days" button clicks the pressed chip.
  const focus = kit.dayFocus.createDayFocus(kit.L, map, markersByDay, {
    center: data.center,
    zoom: data.zoom,
    onChange: onMarkersChanged,
    onReset: () => daySelector.querySelector<HTMLElement>('.day-btn.active')?.click(),
  });

  // onclick (not addEventListener): the selector element is reused across city switches.
  daySelector.onclick = (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('.day-btn');
    if (!target) return;
    setNote('city-map-note', null); // the "no location" note of a focused activity belongs to that focus
    const selectedDay = target.dataset['day']!;

    // Motion v2 slides the list in for a tap or key press of the person; a scripted click (deep link, map reset) is instant.
    const showGroups = (apply: () => void, to: string | null): void => dayTabTransition(e.isTrusted, apply, Object.keys(data.days), activeDay, to);

    if (activeDay === selectedDay) {
      showGroups(() => groups().forEach((g) => { g.hidden = false; }), null);
      activeDay = null;
      clearPressed();
      focus.focus(null);
      announceToScreenReader(t('tripPage.showingAll'));
      return;
    }

    showGroups(() => groups().forEach((g) => { g.hidden = g.dataset['day'] !== selectedDay; }), selectedDay);
    activeDay = selectedDay;
    clearPressed();
    target.classList.add('active');
    target.setAttribute('aria-pressed', 'true');
    const dayMarkers = markersByDay[selectedDay] ?? [];
    focus.focus(selectedDay);
    announceToScreenReader(t('tripPage.showingDay', { day: data.days[selectedDay]?.label ?? t('tripPage.dayFallback'), n: dayMarkers.length }));
  };
}

function generateLegend(data: CityData, hotelInfo: { hotel: Hotel; mapsUrl: string | null } | null): void {
  const legendGrid = byId('legend-grid');
  if (!legendGrid) return;
  legendGrid.innerHTML = '';
  legendGrid.setAttribute('role', 'region');
  legendGrid.setAttribute('aria-label', t('tripPage.activityList'));

  const entries = Object.entries(data.days);
  if (entries.length === 0) {
    const p = document.createElement('p');
    p.className = 'trip-empty-note';
    p.textContent = t('tripPage.noDays', { name: data.name });
    legendGrid.appendChild(p);
  }

  entries.forEach(([dateKey, day]) => {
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
    setText(labelSpan, day.label);
    header.appendChild(labelSpan);
    if (day.hasOptions) {
      const badge = document.createElement('span');
      badge.className = 'day-group-badge';
      badge.textContent = t('tripPage.options');
      header.appendChild(badge);
    }
    dayGroup.appendChild(header);
    const list = document.createElement('ul');
    list.className = 'day-activities';
    if (day.activities.length === 0) {
      const none = document.createElement('li');
      none.className = 'legend-empty';
      none.textContent = t('tripPage.nothingPlanned');
      list.appendChild(none);
    }
    day.activities.forEach((act, idx) => list.appendChild(buildLegendItem(act, idx, day, data.name)));
    dayGroup.appendChild(list);
    legendGrid.appendChild(dayGroup);
  });

  updateHotelInfo(hotelInfo);
}

function updateHotelInfo(info: { hotel: Hotel; mapsUrl: string | null } | null): void {
  const hotelInfo = byId('hotel-info');
  if (!hotelInfo) return;
  hotelInfo.innerHTML = '';
  hotelInfo.hidden = !info;
  if (!info) return;

  const markerDiv = document.createElement('div');
  markerDiv.className = 'marker';
  markerDiv.textContent = 'H';
  hotelInfo.appendChild(markerDiv);

  const nameSpan = document.createElement('span');
  setText(nameSpan, info.hotel.name);
  hotelInfo.appendChild(nameSpan);

  if (info.mapsUrl && info.hotel.coords) {
    hotelInfo.appendChild(buildActions(info.mapsUrl, info.hotel.coords, info.hotel.name));
  }
  const legend = document.querySelector('.legend');
  if (legend && hotelInfo.parentElement === legend) legend.insertBefore(hotelInfo, legend.firstChild);
}

// ---------------------------------------------------------------------------
// F7 — Today section
// ---------------------------------------------------------------------------

/**
 * Logic and markup: modules/todayCard.ts (active: "Today in <city>"; upcoming: days to start + first stop).
 * With the Today feature on (modules/todayFlag.ts), an active trip gets the Now / Next card instead
 * (modules/todayNowCard.ts); it belongs to today's city and day, so syncTodayVisibility hides it elsewhere.
 */
function renderTodaySection(tr: ApiTrip): void {
  const el = byId('today-section');
  if (!el) return;
  stopToday?.();
  stopToday = null;
  todayModel = null;
  if (isTodayEnabled()) {
    const now = new Date();
    const stop = todayCardState(tr, now) === 'active' ? findActiveStop(tr, toIsoDate(now)) : null;
    if (stop) {
      todayModel = { index: destinations.indexOf(stop), dayKey: findTodayDay(stop, toIsoDate(now))?.dayKey ?? null };
      stopToday = renderTodayNow(el, {
        trip: tr,
        stop,
        extras: todayExtras(),
        onNewDay: () => {
          renderTodaySection(tr);
          syncTodayVisibility(shownIndex, pressedDay());
        },
      });
      return;
    }
  }
  // Before the start the countdown, the status pill and the dates already say "when": one block, not a fourth.
  if (renderTodayCard(el, tr) === 'upcoming') {
    el.hidden = true;
    el.innerHTML = '';
  }
}

/** Day key of the pressed chip of the city's day filter, null when none is (all days shown, or no map). */
function pressedDay(): string | null {
  return byId('day-selector')?.querySelector<HTMLElement>('.day-btn.active')?.dataset['day'] ?? null;
}

/**
 * The Now / Next card answers "what is next today": it shows on the overview and in today's city, and in that city
 * only while no other day is selected. Elsewhere it is hidden, not removed, so coming back needs no rebuild.
 */
function syncTodayVisibility(viewIndex: number | null, selectedDay: string | null): void {
  const el = byId('today-section');
  if (!el || !todayModel) return;
  el.hidden = !(
    viewIndex === null ||
    (viewIndex === todayModel.index && (selectedDay === null || selectedDay === todayModel.dayKey))
  );
}

/** Follow the day chips (their click handlers live in the map code, which may load later) to show or hide the card. */
function watchDayFilter(daySelector: HTMLElement, index: number): void {
  if (!todayModel || index !== todayModel.index) return;
  dayFilterObserver = new MutationObserver(() => { syncTodayVisibility(index, pressedDay()); });
  dayFilterObserver.observe(daySelector, { attributes: true, attributeFilter: ['class'], subtree: true });
}

// ---------------------------------------------------------------------------
// Routing between the two views (no reload)
// ---------------------------------------------------------------------------

function showView(requested: number | null, userInitiated: boolean, focus: FocusRequest | null = null): void {
  if (!trip) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const apply = (): void => {
    teardownMaps();
    const index = resolveDestIndex(requested, stops.length);
    shownIndex = index;
    if (index === null) renderOverview();
    else renderCity(index, focus);
    syncTodayVisibility(index, null);

    if (userInitiated) {
      byId('trip-header')?.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
      byId('trip-title')?.focus({ preventScroll: true });
    }
  };
  // Switching stop: a short cross-fade where the browser has View Transitions (feedback, not decoration).
  if (userInitiated && !reduced) runViewTransition(apply);
  else apply();
}

/** Show what the address bar asks for: a city (or the overview), with its day/activity focus if any. */
function showFromLocation(userInitiated: boolean): void {
  const loc = parseTripLocation(window.location.search);
  let requested = loc.destIndex;
  // No usable destIndex but a stable activity id: open the city that holds it.
  if (resolveDestIndex(requested, stops.length) === null) {
    requested = findDestinationOfActivity(destinations, loc.activityId) ?? requested;
  }
  // The dashboard links to today's day by its date; a day saved without a date is keyed by id (modules/todayNow.ts).
  const day =
    todayModel?.dayKey && loc.day === toIsoDate(new Date()) && resolveDestIndex(requested, stops.length) === todayModel.index
      ? todayModel.dayKey
      : loc.day;
  showView(requested, userInitiated, { day, activity: loc.activity, activityId: loc.activityId });
}

function navigate(destIndex: number | null): void {
  const url = new URL(window.location.href);
  if (destIndex === null) url.searchParams.delete('destIndex');
  else url.searchParams.set('destIndex', String(destIndex));
  // The day/activity focus belongs to the city it was written for; tripId/slug and the rest stay.
  FOCUS_PARAMS.forEach((name) => url.searchParams.delete(name));
  window.history.pushState({}, '', url.toString());
  showView(destIndex, true);
}

function onCardClick(e: MouseEvent): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element | null)?.closest?.('a');
  if (!a || (a.target && a.target !== '_self')) return;
  const raw = a.getAttribute('href') ?? '';
  if (!raw.startsWith('trip.html?')) return;
  const loc = parseTripLocation(raw.slice('trip.html'.length));
  if ((loc.slug ?? loc.tripId) !== (ref.slug ?? ref.tripId)) return;
  e.preventDefault();
  navigate(loc.destIndex);
}

// ---------------------------------------------------------------------------
// Loading, problems
// ---------------------------------------------------------------------------

function setLoading(on: boolean): void {
  clearTimeout(slowTimer);
  const card = byId('trip-card');
  card?.setAttribute('aria-busy', String(on));
  byId('trip-skeleton')!.hidden = !on;
  byId('trip-slow')!.hidden = true;
  if (on) slowTimer = setTimeout(() => { byId('trip-slow')!.hidden = false; }, SLOW_LOAD_MS);
}

function clearProblem(): void {
  byId('trip-problem')?.remove();
  const card = byId('trip-card');
  if (card) card.hidden = false;
}

interface ProblemOptions {
  signedOut?: boolean;
  onRetry?: () => void;
  /** The person pressed "Try again": the focus returns to the new button, which replaces the one they pressed. */
  focus?: boolean;
}

function backLink(): HTMLAnchorElement {
  const back = document.createElement('a');
  back.className = 'btn btn-secondary';
  back.href = mode === 'owner' ? 'dashboard.html' : 'index.html';
  back.textContent = mode === 'owner' ? t('tripPage.backToDashboard') : t('tripPage.backToHome');
  return back;
}

/**
 * A load that failed for a reason the shared failure piece names (expired session, no connection, server problem,
 * rate limit): that piece, with this page's title, Sign in or Try again, and Back. The expired-session notice that
 * client.ts raised would say the same thing a second time, so the piece replaces it (WP-03).
 */
function showFailure(problem: Pick<TripProblem, 'title' | 'message' | 'retryable'> & { failure: Failure }, options: ProblemOptions): void {
  const main = byId('main-content');
  if (!main) return;
  setLoading(false);
  clearProblem();
  const card = byId('trip-card');
  if (card) card.hidden = true;
  if (problem.failure.kind === 'session') hideSessionEndedNotice();

  const here = window.location.href;
  const piece = renderFailure({
    failure: problem.failure,
    heading: problem.title,
    headingTag: 'h1',
    onRetry: problem.retryable ? options.onRetry : undefined,
    onSignIn: () => { void login(here).catch(() => showAuthNotice()); },
    retryId: 'trip-retry-btn',
    signInId: 'trip-login-btn',
    actionsClass: 'trip-problem-actions',
    page: true,
    extra: [backLink()],
  });
  piece.toggleAttribute('data-guest', getAuthStatus() !== 'authenticated'); // see failure.css
  const panel = document.createElement('div');
  panel.id = 'trip-problem';
  panel.className = 'page-card trip-problem';
  panel.appendChild(piece);
  main.prepend(panel);
  document.title = t('tripPage.docTitle', { name: problem.title });
  document.body.classList.add('ready');
  if (options.focus) focusFailure(piece);
}

function showError(problem: Pick<TripProblem, 'title' | 'message' | 'retryable'> & { failure?: Failure }, options: ProblemOptions = {}): void {
  if (problem.failure) {
    showFailure({ ...problem, failure: problem.failure }, options);
    return;
  }
  const main = byId('main-content');
  if (!main) return;
  setLoading(false);
  clearProblem();
  const card = byId('trip-card');
  if (card) card.hidden = true;

  const panel = document.createElement('div');
  panel.id = 'trip-problem';
  panel.className = 'page-card trip-problem';
  const alert = document.createElement('div');
  alert.setAttribute('role', 'alert');
  const heading = document.createElement('h1');
  heading.textContent = problem.title;
  heading.tabIndex = -1;
  const p = document.createElement('p');
  setText(p, problem.message);
  alert.append(heading, p);
  panel.appendChild(alert);

  const actions = document.createElement('div');
  actions.className = 'trip-problem-actions';
  if (options.signedOut) {
    // Signed out: the trip may well be theirs. Offer Sign in (back to this trip) / Sign up.
    const here = window.location.href;
    if (registrationEnabled()) {
      const signup = document.createElement('button');
      signup.type = 'button';
      signup.id = 'trip-signup-btn';
      signup.className = 'btn btn-primary';
      signup.textContent = t('nav.signUp');
      wireSignUpButton(signup, () => showSignUpNotice('unavailable'));
      actions.appendChild(signup);
    }
    const signin = document.createElement('button');
    signin.type = 'button';
    signin.id = 'trip-login-btn';
    signin.className = registrationEnabled() ? 'btn btn-secondary' : 'btn btn-primary';
    signin.textContent = t('nav.signIn');
    signin.addEventListener('click', () => { void login(here).catch(() => showAuthNotice()); });
    actions.appendChild(signin);
  }
  if (problem.retryable && options.onRetry) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.id = 'trip-retry-btn';
    retry.className = 'btn btn-primary';
    retry.textContent = t('common.tryAgain');
    retry.addEventListener('click', options.onRetry);
    actions.appendChild(retry);
  }
  const back = document.createElement('a');
  back.className = 'btn btn-secondary';
  back.href = mode === 'owner' ? 'dashboard.html' : 'index.html';
  back.textContent = mode === 'owner' ? t('tripPage.backToDashboard') : t('tripPage.backToHome');
  actions.appendChild(back);
  panel.appendChild(actions);

  main.prepend(panel);
  document.title = t('tripPage.docTitle', { name: problem.title });
  document.body.classList.add('ready');
}

function removeOfflineBanner(): void {
  byId('trip-offline-banner')?.remove();
  showingOffline = false;
}

/** Text banner (role=status) above the trip card: words only, with a reload action. */
function showOfflineBanner(message: string): void {
  removeOfflineBanner();
  const card = byId('trip-card');
  if (!card?.parentElement) return;
  const banner = document.createElement('div');
  banner.id = 'trip-offline-banner';
  banner.className = 'page-card trip-offline-banner';
  banner.setAttribute('role', 'status');
  const text = document.createElement('p');
  setText(text, message);
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'btn btn-secondary';
  reload.textContent = t('common.tryAgain');
  reload.addEventListener('click', () => { window.location.reload(); });
  banner.append(text, reload);
  card.parentElement.insertBefore(banner, card);
  showingOffline = true;
}

/**
 * The one-line sync status above a copy: "Saved copy from today at 21:40 - offline" (or "- the server is slow, updating when
 * it answers"). With the offline-trip switch off it is the old sentence, so nothing changes for a build without WP-10.
 */
async function copyStatus(savedAt: number, reason: 'offline' | 'slow'): Promise<string> {
  if (!offlineTripOn) return offlineBannerText(savedAt);
  try {
    return (await import('@/modules/offlineTrip/read')).copyBannerText(savedAt, reason);
  } catch {
    return offlineBannerText(savedAt);
  }
}

async function showSavedCopy(record: TripRecord, reason: 'offline' | 'slow' = 'offline'): Promise<void> {
  if (trip && !showingOffline) return;
  const born = epoch;
  const message = await copyStatus(record.savedAt, reason);
  if (stale(born) || (trip && !showingOffline)) return; // torn down, or the server answered while the text was being made
  onLoaded(record.trip);
  showOfflineBanner(message);
  mountSavePanel(record.sub, true);
  mountQueue(record.sub);
  mountDocs(record.sub);
}

/**
 * The copy to show when the server does not answer: the last copy of the trips viewed (tripCache.ts) or the one the
 * person saved with "Save for the trip" (modules/offlineTrip/), whichever is newer. `sub` empty: nobody is known to be
 * signed in (offline), so only a single stored owner's copy answers.
 */
async function bestCopy(sub: string, tripId: string): Promise<TripRecord | null> {
  const auto = sub ? await tripCache().load(sub, tripId) : await tripCache().loadStored(tripId);
  if (!offlineTripOn) return auto;
  const saved = await import('@/modules/offlineTrip/read').then((m) => m.findSavedCopy(sub || null, tripId)).catch(() => null);
  if (!saved) return auto;
  return !auto || saved.savedAt >= auto.savedAt
    ? { key: saved.key, sub: saved.sub, tripId: saved.tripId, savedAt: saved.savedAt, trip: saved.trip }
    : auto;
}

// ---------------------------------------------------------------------------
// "Save for the trip" (WP-10): the panel module is fetched when a trip is on screen, never with the entry chunk
// ---------------------------------------------------------------------------

let panelModule: Promise<typeof import('@/modules/offlineTrip/panel')> | null = null;
let panelMounted: Promise<unknown> = Promise.resolve();
/** The account the trip on screen belongs to (for the saved forecast of the weather card). */
let currentSub = '';

function loadPanel(): Promise<typeof import('@/modules/offlineTrip/panel')> {
  panelModule ??= import('@/modules/offlineTrip/panel');
  panelModule.catch(() => { panelModule = null; }); // a failed fetch (offline, stale chunk) is tried again next time
  return panelModule;
}

function savePanelProblem(): void {
  const error = byId('offline-trip-error');
  if (error) error.textContent = t('tripPage.save.unavailable');
}

/** Show the panel for the trip on screen, for a signed-in viewer of a trip (not a public link). `fromCopy`: the page shows a stored copy. */
function mountSavePanel(sub: string, fromCopy: boolean): void {
  if (!offlineTripOn || mode !== 'owner' || !trip || !sub) return;
  const root = byId('offline-trip');
  if (!root) return;
  currentSub = sub;
  root.hidden = false;
  const shown = trip;
  const born = epoch;
  panelMounted = loadPanel().then((m) => (stale(born) ? undefined : m.mount({ root, sub, trip: shown, fromCopy }))).catch(() => undefined);
}

/** The saved forecast of a stop, when this trip was saved; the weather card reads it only when the service cannot be reached. */
async function savedWeather(dest: ApiDestination): Promise<import('@/modules/offlineTrip/weatherPort').WeatherPort | undefined> {
  if (!offlineTripOn || mode !== 'owner' || !currentSub || !trip) return undefined;
  const coords = toCoords(dest.lat, dest.lng);
  if (!coords) return undefined;
  const { weatherPort } = await import('@/modules/offlineTrip/weatherPort');
  return weatherPort(currentSub, String(trip.id), String(dest.id), coords[0], coords[1]);
}

async function loadTrip(userRetry = false): Promise<void> {
  const seq = ++loadSeq;
  const born = epoch;
  clearProblem();
  setLoading(true);
  const sub = mode === 'owner' ? getUserInfo()?.id ?? '' : '';
  // A slow answer (a train, a tunnel) with a saved copy at hand: show the copy after the same wait that offers "Try again",
  // and replace it when the server does answer (WP-10).
  clearTimeout(slowCopyTimer);
  if (offlineTripOn && mode === 'owner' && sub) {
    slowCopyTimer = setTimeout(() => {
      void bestCopy(sub, ref.tripId!).then((copy) => { if (copy && !stale(born) && seq === loadSeq && !trip) return showSavedCopy(copy, 'slow'); });
    }, SLOW_LOAD_MS);
  }
  try {
    const loaded = mode === 'public' ? await getPublicTrip(ref.slug!) : await getTrip(ref.tripId!);
    clearTimeout(slowCopyTimer);
    if (stale(born)) return;
    if (trip && !showingOffline) return; // another attempt already answered
    removeOfflineBanner();
    onLoaded(loaded);
    if (mode === 'owner') void tripCache().save(sub, loaded); // refresh the offline copy
    mountSavePanel(sub, false);
    mountQueue(sub);
    mountDocs(sub);
  } catch (err) {
    clearTimeout(slowCopyTimer);
    if (stale(born) || (trip && !showingOffline) || seq !== loadSeq) return; // torn down, superseded by a retry, or already shown
    if (mode === 'owner' && sub) {
      if (isNetworkFailure(err)) {
        const copy = await bestCopy(sub, ref.tripId!);
        if (stale(born)) return;
        if (copy) {
          if (seq === loadSeq) await showSavedCopy(copy);
          return;
        }
      } else if ((err as { status?: number } | null)?.status === 404 || (err as { status?: number } | null)?.status === 403) {
        void tripCache().forget(sub, ref.tripId!); // gone or no longer shared with this user
      }
    }
    showError(describeTripError(err, mode), { onRetry: () => { void loadTrip(true); }, focus: userRetry });
  }
}

/** The command palette's "Go to <stop>" commands: the overview and each stop of the trip that is open (modules/commandPalette). */
function offerPaletteJumps(): void {
  setTripPaletteContext({
    targets: stops.length > 0 ? [{ label: '', index: null }, ...stops.map((s) => ({ label: s.label, index: s.index }))] : [],
    go: navigate,
  });
}

function onLoaded(loaded: ApiTrip): void {
  trip = loaded;
  printDoc?.refresh();
  destinations = sortDestinationsChronologically(loaded.destinations);
  stops = buildTripStops(loaded);
  setLoading(false);
  clearProblem();
  renderTodaySection(loaded);
  offerPaletteJumps();

  syncAdoptInvite(mode === 'public', !!getUserInfo());
  if (mode === 'public') {
    // Do NOT call navbar.setDestinations() here — its links use tripId= which would be broken
    // URLs for guests. The guest view uses the default navbar.
    document.querySelectorAll('[data-owner-only]').forEach((el) => el.setAttribute('hidden', ''));
  } else {
    wireOwnerControls(loaded);
  }
  void wireExportControl(loaded).then(wireMoreMenu, wireMoreMenu);
  showFromLocation(false);
}

/** Download the trip as an .ics file, built in the browser (no request, no third party). */
async function downloadIcs(t: ApiTrip): Promise<void> {
  const { buildTripIcs, icsFileName } = await import('@/modules/icsExport');
  const blob = new Blob([buildTripIcs(t)], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = icsFileName(t.name);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
}

/**
 * EXPORT-02: the "Add to calendar" panel. The owner subscribes a calendar app to a private link; everyone else
 * who can read the trip (a collaborator, a visitor of a public link) can only download the file.
 */
async function wireExportControl(t: ApiTrip): Promise<void> {
  const host = byId<HTMLElement>('calendar-panel');
  if (!host) return;
  // Calendar export is a rarely used corner of the page: its code is fetched after the trip is on screen.
  const [{ mountCalendarPanel }, { countIcsEvents }, { calendarFeedUrl, realCalendarApi }] = await Promise.all([
    import('@/modules/calendarPanel'),
    import('@/modules/icsExport'),
    import('@/api/calendarApi'),
  ]);
  const isOwner = mode !== 'public' && accessOf(t).can('calendar');
  mountCalendarPanel({
    host,
    tripId: t.id,
    isOwner,
    // Nothing dated to export: no file to offer (and a subscription would stay empty).
    hasEvents: countIcsEvents(t) > 0,
    api: realCalendarApi,
    feedUrl: calendarFeedUrl,
    download: () => { void downloadIcs(t); },
    announce: announceToScreenReader,
    copy: async (text) => { if (!(await copyText(text))) throw new Error('copy failed'); },
  });
}

/**
 * V4-02: on a phone the header's actions (edit, copy the public link, add to calendar, the cover link) sit behind one "More" button that
 * opens a sheet. The controls stay where they are (they are the desktop row); the sheet borrows them while it is open. The button shows
 * only when at least one of them is available to this visitor, and follows them if one appears or goes later (the calendar panel mounts late).
 */
let moreWired = false;
function wireMoreMenu(): void {
  const btn = byId<HTMLButtonElement>('trip-more-btn');
  const bar = btn?.parentElement;
  if (!btn || !bar) return;
  const sources = (): TripMoreSources => ({
    edit: byId<HTMLAnchorElement>('trip-edit-link'),
    copy: byId<HTMLButtonElement>('copy-link-btn'),
    calendar: byId<HTMLElement>('calendar-panel'),
    cover: byId<HTMLAnchorElement>('trip-cover-edit'),
    // V-02 and V-05 (docs/design/ux-ronda-4/heuristica-wcag22.md): a way to the offline section and to the print document.
    save: byId<HTMLElement>('offline-trip'),
    print: trip ? () => window.print() : null,
  });
  const sync = (): void => {
    const s = sources();
    const available = !!s.print || [s.edit, s.copy, s.calendar, s.cover].some((el) => el && !el.hidden && el.closest('.trip-actions'));
    // The calendar panel can be away in the open sheet: then the sheet is open and the button is in use.
    btn.hidden = !available && !document.querySelector('.trip-more-sheet');
  };
  sync();
  if (moreWired) return;
  moreWired = true;
  new MutationObserver(sync).observe(bar, { subtree: true, attributes: true, attributeFilter: ['hidden'], childList: true });
  btn.addEventListener('click', () => {
    void import('@/modules/tripMore').then(({ openTripMore }) => { openTripMore(btn, sources()); });
  });
}

function wireOwnerControls(tr: ApiTrip): void {
  const access = accessOf(tr);
  const editLink = byId<HTMLAnchorElement>('trip-edit-link');
  if (editLink) {
    editLink.href = `trip-edit.html?tripId=${encodeURIComponent(tr.id)}`;
    // COLLAB-01: a Viewer has nothing to edit; say so in words next to where the button would be.
    if (access.readOnly) {
      editLink.setAttribute('hidden', '');
      if (!byId('trip-role-note')) {
        const note = document.createElement('p');
        note.id = 'trip-role-note';
        note.className = 'form-hint';
        note.setAttribute('role', 'note');
        note.textContent = tr.owner_name ? t('tripPage.viewOnlyBy', { owner: tr.owner_name }) : t('tripPage.viewOnly');
        editLink.after(note);
      }
    } else {
      editLink.removeAttribute('hidden');
      if (!access.isOwner) editLink.textContent = t('tripPage.editContent');
    }
  }

  // Copy-link button only for public trips with a slug
  const copyLinkBtn = byId<HTMLButtonElement>('copy-link-btn');
  if (copyLinkBtn && access.can('share') && tr.is_public && tr.public_slug) {
    copyLinkBtn.removeAttribute('hidden');
    const url = `${window.location.origin}${window.location.pathname}?slug=${encodeURIComponent(tr.public_slug)}`;
    copyLinkBtn.addEventListener('click', async () => {
      const label = (await copyLink(url)) === 'copied' ? t('tripPage.copied') : t('tripPage.copyFailed');
      setText(copyLinkBtn, label);
      announceToScreenReader(label);
      setTimeout(() => { setText(copyLinkBtn, t('tripPage.copyLink')); }, 2000);
    });
  }

  // Update navbar with this trip's destinations
  const navbar = document.querySelector('travel-nav');
  if (navbar && 'setDestinations' in navbar) {
    (navbar as unknown as { setDestinations(d: unknown[]): void }).setDestinations(
      destinations.map((d, i) => ({ id: d.id, label: d.city_name, tripId: tr.id, index: i })),
    );
  }
}

// ---------------------------------------------------------------------------
// Change queue (WP-11): changes made here are kept on the phone and sent when the network answers
// ---------------------------------------------------------------------------

type QueueHandle = import('@/modules/changeQueue/mount').QueueHandle;
let queueHandle: QueueHandle | null = null;
let queueMounting: Promise<unknown> | null = null;

/** Redo the Today card (waiting changes, quick actions) and give focus back to the quick action the person used. */
function redrawToday(): void {
  if (!trip) return;
  const afterSheet = (): void => {
    if (!trip) return;
    const key = (document.activeElement as HTMLElement | null)?.dataset?.['cqTool'];
    // Update the Today card in place when it is on screen; draw it when it is not there yet (the queue just loaded).
    if (stopToday) stopToday.refresh(todayExtras());
    else renderTodaySection(trip);
    syncTodayVisibility(shownIndex, pressedDay());
    const hosted = key ? byId('today-section')?.querySelector<HTMLElement>(`[data-cq-tool="${key}"]`) : null;
    if (hosted && (document.activeElement === document.body || document.activeElement === null)) hosted.focus({ preventScroll: true });
  };
  // A sheet is open (the person is adding something): redo the card when it closes, so the sheet's opener is still there.
  if (document.documentElement.classList.contains('jp-sheet-open')) {
    const watch = new MutationObserver(() => {
      if (!document.documentElement.classList.contains('jp-sheet-open')) { watch.disconnect(); afterSheet(); }
    });
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return;
  }
  afterSheet();
}

/** Changes reached the server: bring the trip on screen up to date (the new place or note is in the list now). */
async function refreshAfterSync(): Promise<void> {
  const tripId = ref.tripId;
  if (!tripId || mode !== 'owner') return;
  const born = epoch;
  try {
    const fresh = await getTrip(tripId);
    if (stale(born)) return;
    removeOfflineBanner();
    onLoaded(fresh);
    void tripCache().save(currentSub, fresh);
    mountSavePanel(currentSub, false);
    mountDocs(currentSub);
  } catch {
    /* still offline or the server is busy: the list updates on the next visit; the queue already said what was sent */
  }
}

/** Load the queue after the trip is on screen (its own chunk). Once per page. */
function mountQueue(sub: string): void {
  if (!changeQueueOn || mode !== 'owner' || !sub || queueMounting) return;
  const root = byId('change-queue');
  if (!root) return;
  const born = epoch;
  queueMounting = import('@/modules/changeQueue/mount')
    .then((m) => m.mountChangeQueue({ root, sub, onSent: () => { void refreshAfterSync(); }, onChange: redrawToday }))
    .then((handle) => {
      if (stale(born)) { handle.dispose(); return; } // the page was torn down while the chunk loaded
      queueHandle = handle;
      redrawToday();
    })
    .catch(() => { queueMounting = null; }); // a chunk that did not load (offline, stale): tried again with the next load of the trip
}

/** The Documents section and the Today entry (WP-19, own chunk, after the trip is on screen). Mounting again for the same trip only refreshes it. */
let docsHandle: DocsHandle | null = null;

function mountDocs(sub: string): void {
  const root = byId('trip-docs');
  if (!tripDocsOn || mode !== 'owner' || !sub || !trip || !root) return;
  const shown = trip;
  const born = epoch;
  void import('@/modules/tripDocs/mount')
    .then((m) => m.mountTripDocs({ root, sub, trip: shown, onChange: redrawToday }))
    .then((handle) => {
      if (stale(born)) { handle.dispose(); return; }
      docsHandle = handle;
      redrawToday();
    })
    .catch(() => undefined); // a chunk that did not load (offline, stale): tried again with the next load of the trip
}

/** The Today card's extras: the change queue's quick actions with the Documents entry added. */
function todayExtras(): TodayExtras | undefined {
  return docsHandle ? docsHandle.extras(queueHandle?.extras) : queueHandle?.extras;
}

// ---------------------------------------------------------------------------
// Teardown (the trip -> editor handoff)
// ---------------------------------------------------------------------------

/**
 * Stop the page without reloading the document. It cannot be paused: the editor uses the same element ids (`#map`,
 * `#main-content`) and this page reads its DOM with document.getElementById, so a hidden or detached trip view is not
 * workable. The DOM is left for the caller to remove. Idempotent; nothing starts again (a later trip page is a new
 * document).
 */
export function teardownTripPage(): void {
  if (gone) return;
  gone = true;
  life.abort();
  unwatchAuth?.();
  unwatchAuth = null;
  loadSeq++; // a load still in flight is dropped when it answers
  clearTimeout(slowTimer);
  clearTimeout(slowCopyTimer);
  trip = null; // redrawToday and the other late callbacks check it first
  setTripPaletteContext(null);
  destinations = [];
  stops = [];
  teardownMaps(); // maps, countdown, weather, feed and the day-filter observer
  stopToday?.();
  stopToday = null;
  queueHandle?.dispose();
  queueHandle = null;
  docsHandle?.dispose();
  docsHandle = null;
  printDoc?.destroy(); // its beforeprint and media listeners and the print document itself
  printDoc = null;
  void panelModule?.then((m) => { m.unmount(); }).catch(() => undefined);
  // What a later mountTripPage() must not inherit (the chunks themselves stay cached; their handles are gone above).
  queueMounting = null;
  panelMounted = Promise.resolve();
  currentSub = '';
  coverShown = null;
  showingOffline = false;
  shownIndex = null;
  todayModel = null;
  mode = 'owner';
  ref = {};
  clearView(tripView);
}

/**
 * Start the page again in a document that already ran it once and was torn down (editor -> trip handoff). The DOM
 * must be the trip page's shell. Starting twice without a teardown in between does nothing.
 */
let pageStarted = false;

export function mountTripPage(): void {
  if (pageStarted && !gone) return;
  gone = false;
  epoch += 1;
  life = new AbortController();
  init();
}

const tripView: AppView = { name: 'trip', teardown: teardownTripPage };

// ---------------------------------------------------------------------------
// Main init
// ---------------------------------------------------------------------------

function init(): void {
  if (gone) return;
  pageStarted = true;
  registerView(tripView);
  initI18n();
  printDoc = mountPrintDoc(() => trip);
  initTheme();
  mountCommandPalette();
  initOfflineBanner();
  installGlobalErrorHandler();
  loadWidgetStyles();
  foldAll(document.getElementById('trip-card') ?? document);

  const lifeOpt = { signal: life.signal } as const;
  window.addEventListener('theme-changed', () => {
    if (cityTileLayer && mapKit) {
      cityTileLayer = mapKit.baseMap.switchBaseMapTheme(cityTileLayer);
      window.currentTileLayer = cityTileLayer;
    }
  }, lifeOpt);
  window.addEventListener('popstate', () => { showFromLocation(false); }, lifeOpt);
  byId('trip-card')?.addEventListener('click', onCardClick);
  byId('trip-slow-retry')?.addEventListener('click', () => { void loadTrip(true); });
  if (offlineTripOn) {
    captureInstallPrompt(); // keep the browser's install event for after the trip is saved; nothing is offered on load
    byId('offline-trip-save')?.addEventListener('click', () => {
      void panelMounted.then(loadPanel).then((m) => m.onSave()).catch(savePanelProblem);
    });
    // Back online: a map drawn without tiles is drawn again with them.
    window.addEventListener('online', () => {
      if (trip && document.querySelector('.offline-map-note')) showFromLocation(false);
    }, lifeOpt);
  }

  const loc = parseTripLocation(window.location.search);
  ref = { tripId: loc.tripId, slug: loc.slug };

  // Public slug mode: skip auth entirely, load via slug directly.
  if (loc.slug) {
    mode = 'public';
    void loadTrip();
    document.body.classList.add('ready');
    return;
  }

  // Owner view needs auth. Bounded: 'unavailable' after a few seconds at most, and a late
  // answer (or Retry) still lands here exactly once. A login callback lands on this registered
  // page WITHOUT its query and auth restores it in place (history.replaceState, no reload)
  // before answering, so the trip is read from the address when the answer arrives.
  mode = 'owner';
  if (isInDocHandoffEnabled()) {
    // Opening the editor (and coming back) swaps the page inside this document: no second session check
    // (modules/appRouter.ts). Installed once per document; it outlives this page's teardown on purpose.
    void import('@/modules/handoffInstall').then((m) => { m.installHandoff(); });
  }
  showAuthPending();
  let started = false;
  // No connection at all: nothing the sign-in check or the server could add, so the stored copy is shown at once instead
  // of after the check gives up (the same copy the `unavailable` branch below would find, a second or two later).
  if (offlineTripOn && navigator.onLine === false) {
    const offlineId = parseTripLocation(window.location.search).tripId;
    if (offlineId) {
      void bestCopy('', offlineId).then((copy) => {
        if (!copy || started || trip) return;
        hideAuthPending();
        return showSavedCopy(copy);
      });
    }
  }
  const noTrip = () => showError({ title: t('tripPage.noTrip.title'), message: t('tripPage.noTrip.message'), retryable: false });
  unwatchAuth = watchAuth({
    authenticated: () => {
      hideAuthPending();
      clearAuthUnavailableState();
      if (started) return;
      started = true;
      ref = { tripId: parseTripLocation(window.location.search).tripId, slug: undefined };
      if (!ref.tripId) return noTrip();
      void loadTrip();
    },
    anonymous: () => {
      hideAuthPending();
      clearAuthUnavailableState();
      if (started) return;
      if (!parseTripLocation(window.location.search).tripId) return noTrip();
      showError(
        { title: t('tripPage.signInToSee'), message: t('tripPage.noAccess'), retryable: false },
        { signedOut: true },
      );
      showSignUpNotice(takeSignUpOutcome(false));
    },
    unavailable: () => {
      if (started) return;
      // Cannot tell who is signed in (offline, check failed): the copy saved by the last
      // signed-in load of this trip is still better than a dead end. It is wiped on sign-out.
      const tripId = parseTripLocation(window.location.search).tripId;
      if (!tripId) return showAuthUnavailableState();
      void bestCopy('', tripId).then((copy) => {
        if (started || (trip && showingOffline)) return; // already answered (a copy is on screen)
        if (copy) {
          hideAuthPending();
          return showSavedCopy(copy);
        }
        showAuthUnavailableState();
      });
    },
  });
  document.body.classList.add('ready');
}

// Started by hand (mountTripPage) when the editor hands the document back (modules/appRouter.ts).
if (!isEntryStartDeferred()) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}
