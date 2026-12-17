import '@/modules/formNormalizationInit';
/**
 * Dashboard Page
 *
 * Loads and renders the authenticated user's trips.
 * Unauthenticated users see a demo mode with the Japan 2026 trip.
 */

import '@/i18n/areas/dashboard';
import '@/i18n/areas/trips';
import type { SheetHandle } from '@/modules/sheet';
import '@/styles/core.css';
import '@/styles/auth-ui.css';
import '@/styles/print.css';
import '@/styles/trip-view.css';
import '@/styles/dashboard.css';
import '@/components/Navbar';
import '@/components/SearchBar';

import { initTheme } from '@/modules/theme';
import { mountCommandPalette } from '@/modules/commandPalette/launcher';
import { initOfflineBanner } from '@/modules/offlineBanner';
import { getUserInfo, getTokenParsed, login, getToken, keycloak, loginRedirectUri } from '@/auth/keycloak';
import {
  watchAuth,
  showAuthPending,
  hideAuthPending,
  showAuthUnavailableState,
  clearAuthUnavailableState,
  showSignUpNotice,
  focusSessionEndedNotice,
} from '@/auth/authStatusUI';
import { registrationEnabled, takeSignUpOutcome, wireSignUpButton } from '@/auth/registration';
import { showEmailVerification } from '@/auth/verifyEmail';
import { getMyTrips, getMe, updateMe, apiUrl, ApiError } from '@/api/client';
import { t, tNodes, plural, formatDay, initI18n, applyLocaleClaim } from '@/i18n';
import type { ApiTrip, ApiUser } from '@/types';
import { showToast, installGlobalErrorHandler } from '@/modules/toast';
import { setStyle } from '@/modules/dom';
import { classifyFailure, failureText, focusFailure } from '@/modules/failure';
import { takeTripDeletedNotice } from '@/modules/tripDeletedNotice';
import { registerView, clearView, isEntryStartDeferred, goInDocument, type AppView } from '@/modules/appViews';
import { isInDocHandoffEnabled } from '@/modules/handoffFlag';
import { enhanceOtpInput, normalizeOtp, type OtpInputHandle } from '@/modules/otpInput';
import { validateTripForm, mapServerIssues } from '@/pages/trip-edit/model';
import { quotaText } from '@/modules/serverIssues';
import { daysBetween, toIsoDate } from '@/modules/dates';
import { sortDestinationsChronologically } from '@/modules/destinationOrder';
import { cleanPersonName } from '@/modules/personName';
import { isTodayEnabled } from '@/modules/todayFlag';
import { isOptimisticCreateEnabled } from '@/modules/optimisticCreateFlag';
import { isDestFirstEnabled } from '@/modules/destFirstFlag';
import { stashPendingTrip, firstStopBody, stashFailedFirstStop, stopErrorOf, type PendingDestination } from '@/modules/pendingTrip';
import { tripCache } from '@/modules/tripCache';
import { isCollabVisibleEnabled } from '@/modules/collabVisibleFlag';
import { rememberTodayRoom } from '@/modules/todayRoom';
import { captureJoinToken, takePendingJoin } from '@/modules/inviteJoinToken';
import type { FieldErrors, TripFormField, TripFormInput } from '@/pages/trip-edit/model';
import {
  renderEmptyState,
  renderNoOwnTrips,
  renderAccountConflict,
  renderLoadError,
  renderSkeletonCards,
  renderTripGroups,
  showSlowNotice,
} from '@/pages/tripCards';

// ---------------------------------------------------------------------------
// F8 — Today widget
// ---------------------------------------------------------------------------

/**
 * Renders a "What's happening today" widget (active trip) or a departure
 * countdown (next upcoming trip) above the trips grid.
 */
// Exported for dashboard-es.test.ts.
export function renderTodayWidget(trips: ApiTrip[], onManage?: (trip: ApiTrip, opener: HTMLElement) => void): ApiTrip | null {
  const el = document.getElementById('today-widget');
  if (!el) return null;

  const today = toIsoDate(new Date()); // local calendar day, YYYY-MM-DD (BIZ-11)

  // 1. Look for an active trip (start_date <= today <= end_date)
  const active = trips.find(
    (trip) => trip.start_date && trip.end_date && trip.start_date <= today && today <= trip.end_date,
  );

  if (active) {
    // Find which route stop is active today
    // Same order as the trip page's stops (destIndex is a position in it).
    const stops = sortDestinationsChronologically(active.route ?? []);
    const currentIndex = stops.findIndex(
      (s) => s.start_date && s.end_date && s.start_date <= today && today <= s.end_date,
    );
    const currentStop = currentIndex >= 0 ? stops[currentIndex] : undefined;
    const cityName = currentStop?.city_name ?? null;
    const line = document.createElement('p');
    line.className = 'today-widget-line';
    if (cityName) {
      const strong = document.createElement('strong');
      strong.textContent = cityName;
      line.append(...tNodes('today.currentlyIn', { city: strong }));
    } else {
      line.textContent = t('today.tripInProgress');
    }
    el.replaceChildren(
      todaySection(
        'today.inProgress',
        t('today.activeTitle', { name: active.name }),
        line,
        'today.open',
        // WP-09: straight to today's city and day (the trip page opens it with the day chip active); the plain
        // overview link when today falls in no stop or the feature is off.
        isTodayEnabled() && currentIndex >= 0 ? todayHref(active.id, currentIndex, today) : tripHref(active.id),
        'btn-primary',
        tripSecondaryActions(active, onManage),
      ),
    );
    el.removeAttribute('hidden');
    rememberTodayRoom(true);
    return active; // the list below leaves this trip's card out: the banner is its one place (no duplicate)
  }

  // 2. No active trip: find the next upcoming trip (soonest start_date > today)
  const upcoming = trips
    .filter((trip) => trip.start_date && trip.start_date > today)
    .sort((a, b) => (a.start_date! < b.start_date! ? -1 : 1))[0] ?? null;

  if (upcoming && upcoming.start_date) {
    const daysUntil = daysBetween(today, upcoming.start_date) ?? 0;
    const countdown = document.createElement('strong');
    countdown.textContent = plural('common.days', daysUntil);
    const line = document.createElement('p');
    line.className = 'today-widget-line';
    line.append(
      ...tNodes('today.departing', {
        countdown,
        date: formatDay(upcoming.start_date, { day: 'numeric', month: 'short', year: 'numeric' }),
      }),
    );
    el.replaceChildren(
      todaySection('today.upcoming', t('today.nextTrip', { name: upcoming.name }), line, 'today.view', tripHref(upcoming.id), 'btn-secondary', tripSecondaryActions(upcoming, onManage)),
    );
    el.removeAttribute('hidden');
    rememberTodayRoom(true);
    return upcoming; // like the active trip: the banner is its one place, its card is left out of the list below
  }

  // 3. No active or upcoming trip: hide the widget (and the room dashboard.html holds for it, from the next visit on)
  el.setAttribute('hidden', '');
  el.replaceChildren();
  rememberTodayRoom(false);
  return null;
}

const tripHref = (tripId: string | number): string => `trip.html?tripId=${encodeURIComponent(String(tripId))}`;

/** trip.html opens stop `destIndex` with the chip of `day` (YYYY-MM-DD) active (tripDetail.ts, the search deep link). */
export function todayHref(tripId: string | number, destIndex: number, day: string): string {
  return `${tripHref(tripId)}&destIndex=${destIndex}&day=${encodeURIComponent(day)}`;
}

/**
 * The manifest shortcut "Hoy" opens dashboard.html?today=1: once the trips are in, the Today card is brought into
 * view and its link takes the focus, so the next tap opens today's day. Nothing happens without an active trip.
 */
export function focusTodayFromShortcut(search: string = window.location.search): void {
  if (!isTodayEnabled() || new URLSearchParams(search).get('today') !== '1') return;
  const widget = document.getElementById('today-widget');
  if (!widget || widget.hasAttribute('hidden')) return;
  const cta = widget.querySelector<HTMLElement>('.today-widget-cta');
  widget.scrollIntoView({ block: 'start' });
  cta?.focus({ preventScroll: true });
}

/** One card of the "today" widget: eyebrow, title, a line, and a link to the trip. */
function todaySection(
  eyebrow: 'today.inProgress' | 'today.upcoming',
  title: string,
  line: HTMLElement,
  cta: 'today.open' | 'today.view',
  href: string,
  ctaClass: 'btn-primary' | 'btn-secondary',
  extra: HTMLElement | null = null,
): HTMLElement {
  const section = document.createElement('section');
  section.className = 'today-widget';
  section.setAttribute('aria-labelledby', 'today-widget-title');
  const eyebrowEl = document.createElement('p');
  eyebrowEl.className = 'today-widget-eyebrow';
  eyebrowEl.textContent = t(eyebrow);
  const heading = document.createElement('h2');
  heading.className = 'today-widget-title';
  heading.id = 'today-widget-title';
  heading.textContent = title;
  const link = document.createElement('a');
  link.href = href;
  link.className = `btn ${ctaClass} today-widget-cta`;
  link.textContent = t(cta);
  if (extra) {
    // Same row as the main link, so the card keeps the height the static room in dashboard.html holds for it.
    const row = document.createElement('div');
    row.className = 'today-widget-actions';
    row.append(link, ...Array.from(extra.children));
    section.append(eyebrowEl, heading, line, row);
  } else {
    section.append(eyebrowEl, heading, line, link);
  }
  return section;
}

/**
 * The quiet actions a trip card has (Edit, and More when sharing is on), for the trip the banner stands in for:
 * leaving its card out of the list must not take them away.
 */
function tripSecondaryActions(trip: ApiTrip, onManage?: (trip: ApiTrip, opener: HTMLElement) => void): HTMLElement {
  const row = document.createElement('div');
  const edit = document.createElement('a');
  edit.className = 'trip-card-edit';
  edit.href = `trip-edit.html?tripId=${encodeURIComponent(String(trip.id))}`;
  edit.textContent = t('cards.edit');
  edit.setAttribute('aria-label', t('cards.editNamed', { name: trip.name }));
  row.appendChild(edit);
  if (onManage) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'trip-card-more';
    more.textContent = t('cards.more');
    more.setAttribute('aria-label', t('cards.moreNamed', { name: trip.name }));
    more.setAttribute('aria-haspopup', 'dialog');
    more.addEventListener('click', () => onManage(trip, more));
    row.appendChild(more);
  }
  return row;
}

// ---------------------------------------------------------------------------
// Trips list: loading, slow, empty, error, loaded
// ---------------------------------------------------------------------------

/**
 * After this long without an answer the list says so and offers "Try again" (the request keeps going). A normal first load
 * on production takes 2.8 to 3.7 s (cold connection, token, list), so the notice must wait well past that: a normal load
 * never reads like a failure (docs/design/ux-redesign-v4/03-new-user-walkthrough-2026-12-08.md, finding 1).
 */
export const SLOW_TRIPS_MS = 8000;

let tripsSeq = 0;
let tripsShown = false;
/**
 * Page lifetime in a document that goes on living (the in-document handoff, modules/appRouter.ts): `gone` from the
 * teardown until a restart, `epoch` counts the starts so an answer asked for by an earlier run is dropped even after a
 * restart. Same scheme as pages/tripDetail.ts.
 */
let gone = false;
let epoch = 0;
const stale = (born: number): boolean => gone || born !== epoch;
let life = new AbortController();
let unwatchAuth: (() => void) | null = null;
/** An invite link was opened (`?join=`, docs/design/INVITATIONS.md): join once signed in. */
let joinPending = false;
let stopNearViewport: (() => void) | null = null;
let loadingOpen = false;
let slowTimer: ReturnType<typeof setTimeout> | undefined;

function tripsGrid(): HTMLElement | null {
  return document.getElementById('trips-grid');
}

/**
 * Say what the list is doing in the page's single live region (D-12). The grid is not live, so a screen reader hears
 * one short sentence per phase ("Loading your trips", "3 trips loaded") and not every card of the list.
 */
function announceTrips(message: string): void {
  const region = document.getElementById('trips-status');
  if (region) region.textContent = message;
}

/**
 * Show the skeleton and arm the "taking longer" timer. Idempotent while a loading phase is
 * open (profile call + trips call share one 3s budget); `force` starts a fresh phase (Try again).
 */
function beginLoading(force = false): number {
  const grid = tripsGrid();
  if (!grid) return tripsSeq;
  if (loadingOpen && !force) return tripsSeq;
  loadingOpen = true;
  tripsShown = false;
  const seq = ++tripsSeq;
  clearTimeout(slowTimer);
  grid.removeAttribute('hidden');
  renderSkeletonCards(grid);
  announceTrips(t('cards.loading'));
  slowTimer = setTimeout(() => {
    // Before the session answered, "Try again" cannot re-ask the trips (there is no session to ask with): reload.
    if (tripsShown || seq !== tripsSeq) return;
    showSlowNotice(grid, () => { if (awaitingSession) window.location.reload(); else void loadTrips(true); });
    announceTrips(t('cards.slow'));
  }, SLOW_TRIPS_MS);
  return seq;
}

function endLoading(): void {
  loadingOpen = false;
  clearTimeout(slowTimer);
  document.getElementById('trips-slow')?.remove();
}

/** True from the page start until the session check answers "signed in": Try again then reloads (nothing to re-ask yet). */
let awaitingSession = false;

/** Drop the static room held for the "Upcoming" card (dashboard.html) when no trips will be drawn: signed out, error. */
function releaseTodayRoom(): void {
  const widget = document.getElementById('today-widget');
  if (!widget) return;
  widget.setAttribute('hidden', '');
  widget.replaceChildren();
}

/**
 * `othersContent`: the person has invitations, ownership offers or shared trips (V4-01). With no trips of their own,
 * "Plan your first trip" is then one quiet line, and the "Shared with me" section (invitations first) moves above it.
 */
function showTripsLoaded(trips: ApiTrip[], othersContent = false): void {
  const grid = tripsGrid();
  if (!grid) return;
  endLoading();
  tripsShown = true;
  grid.removeAttribute('aria-busy');
  // One create action on an empty list: the one inside the empty state, not a second one in the header.
  document.getElementById('new-trip-btn')?.toggleAttribute('hidden', trips.length === 0);
  const onManage = isCollabVisibleEnabled() ? openTripActions : undefined;
  const banner = renderTodayWidget(trips, onManage);
  focusTodayFromShortcut();
  if (trips.length === 0 && othersContent) {
    renderNoOwnTrips(grid, openCreateForm);
    const shared = document.getElementById('shared-section');
    if (shared) grid.before(shared);
  } else if (trips.length === 0) renderEmptyState(grid, openCreateForm);
  else renderTripGroups(grid, trips, new Date(), { ...(onManage ? { onManage } : {}), omitTripId: banner?.id ?? null });
  announceTrips(trips.length === 0 && !othersContent ? t('cards.empty.title') : trips.length === 0 ? t('cards.noOwn') : plural('cards.loaded', trips.length));
}

/** Set when "Shared with me" was already loaded for the empty-list decision: the scroll trigger then has nothing to do. */
let sharedLoaded = false;

/** Loads "Shared with me" now (not when scrolled near) and says whether it has anything. Never throws. */
async function sharedContent(): Promise<boolean> {
  try {
    const m = await import('./sharedTrips');
    sharedLoaded = true;
    return await m.loadShared();
  } catch {
    return false;
  }
}

/**
 * Fetch and show the user's trips. Never leaves the user on a blank or endless loading list:
 * skeleton cards at once, a "taking longer" notice with Try again after SLOW_TRIPS_MS, and a
 * persistent error with Try again if the request fails. A late answer still replaces the notice.
 */
// The trips request started together with the profile one (loadAuthenticated): they do not depend on each other,
// and waiting for the profile first put its round trip (~0.8 s on production) in front of the list.
let prefetchedTrips: Promise<ApiTrip[]> | null = null;

const VERIFIED_HINT_PREFIX = 'travelmap.verified.';
function hasVerifiedHint(userKey: string): boolean {
  try { return window.localStorage.getItem(VERIFIED_HINT_PREFIX + userKey) === '1'; } catch { return false; }
}
function forgetVerified(userKey: string): void {
  try { window.localStorage.removeItem(VERIFIED_HINT_PREFIX + userKey); } catch { /* a hint only */ }
}
function rememberVerified(userKey: string): void {
  try { window.localStorage.setItem(VERIFIED_HINT_PREFIX + userKey, '1'); } catch { /* a hint only */ }
}

/** True while the cards on screen are the copy kept on this device and the server has not answered yet. */
let paintedFromCache = false;

/**
 * Paint the owner's last list at once and let the request refresh it behind. Only this signed-in owner's copy (tripCache
 * keys it by subject and wipes it on sign-out, session end and user switch); an empty copy is not painted (the empty state
 * must come from the server, not flash from a stale answer).
 */
function paintCachedTrips(seq: number): void {
  const sub = getUserInfo()?.id;
  if (!sub) return;
  void tripCache().loadList(sub).then((rec) => {
    if (!rec || rec.trips.length === 0 || tripsShown || seq !== tripsSeq) return;
    showTripsLoaded(rec.trips);
    paintedFromCache = true;
  }).catch(() => undefined);
}

/**
 * B-02 / UX-07 (round 4): the last known list paints as soon as the session is known, not after the profile answers
 * (that round trip sat in front of the cards: LCP of about 3 s on a mid phone). loadTrips() then keeps those cards and
 * replaces them when the server answers, with no skeleton in between.
 */
export function paintLastKnownTrips(): void {
  paintCachedTrips(beginLoading());
}

function rememberTrips(trips: ApiTrip[]): void {
  const sub = getUserInfo()?.id;
  if (sub) void tripCache().saveList(sub, trips);
}

export async function loadTrips(retry = false): Promise<void> {
  const grid = tripsGrid();
  if (!grid) return;
  awaitingSession = false; // only a signed-in session loads the trips
  // Cards painted from this device a moment ago (paintLastKnownTrips) stay up while the request runs: no skeleton flash.
  const keepCached = !retry && paintedFromCache && tripsShown;
  if (!keepCached) paintedFromCache = false;
  const seq = keepCached ? tripsSeq : beginLoading(retry);
  const born = epoch;
  if (!retry && !keepCached) paintCachedTrips(seq);
  try {
    const early = retry ? null : prefetchedTrips;
    prefetchedTrips = null;
    const trips = await (early ?? getMyTrips());
    if (stale(born)) return; // torn down
    if (tripsShown && !paintedFromCache) return; // another attempt already answered
    paintedFromCache = false;
    rememberTrips(trips);
    // With no trips of their own the person may still have invitations: ask before choosing between the two empty
    // states, so the big "Plan your first trip" panel never flashes and then gets replaced. The skeleton stays meanwhile.
    const othersContent = trips.length === 0 ? await sharedContent() : false;
    if (stale(born) || seq !== tripsSeq) return;
    showTripsLoaded(trips, othersContent);
    // Extend search index with the user's trips
    // Search code is not needed to show the cards: it joins the page after them.
    void import('@/modules/search')
      .then((m) => trips.forEach((trip) => m.extendSearchIndexWithApiTrip(trip)))
      .catch(() => {});
  } catch (err) {
    if (stale(born) || seq !== tripsSeq) return; // torn down, or superseded by a retry
    if (tripsShown) {
      // The copy from this device is on screen: keep it, and say the refresh did not happen (no error card over real cards).
      if (paintedFromCache) { paintedFromCache = false; showToast(t('common.network'), 'error'); }
      return;
    }
    endLoading();
    announceTrips(''); // the error card below is role="alert" and says what happened
    releaseTodayRoom();
    if (err instanceof ApiError && err.status === 409 && err.code === 'email_conflict') {
      renderAccountConflict(grid); // F1: no retry can fix it, and "check your connection" would be a lie
      return;
    }
    const failure = classifyFailure(err);
    // An expired session is the one notice's to say (client.ts raised it and the page is a guest's now): no list
    // error beside it that blames the connection (D-06).
    if (failure.kind === 'session') return;
    const box = renderLoadError(grid, () => { void loadTrips(true); }, failure);
    // "Try again" was pressed and its button went with the skeleton: the focus returns to the new one (D-03).
    if (retry) focusFailure(box);
  }
}

// ---------------------------------------------------------------------------
// Card actions (WP-16): Share, Duplicate, Delete, from the "More" button of a card
// ---------------------------------------------------------------------------

/** Fetch the list again after an action and redraw it in place (no skeleton, no "taking longer": the old cards stay if it fails). */
async function refreshTrips(): Promise<void> {
  const born = epoch;
  try {
    const trips = await getMyTrips();
    if (stale(born)) return;
    rememberTrips(trips);
    showTripsLoaded(trips);
  } catch {
    /* the cards on screen stay; the next visit loads them */
  }
}

/**
 * The sheet behind "More" and what it opens (modules/tripActions.ts, its own lazy chunk: the first load does not carry
 * it). `onChanged` runs after something changed on the server, so the card list is redrawn from the answer, never patched.
 */
function openTripActions(trip: ApiTrip, opener: HTMLElement): void {
  void import('@/modules/tripActions').then(
    ({ openTripActions: open }) => {
      open({
        trip,
        opener,
        onChanged: (change) => {
          void refreshTrips().then(() => {
            if (change.kind === 'deleted') {
              announceTrips(t('tripDeleted.named', { name: change.name }));
              showToast(t('tripDeleted.named', { name: change.name }), 'success');
              const heading = document.getElementById('dashboard-greeting');
              heading?.setAttribute('tabindex', '-1');
              heading?.focus();
            } else if (change.kind === 'duplicated') {
              announceTrips(t('dup.announce', { copy: change.name }));
            }
          });
        },
      });
    },
    () => { showToast(t('common.network'), 'error'); },
  );
}

function renderUserGreeting(user: ApiUser | null): void {
  const greeting = document.getElementById('dashboard-greeting');
  if (!greeting) return;
  const name = cleanPersonName(user?.name ?? getUserInfo()?.name) || null;
  greeting.textContent = name ? t('dashboard.greeting', { name: name.split(' ')[0] ?? name }) : t('dashboard.title');
  if (name) greeting.title = name;
  else greeting.removeAttribute('title');
}

// ---------------------------------------------------------------------------
// Create-trip form
// ---------------------------------------------------------------------------

/**
 * The form lives in dashboard.html (`#create-trip-content`, hidden). Opening moves it into a Sheet (loaded on first use,
 * so the page's first load does not carry the dialog code) and closing moves it back: the ids, the listeners and the
 * translations stay where they were. The Sheet's <dialog> takes the id `create-trip-overlay` while it is open.
 */
let createSheet: SheetHandle | null = null;
let createOpening = false;
type DestinationModule = typeof import('@/pages/createTripDestination');
/** REF-03: the "Where are you going?" field and its module, once its chunk loaded (switch on); null: the name-first form. */
let destStep: { field: import('@/pages/createTripDestination').DestinationField; mod: DestinationModule } | null = null;

/**
 * REF-03, switch on: show "Where are you going?" above the name and make the name optional (it is filled in from the place).
 * Left as it was (the name-first form) when the switch is off or the field's chunk could not load.
 */
function mountDestinationStep(holder: HTMLElement, mod: DestinationModule | null): void {
  if (!mod || destStep) return;
  const group = holder.querySelector<HTMLElement>('#trip-dest-group');
  const input = holder.querySelector<HTMLInputElement>('#trip-dest');
  const list = holder.querySelector<HTMLElement>('#trip-dest-list');
  const status = holder.querySelector<HTMLElement>('#trip-dest-status');
  const error = holder.querySelector<HTMLElement>('#trip-dest-error');
  const nameInput = holder.querySelector<HTMLInputElement>('#trip-name');
  const startInput = holder.querySelector<HTMLInputElement>('#trip-start');
  if (!group || !input || !list || !status || !error || !nameInput || !startInput) return;
  const popular = holder.querySelector<HTMLElement>('#trip-dest-popular') ?? undefined;
  destStep = { field: mod.mountDestinationField({ input, list, status, error, nameInput, startInput, popular }), mod };
  group.hidden = false;
  nameInput.required = false;
  const label = holder.querySelector<HTMLElement>('label[for="trip-name"]');
  if (label) { label.dataset['i18n'] = 'createDest.name'; label.textContent = t('createDest.name'); }
}

/**
 * N-03 (docs/design/ux-ronda-4/heuristica-wcag22.md): the description is optional and not used to create the trip, so while it is
 * empty it folds behind a text link; one tap opens it with the focus in it. `open` unfolds it (a description error must be seen).
 */
function foldDescription(holder: ParentNode, open = false): void {
  const group = holder.querySelector<HTMLElement>('#trip-description-group');
  const add = holder.querySelector<HTMLButtonElement>('#trip-description-add');
  const area = holder.querySelector<HTMLTextAreaElement>('#trip-description');
  if (!group || !add || !area) return;
  const fold = !open && area.value.trim() === '';
  group.hidden = fold;
  add.hidden = !fold;
  add.setAttribute('aria-expanded', String(!fold));
  if (add.dataset['wired'] === undefined) {
    add.dataset['wired'] = '';
    // The fields move into the sheet while it is open: act on these elements, not on a lookup in `holder`.
    add.addEventListener('click', () => {
      group.hidden = false;
      add.hidden = true;
      add.setAttribute('aria-expanded', 'true');
      area.focus();
    });
  }
}

function openCreateForm(): void {
  const holder = document.getElementById('create-trip-content');
  if (!holder || createSheet || createOpening) return;
  createOpening = true;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // The date shortcuts load with the dialog (their own chunk); if that chunk cannot load the dates still work by hand.
  const shortcuts = import('@/modules/dateShortcuts').catch(() => null);
  // REF-03: so does the destination field; if it cannot load, the dialog is the name-first form.
  const destination = isDestFirstEnabled() ? import('@/pages/createTripDestination').catch(() => null) : Promise.resolve(null);
  void Promise.all([import('@/modules/sheet'), shortcuts, destination]).then(
    ([{ openSheet }, quick, dest]) => {
      createOpening = false;
      if (createSheet) return;
      const host = holder.querySelector('#trip-quick-dates');
      const start = holder.querySelector<HTMLInputElement>('#trip-start');
      const end = holder.querySelector<HTMLInputElement>('#trip-end');
      const panel = holder.querySelector<HTMLElement>('#trip-date-fields');
      if (quick && host && start && end && panel && !host.hasChildNodes()) host.append(quick.dateShortcuts({ start, end, panel }));
      // Without the shortcuts chunk the native fields are the only way in: show them.
      else if (panel) panel.hidden = false;
      mountDestinationStep(holder, dest);
      foldDescription(holder);
      const content = document.createElement('div');
      content.append(...Array.from(holder.childNodes));
      createSheet = openSheet({
        title: t('create.title'),
        body: content,
        role: 'dialog',
        initialFocus: () => document.getElementById(destStep ? 'trip-dest' : 'trip-name'),
        opener,
        canClose: () => !creatingTrip,
        onClose: () => {
          holder.append(...Array.from(content.childNodes));
          createSheet = null;
        },
      });
      createSheet.element.id = 'create-trip-overlay';
    },
    () => { createOpening = false; },
  );
}

function closeCreateForm(): void {
  if (creatingTrip) return;
  createSheet?.close();
}

/** True from the first submit until it fails (on success we stay locked while navigating). */
let creatingTrip = false;

/** Form control id and error element id for each field of the create-trip form, in page order. */
const CREATE_FIELDS: ReadonlyArray<{ field: Exclude<TripFormField, 'cover'>; input: string; error: string }> = [
  { field: 'name', input: 'trip-name', error: 'trip-name-error' },
  { field: 'start_date', input: 'trip-start', error: 'trip-start-error' },
  { field: 'end_date', input: 'trip-end', error: 'trip-end-error' },
  { field: 'description', input: 'trip-description', error: 'trip-description-error' },
];

/** Show (or clear with null) one field's inline error and its aria-invalid state. */
function setFieldError(input: string, error: string, message: string | null | undefined): void {
  const control = document.getElementById(input);
  const el = document.getElementById(error);
  if (el) { el.textContent = message ?? ''; if (message) el.removeAttribute('hidden'); else el.setAttribute('hidden', ''); }
  if (control) { if (message) control.setAttribute('aria-invalid', 'true'); else control.removeAttribute('aria-invalid'); }
}

function setFormError(message: string | null): void {
  const el = document.getElementById('create-trip-error');
  if (!el) return;
  el.textContent = message ?? '';
  if (message) el.removeAttribute('hidden'); else el.setAttribute('hidden', '');
  // The shortcuts make the dialog taller than a phone: bring the sentence above the fixed Create row (WP-07).
  if (message) el.scrollIntoView?.({ block: 'nearest' });
}

/**
 * Show `errors` on their fields, clear the rest, focus the first invalid control (unless `focus` is false: a field above them,
 * the destination, takes it). Returns true if any.
 */
function showFieldErrors(errors: FieldErrors<TripFormField>, focus = true): boolean {
  let first: HTMLElement | null = null;
  for (const f of CREATE_FIELDS) {
    const message = errors[f.field];
    setFieldError(f.input, f.error, message);
    if (message && !first) first = document.getElementById(f.input);
  }
  if (first?.id === 'trip-description') { const form = first.closest('form'); if (form) foldDescription(form, true); }
  // A date error sits in the folded date fields: open them before the focus goes there.
  if (first?.id === 'trip-start' || first?.id === 'trip-end') document.querySelector('.qd')?.dispatchEvent(new Event('qd-open'));
  if (focus) first?.focus();
  return first !== null;
}

function readCreateForm(form: HTMLFormElement): TripFormInput {
  const data = Object.fromEntries(new FormData(form));
  const str = (k: string): string => (typeof data[k] === 'string' ? (data[k] as string) : '');
  return { name: str('name'), description: str('description'), start_date: str('start_date'), end_date: str('end_date'), cover: '' };
}

/**
 * Check the form as the API would, plus the destination step (REF-03, switch on): a place chosen from the list gives the name when
 * none was typed; with no place, a name is still enough (a trip that is not about one place); text typed but no place chosen asks
 * for a choice. Shows every error and focuses the first in page order (the destination is first). Null: something to fix.
 */
function checkCreateForm(form: HTMLFormElement): { payload: ReturnType<typeof validateTripForm>['payload']; destination: PendingDestination | null } | null {
  const input = readCreateForm(form);
  const step = destStep;
  const place = step?.field.chosen() ?? null;
  let checked = validateTripForm(input);
  if (step && place && checked.payload.name === '') {
    checked = validateTripForm({ ...input, name: step.mod.tripNameFor(place.name, checked.payload.start_date) });
  }
  const { errors, payload } = checked;
  let destError: string | null = null;
  if (step && !place) {
    if (step.field.text() !== '') destError = t('createDest.pickFromList');
    else if (payload.name === '') { destError = t('createDest.required'); delete errors.name; }
  }
  step?.field.setError(destError);
  const invalid = showFieldErrors(errors, destError === null);
  if (destError) step?.field.focus();
  if (destError || invalid) return null;
  return { payload, destination: step && place ? step.mod.toPendingDestination(place) : null };
}

/**
 * What the person sees for a failed create (validation 422 maps onto the fields it names; every other failure says
 * the shared sentence of its kind, WP-03). Returns true when the focus should go back to the Create button.
 */
function showCreateFailure(err: unknown): boolean {
  const e = err as { status?: number; issues?: Array<{ path: string; message: string }> } | null;
  // SV-03: a trip that is full is not a field to fix (its issues are empty) and Create again cannot help.
  const quota = quotaText(err);
  if (quota) { setFormError(quota); return false; }
  if (e?.status === 422) {
    const mapped = mapServerIssues(e.issues);
    if (!showFieldErrors(mapped)) setFormError(t('create.checkFields'));
    return false;
  }
  const failure = classifyFailure(err);
  if (failure.kind === 'session') {
    // The session notice (client.ts) is the one message and sits in this sheet, Sign in inside: the focus goes there.
    focusSessionEndedNotice();
    return false;
  }
  // The typed values stay in the fields; saying so answers "did I lose it?" and the button below is the retry.
  setFormError(`${failureText(failure)} ${t('failure.kept')}`);
  return true;
}

// Exported for dashboard-create-trip.test.ts.
export async function handleCreateTrip(e: Event): Promise<void> {
  e.preventDefault();
  // Guard synchronously, before any await: a double click / Enter repeat fires two submit
  // events in the same tick, and the old code awaited a dynamic import before disabling the
  // button, so both submits reached the API and created two trips.
  if (creatingTrip) return;

  const form = e.target as HTMLFormElement;
  // The same rules the API applies (validateTripForm mirrors CreateTripSchema), so a form that
  // passes here is never answered with a 422. Typed values stay in the fields on failure.
  setFormError(null);
  const checked = checkCreateForm(form);
  if (!checked) return;
  const { payload, destination } = checked;

  creatingTrip = true;
  // Optimistic (V4-05): hand the values to the editor and go there now; it creates the trip and shows a retry if that fails.
  // With the in-document handoff on (off by default) the trip is created first and the editor opens in this same document instead.
  if (!isInDocHandoffEnabled() && isOptimisticCreateEnabled() && stashPendingTrip({ name: payload.name, description: payload.description ?? null, start_date: payload.start_date ?? null, end_date: payload.end_date ?? null, destination })) {
    window.location.href = 'trip-edit.html?pending=1';
    return;
  }
  const submitBtn = form.querySelector<HTMLButtonElement>('[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  form.setAttribute('aria-busy', 'true');

  try {
    const { createTrip } = await import('@/api/client');
    const newTrip = await createTrip({
      name: payload.name,
      description: payload.description,
      start_date: payload.start_date,
      end_date: payload.end_date,
      is_public: false,
    });
    let editor = `trip-edit.html?tripId=${newTrip.id}`;
    // REF-03: the chosen place becomes the first stop and the editor opens on it. The trip exists already, so a failure here is
    // not a failed create (Try again would make a second trip): the editor opens on the route and says the stop was not added,
    // why, and offers to add it again with the same request and key (UX-03, modules/firstStopNotice.ts).
    if (destination) {
      const { createDestination } = await import('@/api/client');
      const { newIdempotencyKey } = await import('@/api/idempotencyKey');
      const body = firstStopBody(destination, payload);
      const key = newIdempotencyKey();
      const stop = await createDestination(String(newTrip.id), body, { idempotencyKey: key }).catch((err: unknown) => {
        stashFailedFirstStop({ tripId: String(newTrip.id), body, key, error: stopErrorOf(err) });
        return null;
      });
      if (stop) editor += `#city/${encodeURIComponent(String(stop.id))}`;
    }
    // The trip exists now: nothing is half done, so the dialog being open does not keep the document from being handed over.
    if (!goInDocument(editor, { skipSettle: true })) window.location.href = editor;
  } catch (err) {
    const retryHere = showCreateFailure(err);
    creatingTrip = false;
    if (submitBtn) submitBtn.disabled = false;
    form.removeAttribute('aria-busy');
    // The button that was pressed was disabled while the request ran, so the focus fell to the page (D-03): back to it.
    if (retryHere) submitBtn?.focus();
  }
}

/** Typing in a field clears its own error; the end date cannot be picked before the start. */
function wireCreateFormFeedback(form: HTMLElement): void {
  form.addEventListener('input', (ev) => {
    const target = ev.target as HTMLElement | null;
    const f = CREATE_FIELDS.find((x) => x.input === target?.id);
    if (f) setFieldError(f.input, f.error, null);
    if (target?.id === 'trip-start' || target?.id === 'trip-end') {
      const start = document.getElementById('trip-start') as HTMLInputElement | null;
      const end = document.getElementById('trip-end') as HTMLInputElement | null;
      if (start && end) { end.min = start.value; start.max = end.value; }
    }
    setFormError(null);
  });
}

// ---------------------------------------------------------------------------
// Auth buttons
// ---------------------------------------------------------------------------

/** Signed out (Keycloak answered): show the "please sign in" prompt. */
function showLoginPrompt(): void {
  const loginPrompt = document.getElementById('dashboard-login-prompt');
  const tripsGrid = document.getElementById('trips-grid');
  const newTripBtn = document.getElementById('new-trip-btn');
  const promptLoginBtn = document.getElementById('auth-login-prompt-btn');

  loginPrompt?.removeAttribute('hidden');
  endLoading();
  releaseTodayRoom();
  if (tripsGrid) {
    tripsGrid.innerHTML = '';
    tripsGrid.setAttribute('hidden', '');
  }
  announceTrips('');
  newTripBtn?.setAttribute('hidden', '');
  if (joinPending) showJoinNote(loginPrompt);
  if (promptLoginBtn && !promptLoginBtn.dataset['wired']) {
    promptLoginBtn.dataset['wired'] = '1';
    promptLoginBtn.addEventListener('click', () => login(window.location.href));
  }
  const promptSignupBtn = document.getElementById('auth-signup-prompt-btn');
  if (registrationEnabled()) {
    wireSignUpButton(promptSignupBtn, () => showSignUpNotice('unavailable'));
  } else {
    promptSignupBtn?.setAttribute('hidden', '');
  }
}

/**
 * Signed out with an invite link pending: one line over the prompt says why to sign in. Sign in and sign up both come back
 * to this page in the same tab, where the token waits in sessionStorage (modules/inviteJoinToken.ts).
 */
function showJoinNote(prompt: HTMLElement | null): void {
  if (!prompt || document.getElementById('join-invite-note')) return;
  const note = document.createElement('p');
  note.id = 'join-invite-note';
  note.className = 'login-prompt-invite';
  prompt.prepend(note);
  void import('@/modules/inviteJoin').then((m) => { note.textContent = m.signedOutJoinText(); }).catch(() => note.remove());
}

/** Signed in with an invite link pending: join, then open the trip. Resolves true when the page is being left. */
async function joinPendingInvite(born: number): Promise<boolean> {
  if (!joinPending) return false;
  joinPending = false;
  document.getElementById('join-invite-note')?.remove();
  const token = takePendingJoin();
  if (!token) return false;
  const m = await import('@/modules/inviteJoin');
  if (stale(born)) return true;
  return m.runJoin(token, {
    say: (text, kind) => showToast(text, kind),
    open: (tripId) => window.location.assign(tripHref(tripId)),
  });
}

/** The session ended mid-use: take the account's content away and leave the page to the session notice. */
function clearSessionState(): void {
  const grid = document.getElementById('trips-grid');
  if (grid) {
    grid.innerHTML = '';
    grid.setAttribute('hidden', '');
  }
  document.getElementById('new-trip-btn')?.setAttribute('hidden', '');
  const widget = document.getElementById('today-widget');
  widget?.setAttribute('hidden', '');
  widget?.replaceChildren();
}

// ---------------------------------------------------------------------------
// OTP banner + modal (PASS-05, PASS-07)
// ---------------------------------------------------------------------------

let webauthnCapable = false;
let otpHandle: OtpInputHandle | null = null;
let verifyingOtp = false;

/**
 * The OTP dialog's parts are built once and parked in a hidden holder; opening moves them into a Sheet (loaded on
 * first use) and closing moves them back, so the ids and the resend countdown survive between opens.
 */
let otpSheet: SheetHandle | null = null;
let otpOpening = false;
let otpContent: HTMLElement | null = null;
let otpButtons: HTMLButtonElement[] = [];

function buildOtpModal(): void {
  if (document.getElementById('otp-modal-holder')) return;

  const holder = document.createElement('div');
  holder.id = 'otp-modal-holder';
  holder.setAttribute('hidden', '');

  const content = document.createElement('div');

  const desc = document.createElement('p');
  desc.id = 'otp-description';
  desc.textContent = t('otp.description');

  const label = document.createElement('label');
  label.htmlFor = 'otp-code-input';
  label.className = 'sr-only';
  label.textContent = t('otp.label');

  const input = document.createElement('input');
  input.className = 'otp-input';
  input.id = 'otp-code-input';
  input.setAttribute('aria-describedby', 'otp-error');
  // Attributes, paste sanitising and once-only auto-submit at 6 digits live in modules/otpInput.ts.
  const otp = enhanceOtpInput(input, {
    onComplete: () => { void handleVerifyOtp(webauthnCapable); },
  });
  otpHandle = otp;

  const errP = document.createElement('p');
  errP.id = 'otp-error';
  errP.setAttribute('role', 'alert');
  errP.setAttribute('hidden', '');
  errP.className = 'status-msg status-msg--error';

  const resendBtn = document.createElement('button');
  resendBtn.type = 'button';
  resendBtn.className = 'btn btn-secondary';
  resendBtn.id = 'otp-resend-btn';
  resendBtn.disabled = true;
  resendBtn.textContent = t('otp.resend');

  const verifyBtn = document.createElement('button');
  verifyBtn.type = 'button';
  verifyBtn.className = 'btn btn-primary';
  verifyBtn.id = 'otp-verify-btn';
  verifyBtn.textContent = t('otp.verify');

  // The click handler is bound once here: binding it on every open (with { once: true }) left the
  // button dead after the first failed attempt.
  verifyBtn.addEventListener('click', () => { void handleVerifyOtp(webauthnCapable); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void handleVerifyOtp(webauthnCapable); }
  });

  content.append(desc, label, input, errP);
  otpContent = content;
  otpButtons = [resendBtn, verifyBtn];
  holder.append(content, resendBtn, verifyBtn);
  document.body.appendChild(holder);
}

function openOtpModal(): void {
  if (otpSheet) {
    document.getElementById('otp-code-input')?.focus();
    return;
  }
  const holder = document.getElementById('otp-modal-holder');
  const content = otpContent;
  if (!holder || !content || otpOpening) return;
  otpOpening = true;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  void import('@/modules/sheet').then(
    ({ openSheet }) => {
      otpOpening = false;
      if (otpSheet) return;
      const footer = document.createDocumentFragment();
      footer.append(...otpButtons);
      otpSheet = openSheet({
        title: t('otp.title'),
        body: content,
        footer,
        role: 'dialog',
        describedBy: 'otp-description',
        initialFocus: () => document.getElementById('otp-code-input'),
        opener,
        canClose: () => !verifyingOtp,
        onClose: () => {
          holder.append(content, ...otpButtons);
          document.getElementById('otp-error')?.setAttribute('hidden', '');
          otpSheet = null;
        },
      });
      otpSheet.element.id = 'otp-modal-overlay';
    },
    () => { otpOpening = false; },
  );
}

function closeOtpModal(): void {
  otpSheet?.close();
  const errEl = document.getElementById('otp-error');
  if (errEl) errEl.setAttribute('hidden', '');
}

async function handleSendOtp(): Promise<void> {
  const sendBtn = document.getElementById('otp-send-btn') as HTMLButtonElement | null;
  if (sendBtn) sendBtn.disabled = true;

  try {
    const token = await getToken();
    const res = await fetch(apiUrl('/auth/otp-request'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.json() as { success: boolean; error?: string; retryAfter?: number };

    if (res.status === 201) {
      openOtpModal();
    } else if (res.status === 429 && body.retryAfter) {
      const resendBtn = document.getElementById('otp-resend-btn') as HTMLButtonElement | null;
      if (resendBtn) {
        resendBtn.textContent = t('otp.resendIn', { s: body.retryAfter });
        resendBtn.disabled = true;
      }
      openOtpModal();
    }
  } catch {
    // Non-critical — user can retry
  } finally {
    if (sendBtn) sendBtn.disabled = false;
  }
}

// Exported so dashboard.test.ts can test the UPDATE_PASSWORD gate independently.
// Production call site in openOtpModal passes the module-level webauthnCapable.
export async function handleVerifyOtp(capable: boolean): Promise<void> {
  const codeInput = document.getElementById('otp-code-input') as HTMLInputElement | null;
  const errEl = document.getElementById('otp-error');
  if (!codeInput) return;

  if (verifyingOtp) return; // auto-submit, Enter and the button must not stack requests
  const code = normalizeOtp(codeInput.value);
  if (code.length !== 6) {
    if (errEl) { errEl.textContent = t('otp.enterSix'); errEl.removeAttribute('hidden'); }
    return;
  }

  verifyingOtp = true;
  try {
    const token = await getToken();
    const res = await fetch(apiUrl('/auth/otp-verify'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });

    if (res.ok) {
      closeOtpModal();
      // D-21: force password reset only for non-WebAuthn devices
      if (!capable) {
        await keycloak.login({ action: 'UPDATE_PASSWORD', redirectUri: loginRedirectUri() });
      }
    } else {
      const body = await res.json() as { success: boolean; error?: string };
      if (errEl) {
        const msg = body.error === 'max_attempts'
          ? t('otp.tooMany')
          : body.error === 'otp_not_found'
          ? t('otp.expired')
          : t('otp.incorrect');
        errEl.textContent = msg;
        errEl.removeAttribute('hidden');
      }
    }
  } catch {
    if (errEl) { errEl.textContent = t('otp.failed'); errEl.removeAttribute('hidden'); }
  } finally {
    verifyingOtp = false;
    otpHandle?.rearm(); // the same digits may be retried after an error
  }
}

function buildOtpBanner(): void {
  buildOtpModal();

  const banner = document.createElement('div');
  banner.className = 'otp-banner';
  banner.id = 'otp-banner';

  const p = document.createElement('p');
  p.textContent = t('otp.banner');

  const sendBtn = document.createElement('button');
  sendBtn.className = 'btn btn-primary';
  sendBtn.id = 'otp-send-btn';
  sendBtn.textContent = t('otp.sendCode');

  banner.appendChild(p);
  banner.appendChild(sendBtn);

  const main = document.querySelector('main') ?? document.body;
  main.prepend(banner);

  sendBtn.addEventListener('click', () => { void handleSendOtp(); });
}

// ---------------------------------------------------------------------------
// Main init
// ---------------------------------------------------------------------------

/**
 * Passkey/password prompts after sign-in. A just-registered account (onboarding.is_new) gets the
 * onboarding dialog; everyone else keeps the old behavior (passkey nudge on capable devices,
 * OTP banner on the rest).
 */
function startCampaigns(userKey: string, user: ApiUser): void {
  if (user.onboarding?.is_new || webauthnCapable) {
    // The campaign code is only needed here, after sign-in: it stays out of the first load. The import also
    // rejects when a campaign navigates to Keycloak mid-load (see loadAuthenticated); that is expected.
    void import('@/modules/passkeyCampaign')
      .then(async ({ checkPasskeyCampaign, createPrefsStore, runNewUserOnboarding }) => {
        if (user.onboarding?.is_new) {
          const store = createPrefsStore(userKey, user.preferences, (preferences) => updateMe({ preferences }));
          await runNewUserOnboarding({ isNew: true, userKey, store });
        } else {
          await checkPasskeyCampaign(userKey);
        }
      })
      .catch(() => {});
  } else {
    buildOtpBanner();
  }
}

/** Signed in: load the user's profile and trips (runs once, even if auth resolves late). */
async function loadAuthenticated(): Promise<void> {
  document.getElementById('dashboard-login-prompt')?.setAttribute('hidden', '');
  const newTripBtn = document.getElementById('new-trip-btn');
  if (newTripBtn) {
    newTripBtn.removeAttribute('hidden');
    newTripBtn.addEventListener('click', openCreateForm);
  }
  // The command palette's "New trip" from another page lands here with ?new=1: open the form once, then drop the flag
  // so a reload or Back does not open it again.
  const wantsCreate = new URLSearchParams(window.location.search).get('new') === '1';
  if (wantsCreate) {
    const url = new URL(window.location.href);
    url.searchParams.delete('new');
    window.history.replaceState(window.history.state, '', url.toString());
    openCreateForm();
  }

  webauthnCapable = typeof PublicKeyCredential !== 'undefined';
  const info = getUserInfo();
  const born = epoch;
  // Load real user profile and trips
  beginLoading();

  let user: ApiUser | null = null;
  // Only for an account that was seen verified before on this device (the token's own email_verified claim stays false
  // for addresses the app verified itself): nothing is requested behind the verification screen for anyone else.
  if (info && hasVerifiedHint(info.id)) {
    prefetchedTrips = getMyTrips();
    prefetchedTrips.catch(() => {}); // a profile answer that ends this load leaves it unread: no unhandled rejection
    paintLastKnownTrips();
  }
  try {
    user = await getMe();
  } catch (err) {
    if (err instanceof ApiError && err.status === 403 && err.code === 'email_not_verified') {
      if (info) forgetVerified(info.id);
      // The gate that watchAuth installed is already showing the verification screen
      // (src/auth/verifyEmail.ts) and reloads the page once the address is verified.
      return;
    }
    // Other failures (401 included: client.ts already showed the session-ended notice) are
    // non-critical for the greeting, which falls back to token data. They do block the
    // campaigns below: an account that did not load is not a healthy session to prompt.
  }
  if (stale(born)) return;
  if (info && user?.email_verified === true) rememberVerified(info.id);
  if (user && user.email_verified === false && info) {
    prefetchedTrips = null; // asked before the address was verified: ask again afterwards
    await showEmailVerification({ email: user.email || info.email || null, userKey: info.id });
    if (stale(born)) return;
    user = { ...user, email_verified: true };
    beginLoading(true); // the 3s "slow" budget restarts after the user finished verifying
  }

  // The first call is handled explicitly above; any later 403 email_not_verified is handled by
  // the gate that watchAuth installs (src/auth/authStatusUI.ts).
  // Only for a loaded account: the passkey campaign navigates to Keycloak, and nothing may
  // navigate there after a failed account load (docs/design/SESSION-MANAGEMENT.md, G5).
  // An invite link opened before (or while) signing in: join now that the address is verified, and open that trip.
  if (await joinPendingInvite(born)) return;
  if (stale(born)) return;
  if (info && user) startCampaigns(info.id, user);
  // The account's saved language (Keycloak `locale` claim) applies from the next page load: no flip after sign-in.
  applyLocaleClaim(getTokenParsed()?.['locale']);
  renderUserGreeting(user);

  await loadTrips();
  if (stale(born)) return;
  // Optional section: "shared with me" stays hidden when it cannot load. The import also rejects
  // when the passkey campaign above navigates to Keycloak mid-load (WebKit aborts the in-flight
  // chunk fetch), which is expected and must not surface as an uncaught client error.
  stopNearViewport = whenNearViewport(document.getElementById('shared-section'), () => {
    if (sharedLoaded) return;
    void import('./sharedTrips').then((m) => m.loadShared()).catch(() => {});
  });
}

/**
 * Runs `job` when the place where `anchor` sits is within a screen of the viewport (at once when it already is,
 * or where IntersectionObserver is missing). "Shared with me" is below the trips, so a long list does not pay
 * for its code and its four requests until the person scrolls toward it. The anchor itself is hidden until
 * there is something to show, so a 1px marker placed right before it is observed instead.
 */
export function whenNearViewport(anchor: HTMLElement | null, job: () => void): () => void {
  if (!anchor?.parentElement || typeof IntersectionObserver === 'undefined') {
    job();
    return () => undefined;
  }
  const marker = document.createElement('div');
  marker.setAttribute('aria-hidden', 'true');
  setStyle(marker, 'height', '1px');
  anchor.before(marker);
  const io = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    io.disconnect();
    marker.remove();
    job();
  }, { rootMargin: '600px 0px' });
  io.observe(marker);
  return () => { io.disconnect(); marker.remove(); }; // the page was left before the person scrolled there
}

function init(): void {
  if (gone) return;
  pageStarted = true;
  registerView(dashboardView);
  // Going to a trip or the editor swaps the page inside this document: no second session check (modules/appRouter.ts).
  if (isInDocHandoffEnabled()) void import('@/modules/handoffInstall').then((m) => { m.installHandoff(); });
  // Back/forward cache: coming back to a page that was frozen while "creating" would leave the dialog locked
  // (button disabled, Escape refused) for a trip that was already made. Unlock it; the trip list reloads on its own.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted || !creatingTrip) return;
    creatingTrip = false;
    const form = document.getElementById('create-trip-form');
    form?.removeAttribute('aria-busy');
    form?.querySelector<HTMLButtonElement>('[type="submit"]')?.removeAttribute('disabled');
  }, { signal: life.signal });
  initI18n();
  initTheme();
  mountCommandPalette();
  initOfflineBanner();
  installGlobalErrorHandler();

  // A trip was just deleted in the editor: say so once (the list below is fetched fresh).
  const deletedNotice = takeTripDeletedNotice();
  if (deletedNotice) showToast(deletedNotice, 'success');

  // Create-trip form listeners
  const createForm = document.getElementById('create-trip-form');
  createForm?.addEventListener('submit', handleCreateTrip);
  if (createForm) wireCreateFormFeedback(createForm);
  document.getElementById('create-trip-cancel')?.addEventListener('click', closeCreateForm);
  // "Plan with AI" (AI-BYOK-01): the planner and its provider code load only when asked for.
  document.getElementById('plan-with-ai-btn')?.addEventListener('click', () => {
    if (creatingTrip) return;
    // WCAG 3.3.7 (N-01): what is already in the sheet goes to the planner instead of being asked again.
    const prefill = createFormPrefill();
    closeCreateForm();
    void import('@/pages/aiPlanner').then((m) => m.openAiPlanner(prefill));
  });

  // An invite link (`?join=`): out of the address at once, kept in this tab until the person is signed in.
  joinPending = captureJoinToken();

  // Silent SSO only — never redirect. Bounded: 'unavailable' after a few seconds at most.
  showAuthPending();
  // WP-01: dashboard.html already shows static trip-card placeholders at the first paint (and, when this browser
  // signed in lately, room for the "Upcoming" card: a timestamp hint, NOT proof of anything). Take them over
  // now: the screen-reader status and the "taking longer than usual" timer start with the page, not only after
  // the session answered. No account data is read or shown until Keycloak answers; a signed-out answer removes
  // the placeholders (showLoginPrompt).
  awaitingSession = true;
  beginLoading();
  let loaded = false;
  unwatchAuth = watchAuth({
    authenticated: () => {
      hideAuthPending();
      clearAuthUnavailableState();
      awaitingSession = false;
      if (loaded) return;
      loaded = true;
      void loadAuthenticated();
    },
    anonymous: ({ sessionEnded }) => {
      hideAuthPending();
      clearAuthUnavailableState();
      // The prompt replaces the trips. If another tab signs in later, the page must load them again
      // (without this the navbar said "Sign out" over a dashboard still asking the user to sign in).
      loaded = false;
      if (sessionEnded) {
        // The session ended while the page was open: the notice with Sign in inside is already up and is the one
        // message (WP-03). The "please sign in" prompt would say it a second time, so only the trips go.
        clearSessionState();
      } else {
        showLoginPrompt();
        showSignUpNotice(takeSignUpOutcome(false));
      }
      renderUserGreeting(null);
    },
    // Distinct from "please sign in": we don't know yet whether the user is signed in.
    unavailable: () => {
      endLoading();
      showAuthUnavailableState();
    },
  });

  document.body.classList.add('ready');
}

let pageStarted = false;

/**
 * Stop the page without reloading the document (the in-document handoff, modules/appRouter.ts). The DOM is left for the
 * caller to remove; every answer that arrives later is dropped. Idempotent.
 */
export function teardownDashboard(): void {
  if (gone) return;
  gone = true;
  life.abort();
  unwatchAuth?.();
  unwatchAuth = null;
  stopNearViewport?.();
  stopNearViewport = null;
  tripsSeq++; // a list still on its way is dropped when it answers
  clearTimeout(slowTimer);
  slowTimer = undefined;
  loadingOpen = false;
  tripsShown = false;
  awaitingSession = false;
  createSheet?.close();
  createSheet = null;
  createOpening = false;
  destStep?.field.dispose();
  destStep = null;
  otpSheet?.close();
  otpSheet = null;
  otpHandle = null;
  otpContent = null;
  otpButtons = [];
  verifyingOtp = false;
  creatingTrip = false;
  clearView(dashboardView);
}

/** Start the page again on a fresh dashboard shell after a teardown (a trip or the editor handing the document back). */
export function mountDashboard(): void {
  if (pageStarted && !gone) return;
  gone = false;
  epoch += 1;
  life = new AbortController();
  init();
}

const dashboardView: AppView = {
  name: 'dashboard',
  teardown: teardownDashboard,
  // Leaving in place is only offered when nothing is half done: a trip being created, a code being verified, a dialog open.
  settle: () => Promise.resolve(!creatingTrip && !verifyingOtp && !document.querySelector('dialog[open]')),
};

// Bootstrap when DOM is ready; started by hand (mountDashboard) when the router hands the document over.
if (!isEntryStartDeferred()) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}

/** The place and the dates already in the create-trip sheet: the search text when the "Where to?" step shows, else the name. */
export function createFormPrefill(): { place?: string; start?: string; end?: string } {
  const value = (id: string): string => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? '';
  const destGroup = document.getElementById('trip-dest-group');
  const place = (destGroup && !destGroup.hidden ? value('trip-dest') : '') || value('trip-name');
  const out: { place?: string; start?: string; end?: string } = {};
  if (place) out.place = place;
  if (value('trip-start')) out.start = value('trip-start');
  if (value('trip-end')) out.end = value('trip-end');
  return out;
}
