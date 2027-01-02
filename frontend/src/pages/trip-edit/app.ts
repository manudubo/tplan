/**
 * The editor shell: wires the store, the save queue, the views (route with its trip card, city, share, budget), the live
 * preview (map + demo-style cards), navigation (URL hash + Back button), the
 * save indicator, recovery banners and the undo snackbar.
 */

import { dateLocale } from '@/i18n';
import { plural, t as tr } from '@/i18n';
import { getTrip, getCollaborators, inviteCollaborator, updateCollaboratorRole, resendInvitation, offerTransfer, cancelTransfer, removeCollaborator, createTrip, updateTrip, revokeTripShare, createDestination, updateDestination, deleteDestination, createDay, updateDay, deleteDay, upsertHotel, deleteHotel, createActivity, updateActivity, deleteActivity, reorderActivities, moveActivityToDay, createTransit, updateTransit, deleteTransit, createBankPlace, deleteBankPlace, scheduleBankPlace, updateBankPlace, unscheduleActivity, putTripCover, deleteTripCover, runPlannerAgent, acceptAgentProposal } from '@/api/client';
import type { CoverApi } from './ui/coverField';
import { setText } from '@/modules/dom';
import { copyText } from '@/modules/share';
import { inviteLinksApi } from '@/modules/inviteLinks';
import { accessOf, readOnlyReason } from '@/modules/collaboration';
import { accessNote, enforceReadOnly } from './ui/readOnly';
import { isCollabVisibleEnabled } from '@/modules/collabVisibleFlag';
import { setTripDeletedNotice } from '@/modules/tripDeletedNotice';
import { showToast } from '@/modules/toast';
import type { ApiTrip } from '@/types';
import { EditorStore, type EditorApi, type StoreEvent, type UndoInfo } from './store';
import { SaveQueue } from './saveQueue';
import { createIdbOutboxPort, createOutbox, outboxScope, type OutboxPort } from './outbox';
import { saveDraft, loadDraft, clearDraft, planRestore, applyRestore, type RestoreStep } from './draft';
import { scopedPlaceSearch, type PlaceSearch } from './placeSearch';
import type { SearchScope } from '@/modules/placeScope';
import { pickHintText } from './ui/pickHint';
import { allStored, describeBanner, describeStatus, deviceLoadNote } from './status';
import { formatHash, parseHash } from './nav';
import { openingView } from './openingView';
import { recallLastDay } from './lastDay';
import { routeStops, tripSummary, type ETrip } from './model';
import { cityPreview, visibleGroups, type CityPreview } from './previewModel';
import { PreviewMap } from './ui/previewMap';
import { isMapSheetEnabled, sessionStore, sheetLayoutRequested } from '@/modules/mapSheetFlag';
import type { MapSheet } from './ui/mapSheet';
import { isMapCanvasEnabled } from '@/modules/mapCanvasFlag';
import type { CanvasCity, MapCanvas } from './ui/mapCanvas';
import { isPlaceBankEnabled } from '@/modules/placeBankFlag';
import { toCoords } from '@/modules/tripAdapter';
import { renderCityCards, renderRouteCards } from './ui/previewCards';
import { h, icon, announce } from './ui/h';
import { showSessionEndedNotice } from '@/auth/authStatusUI';
import { getAuthStatus, getUserInfo, onAuthStatusChange } from '@/auth/keycloak';
import { byKey } from './ui/reconcile';
import { slideRows } from './ui/slideRows';
import { markEntering, prefersReducedMotion } from '../../modules/motion';
import { mountPrintDoc } from '../../modules/printDoc';
import { mountTripView } from './views/tripView';
import { mountRouteView } from './views/routeView';
import { mountCityView } from './views/cityView';
import type { MountedView, TripFieldsInput, View, ViewCtx } from './views/types';
import { agentAvailable, markAgentUnavailable } from './agent/availability';
import { themeFromCover } from '@/modules/coverThemeFlag';
import { coverSourceOf } from '@/modules/tripCover';

export const realApi: EditorApi = {
  updateTrip, revokeTripShare, createDestination, updateDestination, deleteDestination, createDay, updateDay, deleteDay,
  upsertHotel, deleteHotel, createActivity, updateActivity, deleteActivity, reorderActivities, moveActivityToDay,
  createTransit, updateTransit, deleteTransit, createBankPlace, deleteBankPlace, scheduleBankPlace, updateBankPlace, unscheduleActivity,
};

export interface EditorDeps {
  api: EditorApi;
  /** The cover picture calls; the real ones when absent. */
  coverApi?: CoverApi;
  fetchTrip: (id: string) => Promise<ApiTrip>;
  makeTrip: (fields: TripFieldsInput) => Promise<ApiTrip>;
  /** `scope` (optional) limits what the search may return, see modules/placeScope.ts. */
  createSearch: (scope?: () => SearchScope) => PlaceSearch;
  /** FP-01: where the editor keeps its waiting changes on this device (IndexedDB); absent or null: only in the tab. */
  outboxPort?: () => OutboxPort | null;
  /** FP-01: the signed-in account (the outbox is per account and trip). */
  account?: () => string | undefined;
  /** Round 3 item 2: whether the server runs the planner agent ("Ask AI" in the tools). Absent: never offered. */
  agentAvailable?: (account: string | undefined) => Promise<boolean>;
}

export const realDeps: EditorDeps = {
  api: realApi,
  coverApi: { put: putTripCover, remove: deleteTripCover },
  fetchTrip: getTrip,
  makeTrip: (f) => createTrip(f),
  createSearch: (scope) => scopedPlaceSearch(scope),
  outboxPort: () => createIdbOutboxPort(),
  account: () => getUserInfo()?.id,
  agentAvailable,
};

const BLANK_TRIP: ApiTrip = {
  id: '', user_id: '', name: '', description: null, start_date: null, end_date: null,
  cover_image_url: null, countries: [], is_public: false, public_slug: null, destinations: [], transits: [],
};

/** Tabs mode (Plan | Map): under 640px. From 640px the map is on screen with the plan (see trip-edit.css, Layout). */
const NARROW = '(max-width: 639px)';
/** The anchored list + map sheet (WP-15) is for a portrait phone only: where the bottom bar shows and the tabs are the layout. */
const SHEET_QUERY = [NARROW, '(not ('.concat(['(max-height: 500px)', '(orientation: landscape)'].join(' and '), '))')].join(' and ');
/** How long typing must pause before the preview redraws (ms). */
const TYPING_PAUSE_MS = 250;

/**
 * A hint that is not on screen is not in the accessibility tree either: `hidden` (display: none), `inert` and `aria-hidden`
 * together, so no live region can read its words (the pin hint, "Cancel", "Undo") along with the save status.
 */
function setHintShown(hint: HTMLElement, shown: boolean): void {
  hint.hidden = !shown;
  if (shown) {
    hint.removeAttribute('inert');
    hint.removeAttribute('aria-hidden');
  } else {
    hint.setAttribute('inert', '');
    hint.setAttribute('aria-hidden', 'true');
  }
}

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Trip editor: #${id} is missing from the page`);
  return el;
}

export interface EditorApp {
  store: EditorStore;
  go(view: View): void;
  /**
   * Unmount the editor from a document that goes on living (the trip <-> editor handoff). Sends what is waiting
   * (store.flush, the draft copy), then removes every window/document/matchMedia listener, timer, observer and the
   * preview map this mount added. Idempotent. The caller decides BEFORE calling whether leaving is allowed: unsynced
   * work or a refused save must be answered first (the beforeunload question moves to the router).
   */
  dispose(): void;
  /**
   * Before the document is handed to the trip page: sends what is waiting and answers true only when everything reached
   * the server (nothing unsynced, no refused save, online, nothing queued after a few seconds). False: the router uses the
   * normal navigation, so the browser's "leave site?" question appears exactly as it does for any other way of leaving.
   */
  settleForLeave(): Promise<boolean>;
}

/** How long leaving the editor in place waits for the last save before it uses the normal navigation. */
const SETTLE_MS = 4000;

export function mountEditor(initial: { trip: ApiTrip | null }, deps: EditorDeps = realDeps): EditorApp {
  let isNew = initial.trip === null;
  let queue = new SaveQueue({ isOnline: () => navigator.onLine !== false });
  let store = new EditorStore(initial.trip ?? BLANK_TRIP, deps.api, queue);

  const planHost = $('te-view');
  const tools = $('te-tools');
  const banners = $('te-banners');
  const statusEl = $('save-status');
  const heading = $('trip-name-heading');
  const viewLink = $('te-view-link') as HTMLAnchorElement;
  const cardsHost = $('te-cards');
  const mapEl = $('map');
  const mapEmpty = $('te-map-empty');
  const pickBanner = $('te-pick-banner');
  const pickBannerText = $('te-pick-banner-text');
  const snackbar = $('te-snackbar');
  const snackbarMsg = $('te-snackbar-msg');
  const undoBtn = $('undo-btn');
  const mainEl = $('main-content');
  const tabPlan = $('te-tab-plan');
  const tabPreview = $('te-tab-preview');
  const planPane = $('te-plan');
  const previewPane = $('te-preview');

  // An address without a place opens the trip where it is being worked on (openingView.ts, UX-03), not always on the Route.
  let view: View = isNew ? { step: 'trip' } : parseHash(location.hash) ? viewFromHash(location.hash) : openingView(store.trip, { lastDay: recallLastDay(store.trip.id) });
  let showAll = false;
  /** The trip card of the Route: undefined until the first Route is drawn (then an empty trip opens it), after that the person's choice. */
  let detailsOpen: boolean | undefined;
  let mounted: MountedView | null = null;
  let stopReadOnly: (() => void) | null = null;
  let pickCb: ((lat: number, lng: number) => void) | null = null;
  let pickSwitchedTab = false;
  let previewQueued = false;
  let typingTimer: ReturnType<typeof setTimeout> | undefined;
  /** True once the trip was deleted and the page is on its way out: no unsaved-changes prompt, no flush into a trip that is gone. */
  let leaving = false;
  const unsubs: Array<() => void> = [];
  /** Aborted by dispose(): every listener on window, document or a MediaQueryList below carries `life.signal`. */
  const life = new AbortController();
  const lifeOpt = { signal: life.signal } as const;
  let barObserver: ResizeObserver | null = null;
  let disposed = false;
  // WP-15: with the build switch on AND `?layout=sheet` (or the choice kept for this session) the city view's list becomes a sheet over the map.
  const sheetOptIn = isMapSheetEnabled() && sheetLayoutRequested(location.search, sessionStore());
  let sheet: MapSheet | null = null;
  let sheetLoading = false;
  // VITE_FEATURE_MAP_CANVAS (docs/design/MAP-CANVAS.md): day chips and "add here" on the map of a city; off, nothing is loaded.
  const canvasOn = isMapCanvasEnabled();
  let canvas: MapCanvas | null = null;
  let canvasLoading = false;
  /** The city view's search results, drawn on the map by the canvas. */
  let canvasResults: Array<{ name: string; label: string; lat: number; lng: number }> = [];
  /** Round 3 item 2: "Ask AI" shows once the server said the planner agent is on (agent/availability.ts). */
  let agentOn = false;

  // ---- navigation -------------------------------------------------------------------
  function viewFromHash(hash: string): View {
    const nav = parseHash(hash);
    if (!nav) return { step: 'route' };
    if (nav.step !== 'city') return nav;
    const dest = store.trip.destinations.find((d) => d.id === nav.destId || d._key === nav.destId);
    return dest ? { step: 'city', destKey: dest._key, date: nav.date } : { step: 'route' };
  }

  function hashFor(v: View): string {
    if (v.step !== 'city') return formatHash({ step: v.step });
    const dest = store.dest(v.destKey);
    return formatHash({ step: 'city', destId: dest?.id ?? v.destKey, date: v.date });
  }

  function viewKey(v: View): string {
    return v.step === 'city' ? `city:${v.destKey}` : v.step;
  }

  function go(next: View): void {
    if (isNew && next.step !== 'trip') return;
    // An existing trip has no separate "Trip" screen: its details are the card at the top of the Route.
    if (next.step === 'trip' && !isNew) { detailsOpen = true; next = { step: 'route' }; if (mounted && view.step === 'route') { mounted.openDetails?.(); return; } }
    const sameScreen = viewKey(next) === viewKey(view) && mounted;
    const prev = view;
    view = next;
    const hash = hashFor(next);
    if (sameScreen) {
      if (location.hash !== hash) history.replaceState(history.state, '', hash);
      if (next.step === 'city' && prev.step === 'city' && prev.date !== next.date) {
        showAll = false;
        mounted?.setDate?.(next.date);
      }
      renderChrome();
      schedulePreview();
      return;
    }
    store.flush();
    if (!isNew && location.hash !== hash) { history.pushState(null, '', hash); sheet?.resetHistory(); }
    mountView();
    window.scrollTo?.({ top: 0 });
    renderChrome();
    schedulePreview();
    requestAnimationFrame(() => {
      // Announce the new view by moving focus to its heading, unless the person already started
      // typing in it: stealing focus from a field closes its suggestion list mid-paste.
      const active = document.activeElement;
      if (active && active !== document.body && planHost.contains(active)) return;
      const h2 = planHost.querySelector<HTMLElement>('h2');
      h2?.setAttribute('tabindex', '-1');
      h2?.focus({ preventScroll: true });
    });
  }

  function onPopState(): void {
    if (isNew) return;
    if (sheet?.onPopState(hashFor(view))) return; // Back or Forward between positions of the sheet: no view changed
    view = viewFromHash(location.hash);
    setTab('plan');
    mountView();
    renderChrome();
    sheet?.adopt();
    schedulePreview();
  }

  // ---- views ------------------------------------------------------------------------------
  const ctx: ViewCtx = {
    get store() { return store; },
    get access() { return accessOf(store.trip); },
    collaborators: {
      list: getCollaborators,
      invite: inviteCollaborator,
      setRole: updateCollaboratorRole,
      resend: resendInvitation,
      offerTransfer,
      cancelTransfer,
      remove: removeCollaborator,
      links: inviteLinksApi(),
    },
    go,
    createSearch: (scope) => deps.createSearch(scope),
    pickOnMap(cb) {
      pickCb = cb;
      map.setPickMode(cb !== null);
      setHintShown(pickBanner, cb !== null);
      if (cb) pickBannerText.textContent = pickHintText();
      if (sheet) { if (cb) sheet.hideForPick(); else sheet.restoreAfterPick(); }
      if (cb && window.matchMedia(NARROW).matches) {
        setTab('preview'); pickSwitchedTab = true;
        // setTab measured and drew the map (it was a hidden tab) in this task, so the first tap on it lands where the
        // person pointed. The tab switch keeps the scroll of the plan: bring the map and its hint (the banner on it) into view.
        window.scrollTo?.({ top: 0 });
      }
      if (!cb && pickSwitchedTab) { pickSwitchedTab = false; setTab('plan'); }
    },
    isPicking: () => map.isPicking(),
    focusOnMap(key) {
      if (window.matchMedia(NARROW).matches) setTab('preview'); // draws the preview (it was a hidden tab) before the marker opens
      sheet?.revealMap();
      map.openItem(key);
    },
    get isNew() { return isNew; },
    coverApi: deps.coverApi,
    createTrip: async (fields) => {
      const { cover, ...body } = fields; // the photo is a file, not part of the JSON body
      const created = await deps.makeTrip(body);
      const next: ApiTrip = { ...BLANK_TRIP, ...created, destinations: created.destinations ?? [] };
      let coverFailed = false;
      if (cover && deps.coverApi) {
        try {
          const saved = await deps.coverApi.put(String(created.id), cover);
          next.cover_version = saved.cover_version;
          next.cover_image_url = null;
        } catch {
          coverFailed = true; // the trip exists; the cover can be chosen again from its card
        }
      }
      swapStore(next);
      isNew = false;
      detailsOpen = coverFailed; // the person has just filled the details in (open again only to retry a cover that was not saved)
      if (coverFailed) announce(tr('editor.cover.failed'));
      history.replaceState(null, '', `${location.pathname}?tripId=${encodeURIComponent(String(created.id))}#route`);
      announce(tr('editor.announce.created'));
      go({ step: 'route' });
    },
    tripPageUrl: (id) => new URL(`trip.html?tripId=${encodeURIComponent(id)}`, location.href).href,
    publicPageUrl: (slug) => new URL(`trip.html?slug=${encodeURIComponent(slug)}`, location.href).href,
    copyText,
    highlight: (key) => map.highlight(key),
    confirmDeleteTrip(opener) {
      const trip = store.trip;
      const summary = tripSummary(trip);
      // The confirmation is its own chunk (second audit round): only a press of Delete trip needs it.
      void import('@/modules/deleteTripDialog').then(({ openDeleteTripDialog }) => openDeleteTripDialog({
        tripId: trip.id,
        name: trip.name,
        loss: { cities: summary.cities, days: summary.days, places: summary.places },
        opener,
        onDeleted: () => {
          leaving = true;
          setTripDeletedNotice(trip.name);
          // replace(): Back must not return to the editor of a trip that no longer exists.
          location.replace(new URL('dashboard.html', location.href).href);
        },
      }));
    },
    ...(canvasOn ? {
      showResults(places: ReadonlyArray<{ name: string; label: string; lat: number; lng: number }> | null) {
        const next = places ? places.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)).slice(0, 10) : [];
        if (next.length === 0 && canvasResults.length === 0) return;
        canvasResults = next;
        schedulePreview();
      },
    } : {}),
  };

  // The budget and share views (and their modules) are fetched on first use: most edits never open them.
  let mountSeq = 0;
  function mountView(): void {
    if (view.step === 'budget' && !ctx.access.can('owner_data')) view = { step: 'route' };
    if (view.step === 'trip' && !isNew) { detailsOpen = true; view = { step: 'route' }; } // a `#trip` link
    const seq = ++mountSeq;
    const step = view.step;
    if (step === 'budget') void import('./views/budgetView').then((v) => { if (seq === mountSeq) place(v.mountBudgetView(ctx)); });
    else if (step === 'share') void import('./views/shareView').then((v) => { if (seq === mountSeq) place(v.mountShareView(ctx)); });
    else if (step === 'trip') place(mountTripView(ctx));
    else if (step === 'route') {
      const t = store.trip;
      detailsOpen ??= !t.start_date && !t.end_date && t.destinations.length === 0;
      place(mountRouteView(ctx, { detailsOpen, onDetailsToggle: (open) => { detailsOpen = open; } }));
    }
    else place(mountCityView(ctx, view.destKey, view.date));
  }

  function place(m: MountedView): void {
    // Changing step (not the first mount): the new view fades in. It is mounted at once, never deferred, so
    // focus and fast typing keep working; the opacity animation does not move anything.
    if (mounted) markEntering(m.el);
    mounted?.destroy();
    planHost.replaceChildren();
    mounted = m;
    planHost.append(m.el);
    stopReadOnly?.();
    stopReadOnly = null;
    const reason = readOnlyReason(store.trip);
    if (reason) stopReadOnly = enforceReadOnly(planHost, reason);
    else if (isCollabVisibleEnabled()) {
      // WP-16: the access in words (an Editor, or the Owner of a trip somebody else is on).
      const note = accessNote(store.trip);
      if (note) planHost.prepend(note);
    }
    if (view.step === 'share' || view.step === 'budget') {
      // Share and Budget are tools, not steps: the way back to the itinerary is at the top of the tool, as in a city.
      const back = h('button', { type: 'button', class: 'te-back-btn', id: 'te-back-route', on: { click: () => go({ step: 'route' }) } }, icon('back', 18), tr('editor.tools.backToRoute'));
      planHost.prepend(back);
    }
    if (view.step === 'city' && !store.dest(view.destKey)) { view = { step: 'route' }; mountView(); }
  }

  // ---- preview ------------------------------------------------------------------------------
  const map = new PreviewMap(mapEl, {
    onSelectStop: (destKey) => go({ step: 'city', destKey, date: null }),
    onSelectItem: (key) => {
      sheet?.atLeastHalf();
      const row = byKey($('te-view').querySelector<HTMLElement>('.te-acts') ?? planHost, key);
      row?.scrollIntoView?.({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      row?.classList.add('is-new');
      window.setTimeout(() => row?.classList.remove('is-new'), 1200);
    },
    onPick: (lat, lng) => { if (ctx.access.can('edit_content')) pickCb?.(lat, lng); },
    onDragEnd: (key, lat, lng) => {
      if (!ctx.access.can('edit_content')) return;
      store.patchActivity(key, { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 }, true);
      announce(tr('editor.announce.pinMoved'));
    },
  });

  /** `typing`: wait for a pause, so a burst of keystrokes redraws the map and the cards once, not once per key. */
  function schedulePreview(typing = false): void {
    if (typing) {
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => schedulePreview(), TYPING_PAUSE_MS);
      return;
    }
    clearTimeout(typingTimer);
    if (previewQueued) return;
    previewQueued = true;
    // After the next paint, not before it: the list the person is working on shows the change first, the map and
    // the cards (a rebuild of every marker) follow in the next task.
    requestAnimationFrame(() => setTimeout(() => { previewQueued = false; renderPreview(); }, 0));
  }

  /** On a phone the preview is another tab: while it is not the one on show nothing needs drawing (the tab draws it when opened). */
  function previewHidden(): boolean {
    return window.matchMedia?.(NARROW).matches === true && !previewPane.classList.contains('is-active');
  }

  /** The day row under the map and the canvas's chips on it: one way to choose the day the map shows. */
  function selectCityDate(date: string | null): void {
    if (view.step !== 'city') return;
    if (date === null) { showAll = true; renderPreview(); return; }
    showAll = false;
    go({ step: 'city', destKey: view.destKey, date });
  }

  function canvasCity(city: CityPreview): CanvasCity {
    const bank = isPlaceBankEnabled();
    const port = mounted?.canvas;
    return {
      days: city.chips.map((c) => ({ date: c.date, label: c.label, color: c.color })),
      shown: showAll || view.step !== 'city' ? null : view.date,
      addDay: port?.day() ?? null,
      canEdit: !!port && ctx.access.can('edit_content'),
      bank,
      ideas: bank
        ? store.trip.bank.flatMap((b) => {
          const c = toCoords(b.lat, b.lng);
          return c ? [{ key: b._key, name: b.name, lat: c[0], lng: c[1] }] : [];
        })
        : [],
      results: canvasResults,
    };
  }

  /** VITE_FEATURE_MAP_CANVAS: bring the canvas up to date with the city on show (null: no city); its code is fetched the first time. */
  function syncCanvas(city: CityPreview | null): void {
    if (!canvasOn) return;
    if (canvas) { canvas.update(city ? canvasCity(city) : null); return; }
    if (!city || canvasLoading) return;
    canvasLoading = true;
    void import('./ui/mapCanvas').then((m) => {
      canvasLoading = false;
      if (disposed || canvas) return;
      canvas = m.mountMapCanvas({
        map: map.map,
        wrap: mapEl.closest<HTMLElement>('.te-map-wrap') ?? mapEl.parentElement ?? mapEl,
        cards: cardsHost,
        selectDate: selectCityDate,
        add: (place, to, from) => mounted?.canvas?.add(place, to, from) ?? false,
        schedule: (key) => mounted?.canvas?.schedule(key) ?? false,
        isPicking: () => map.isPicking(),
      });
      renderPreview();
    }, () => { canvasLoading = false; /* the chunk did not load: the map and the day row work as before */ });
  }

  function renderPreview(): void {
    if (previewHidden()) return;
    const handlers = {
      onOpenCity: (destKey: string) => go({ step: 'city', destKey, date: null }),
      onSelectDate: selectCityDate,
      onFocusItem: (key: string) => map.openItem(key),
    };
    const t = store.trip;
    if (view.step === 'city') {
      const dest = store.dest(view.destKey);
      if (dest) {
        const city = cityPreview(dest);
        const groups = visibleGroups(city, view.date, showAll);
        map.render({ kind: 'city', city, groups, editable: ctx.access.can('edit_content') });
        renderCityCards(cardsHost, { city, groups, activeDate: view.date, showAll }, handlers);
        syncCanvas(city);
        mapEmpty.textContent = tr('editor.map.emptyCity');
        mapEmpty.hidden = map.hasMarkers();
        return;
      }
    }
    syncCanvas(null);
    const stops = routeStops(t);
    map.render({ kind: 'route', stops, selectedKey: null });
    const s = tripSummary(t);
    renderRouteCards(cardsHost, {
      stops,
      selectedKey: null,
      summary: s.cities ? `${plural('editor.count.destinations', s.cities)} · ${plural('editor.count.places', s.places)}` : '',
    }, handlers);
    mapEmpty.textContent = tr('editor.map.emptyRoute');
    mapEmpty.hidden = map.hasMarkers();
  }

  // ---- chrome: heading, steps, status, banners, undo ---------------------------------------------
  function renderChrome(): void {
    const t = store.trip;
    setText(heading, isNew ? tr('editor.heading.new') : t.name || tr('editor.heading.untitled'));
    document.title = tr('editor.docTitle', { name: isNew ? tr('editor.heading.new') : t.name || tr('editor.heading.untitled') });
    viewLink.hidden = isNew;
    if (!isNew) viewLink.href = ctx.tripPageUrl(t.id);
    // VITE_FEATURE_COVER_THEME: the bar's accent from the trip's photo (off: nothing is loaded or touched).
    themeFromCover(heading.closest<HTMLElement>('.te-bar'), isNew ? { kind: 'none' } : coverSourceOf(t));

    // V4-04: the Plan | Map switch belongs to the plan and map views only; Share and Budget are tools with no map.
    const mapless = view.step === 'share' || view.step === 'budget';
    mainEl.dataset['step'] = view.step;
    if (mapless && tabPreview.getAttribute('aria-selected') === 'true') setTab('plan');
    tools.hidden = isNew;
    tools.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
      const current = btn.dataset['tool'] === view.step;
      if (current) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
      btn.classList.toggle('is-current', current);
      // The budget is the owner's private data (COLLAB-01): collaborators do not get the button.
      if (btn.dataset['tool'] === 'budget') btn.hidden = !ctx.access.can('owner_data');
      // V4-01: a Viewer can neither share nor save anything, so Share is not offered (an Editor still gets the page that says who can).
      if (btn.dataset['tool'] === 'share') btn.hidden = ctx.access.readOnly;
      // Ask AI: only while the server runs the agent, and only for someone who may apply what it proposes.
      if (btn.dataset['tool'] === 'agent') btn.hidden = !agentOn || ctx.access.readOnly;
    });
    // Nothing a Viewer does is saved: "Changes save automatically" would be false.
    statusEl.hidden = ctx.access.readOnly;
    syncSheet();
  }

  /** WP-15: the sheet exists while the opt-in, a phone portrait and a city view all hold; its code is fetched the first time. */
  function syncSheet(): void {
    if (!sheetOptIn) return;
    const want = !isNew && view.step === 'city' && !!mounted && window.matchMedia(SHEET_QUERY).matches;
    if (!want) {
      if (sheet) { sheet.destroy(); sheet = null; setTab('plan'); schedulePreview(); }
      return;
    }
    if (sheet || sheetLoading) return;
    sheetLoading = true;
    void import('./ui/mapSheet').then((m) => {
      sheetLoading = false;
      if (sheet || isNew || view.step !== 'city' || !window.matchMedia(SHEET_QUERY).matches) return;
      const asked = (history.state as { teSheet?: unknown } | null)?.teSheet;
      // The sheet starts below the pinned header (title, save state, Share and Budget). The numbered steps it used to
      // measure were replaced by that header (editor navigation, docs/design/ux-redesign-v2/09-editor-ia.md).
      const bar = statusEl.closest<HTMLElement>('.te-bar') ?? tools;
      sheet = m.mountMapSheet({
        planPane, previewPane, planHost, stepsNav: bar, map,
        above: [$('te-banners'), bar],
        initial: typeof asked === 'number' ? 'closed' : 'half',
      });
      map.invalidate();
      map.refit();
      renderPreview();
    }, () => { sheetLoading = false; /* the chunk did not load: the tabs stay, nothing is lost */ });
  }

  function renderSave(): void {
    const snap = queue.snapshot();
    const v = describeStatus(snap, store.hasUnsynced());
    statusEl.dataset['state'] = v.state;
    const text = statusEl.querySelector('.save-text');
    if (text && text.textContent !== v.text) text.textContent = v.text;
    // Tooltip and description carry the time of the last save; they sit outside the live region so they are never read on every change.
    statusEl.title = v.when;
    const whenEl = document.getElementById('save-when');
    if (whenEl && whenEl.textContent !== v.when) whenEl.textContent = v.when;
    // The region speaks only after its first fill, so loading the page does not announce "All changes saved".
    if (statusEl.getAttribute('aria-live') === 'off') window.setTimeout(() => statusEl.setAttribute('aria-live', 'polite'), 0);

    const b = describeBanner(snap);
    const guest = getAuthStatus() !== 'authenticated';
    const key = JSON.stringify([b, guest]);
    if (banners.dataset['key'] === key) return;
    banners.dataset['key'] = key;
    // The one session notice may already sit here (it is raised by the refused request, before this runs): keep it.
    for (const child of Array.from(banners.children)) if (child.id !== 'session-ended-notice') child.remove();
    // A doubtful session (Keycloak did not answer): the page's own notice speaks, never "session ended" beside a signed-in header.
    if (b?.session && !guest) return;
    if (b?.session) {
      // One notice, not a banner plus a notice: the session notice carries the editor's own message (F2).
      const notice = showSessionEndedNotice();
      notice.querySelector('.auth-notice-extra')?.remove();
      notice.append(h('p', { class: 'auth-notice-extra' }, h('strong', { text: b.title }), ' ', b.detail));
      return;
    }
    if (!guest) banners.querySelector('#session-ended-notice')?.remove(); // the session is back (a guest page keeps its notice)
    if (!b) return;
    const actions = h('div', { class: 'te-banner-actions' },
      b.retry ? h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'save-retry', text: tr('editor.banner.retryNow'), on: { click: () => queue.retry() } }) : null,
      b.reload ? h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'save-reload', text: tr('editor.banner.reload'), on: { click: () => void reloadFromServer() } }) : null,
      b.kind === 'issues' ? h('button', { type: 'button', class: 'btn btn-secondary btn-small', id: 'save-dismiss', text: tr('common.dismiss'), on: { click: () => queue.dismissIssues() } }) : null,
    );
    banners.append(h('div', { class: `te-banner te-banner--${b.kind}`, attrs: { role: b.kind === 'offline' ? 'status' : 'alert', ...(b.conflict ? { 'data-conflict': 'true' } : {}) } },
      h('div', { class: 'te-banner-text' }, h('strong', { text: b.title }), h('span', { text: b.detail })), actions));
  }

  async function reloadFromServer(): Promise<void> {
    store.flush();
    await queue.idle();
    try {
      const fresh = await deps.fetchTrip(store.trip.id);
      // The fresh trip brings new client keys for every stop, so the city on screen is found again by its server id; without
      // it the view's key points at nothing and the editor drops to the route (the day the person was on is lost).
      const here = view.step === 'city' ? { id: store.dest(view.destKey)?.id, date: view.date } : null;
      store.replaceTrip(fresh);
      const same = here?.id !== undefined ? store.trip.destinations.find((d) => d.id === here.id) : undefined;
      if (same) { view = { step: 'city', destKey: same._key, date: here!.date }; relocateHash(); }
      queue.dismissIssues();
      mountView();
      renderChrome();
      schedulePreview();
    } catch {
      /* the banner stays; the user can try again */
    }
  }

  let snackTimer: ReturnType<typeof setTimeout> | null = null;
  const on = { focus: false, pointer: false };
  const UNDO_TEXT = { moved: 'editor.undo.moved', sorted: 'editor.undo.sorted', toBank: 'editor.undo.toBank', spread: 'editor.undo.spread' } as const;
  function onUndo(u: UndoInfo | null): void {
    if (snackTimer) { clearTimeout(snackTimer); snackTimer = null; }
    if (!u) { setHintShown(snackbar, false); on.focus = false; on.pointer = false; return; }
    setText(snackbarMsg, tr(u.verb ? UNDO_TEXT[u.verb] : 'editor.undo.deleted', { label: u.label }));
    setHintShown(snackbar, true);
  }
  // The bar closes by itself (no "Dismiss": it sat 4px from Undo and an accidental tap lost the undo). While the user
  // is on it (keyboard focus, pointer hover or a finger down) the window is paused; leaving restarts it in full.
  const holdBar = (): void => store.holdUndo(on.focus || on.pointer);
  snackbar.addEventListener('focusin', () => { on.focus = true; holdBar(); });
  snackbar.addEventListener('focusout', (e) => { if (!snackbar.contains((e as FocusEvent).relatedTarget as Node | null)) { on.focus = false; holdBar(); } });
  snackbar.addEventListener('pointerenter', () => { on.pointer = true; holdBar(); });
  snackbar.addEventListener('pointerleave', () => { on.pointer = false; holdBar(); });
  snackbar.addEventListener('pointercancel', () => { on.pointer = false; holdBar(); });
  undoBtn.addEventListener('click', () => {
    if (store.undoDelete()) announce(tr('editor.announce.restored'));
  });

  // ---- store wiring ---------------------------------------------------------------------------------
  const placedRows = (): HTMLElement[] => Array.from(planHost.querySelectorAll<HTMLElement>('#activity-list > .te-act'));
  function wireStore(): void {
    unsubs.forEach((f) => f());
    unsubs.length = 0;
    unsubs.push(
      store.subscribe((e: StoreEvent) => {
        // A keystroke in one place (`key` set): its row repaints itself, the heading and steps did not change,
        // and the preview waits for a pause in the typing. Everything else renders as before.
        const typing = e.kind === 'field' && e.key !== undefined;
        if (mounted && e.kind === 'structure' && e.cause) slideRows(placedRows, () => mounted?.update(e)); // reorder, delete, undo
        else mounted?.update(e);
        if (e.kind === 'structure') relocateHash();
        if (!typing) renderChrome();
        renderSave();
        schedulePreview(typing);
      }),
      queue.subscribe((snap) => { renderSave(); onQueueChange(snap.error?.kind === 'auth'); settleRecovered(); }),
      onAuthStatusChange(() => renderSave()), // the session ended after a doubt: the notice then also says "not saved"
      store.onUndo(onUndo),
    );
  }

  /** A temporary id was replaced by the server's: keep the hash pointing at the real one. */
  function relocateHash(): void {
    if (isNew) return;
    const hash = hashFor(view);
    if (location.hash !== hash) history.replaceState(history.state, '', hash);
  }

  function swapStore(trip: ApiTrip): void {
    store.flush();
    queue = new SaveQueue({ isOnline: () => navigator.onLine !== false });
    store = new EditorStore(trip, deps.api, queue);
    wireStore();
    connectOutbox(trip.id ? String(trip.id) : '', false);
    renderSave();
  }

  // ---- changes kept on this device (FP-01, UX-12) ------------------------------------------------------
  // Every queued change is also written to the outbox (outbox.ts). On opening a trip the changes a closed or discarded tab
  // left are shown on the trip just read and sent first (the queue holds until they are back); a failing storage only
  // changes the words of the status (the changes then live in this tab, as before).
  const recoveredHost = h('div', { class: 'te-banners', attrs: { id: 'te-recovered-banner' } });
  banners.before(recoveredHost);
  let recovered = false;

  function connectOutbox(tripId: string, replay: boolean, then?: () => void): void {
    const account = deps.account?.();
    const port = account && tripId ? deps.outboxPort?.() ?? null : null;
    if (!account || !port) { then?.(); return; }
    const forStore = store;
    const forQueue = queue;
    const box = createOutbox(port, outboxScope(account, tripId), { onStorage: (state) => forQueue.setStorage(state) });
    forStore.attachOutbox(box);
    if (!replay) { then?.(); return; }
    forQueue.hold();
    void box.loadReport().then((report) => {
      if (store !== forStore || disposed) return;
      const res = forStore.replayOutbox(report.entries);
      // The kept changes could not be read (no storage, a read error) or some were unreadable: say it once (FP-01). With the
      // offline or error banner up, the banner carries the sentence; otherwise a toast, never a second banner (UX-14).
      if (report.failed || report.unreadable > 0) {
        if (describeBanner(forQueue.snapshot())) forQueue.setDeviceLoad(report);
        else showToast(deviceLoadNote({ deviceLoad: report }), report.unreadable > 0 ? 'error' : 'info');
      }
      if (res.gone.length > 0) forQueue.addIssues(res.gone.map((label) => ({ label, message: tr('editor.queue.gone') })));
      if (res.replayed > 0) {
        recovered = true;
        recoveredHost.replaceChildren(h('div', { class: 'te-banner te-banner--offline', attrs: { role: 'status' } },
          h('div', { class: 'te-banner-text' }, h('span', { text: plural('editor.outbox.recovered', res.replayed) }))));
        mountView();
        renderChrome();
        schedulePreview();
      }
    }).finally(() => {
      forQueue.release();
      if (store === forStore && !disposed) then?.();
    });
  }

  /** The recovered changes all reached the server: say so once and take the line away. */
  function settleRecovered(): void {
    if (!recovered) return;
    const s = queue.snapshot();
    if (s.pending > 0 || s.error) return;
    recovered = false;
    recoveredHost.replaceChildren();
    announce(tr('editor.outbox.recoveredSent'));
  }

  // ---- tabs (narrow screens) --------------------------------------------------------------------------
  function setTab(tab: 'plan' | 'preview'): void {
    // The sheet layout shows both panes at once (the list over the map): there is no tab to switch.
    if (sheet) { planPane.classList.add('is-active'); previewPane.classList.add('is-active'); return; }
    const preview = tab === 'preview';
    planPane.classList.toggle('is-active', !preview);
    previewPane.classList.toggle('is-active', preview);
    tabPlan.setAttribute('aria-selected', String(!preview));
    tabPreview.setAttribute('aria-selected', String(preview));
    tabPlan.tabIndex = preview ? -1 : 0;
    tabPreview.tabIndex = preview ? 0 : -1;
    // A hidden tab was never drawn, and a map shown empty at the world view while it waits for a frame is a map the
    // person can tap or pinch into a view that the first fit then overrides: measure and draw in the same task.
    if (preview) { map.invalidate(); renderPreview(); }
  }
  tabPlan.addEventListener('click', () => setTab('plan'));
  tabPreview.addEventListener('click', () => setTab('preview'));
  for (const [a, b] of [[tabPlan, tabPreview], [tabPreview, tabPlan]] as const) {
    a.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); b.click(); b.focus(); }
    });
  }
  $('te-pick-cancel').addEventListener('click', () => {
    ctx.pickOnMap(null);
    // The plan's own pin button and hint (a live region) must follow, or they stay on screen after the map's Cancel.
    document.dispatchEvent(new Event('te-pick-off'));
    (mounted && planHost.querySelector<HTMLElement>('#pick-pin'))?.focus();
  });

  tools.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-tool]');
    const s = btn?.dataset['tool'];
    if (s === 'share' || s === 'budget') go({ step: s });
    if (s === 'agent' && btn) openAgent(btn);
  });

  // ---- Ask AI (the planner agent's review sheet, round 3 item 2) -------------------------------------------------
  // Its code is fetched on first use. Applying a proposal goes through the server's own writes; the editor then loads
  // the trip again, so what is on screen is what the server applied.
  function openAgent(opener: HTMLElement): void {
    if (isNew || !agentOn) return;
    void import('./agent/panel').then((m) => {
      if (disposed) return;
      m.openAgentSheet({
        tripId: String(store.trip.id),
        trip: () => store.trip,
        account: () => deps.account?.(),
        run: runPlannerAgent,
        accept: acceptAgentProposal,
        settle: async () => { store.flush(); await queue.idle(); },
        reload: () => reloadFromServer(),
        onOff: () => { markAgentUnavailable(deps.account?.()); agentOn = false; renderChrome(); },
        opener,
      });
    }, () => announce(tr('editor.agent.errGeneric')));
  }
  if (deps.agentAvailable) {
    void deps.agentAvailable(deps.account?.()).then((on) => {
      if (disposed) return;
      agentOn = on;
      renderChrome();
    });
  }

  // ---- page lifecycle ------------------------------------------------------------------------------------
  window.addEventListener('popstate', onPopState, lifeOpt);
  window.addEventListener('online', () => queue.setOnline(true), lifeOpt);
  window.addEventListener('offline', () => queue.setOnline(false), lifeOpt);
  window.addEventListener('beforeunload', (e) => {
    if (leaving) return;
    const s = queue.snapshot();
    // FP-01: offline with every waiting change on the device (and nothing still typed or in an undo window) loses nothing.
    if (s.status === 'offline' && allStored(s) && !store.hasUnqueued()) return;
    if (store.hasUnsynced() || s.status === 'error' || s.status === 'offline') {
      e.preventDefault();
      e.returnValue = '';
    }
  }, lifeOpt);
  window.addEventListener('pagehide', () => { if (!leaving) { store.flush(); persistDraft(); } }, lifeOpt);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && !leaving) { store.flush(); persistDraft(); } }, lifeOpt);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return; // keep native text undo
      if (store.undoDelete()) { e.preventDefault(); announce(tr('editor.announce.restored')); }
    }
  }, lifeOpt);
  window.matchMedia?.(NARROW).addEventListener?.('change', () => { map.invalidate(); schedulePreview(); }, lifeOpt);
  if (sheetOptIn) window.matchMedia?.(SHEET_QUERY).addEventListener?.('change', () => syncSheet(), lifeOpt);
  // A phone turned on its side moves the map between layouts (tabs, stacked, side by side): let Leaflet measure again.
  window.matchMedia?.('(orientation: landscape)').addEventListener?.('change', () => { map.invalidate(); }, lifeOpt);
  window.addEventListener('resize', () => map.invalidate(), lifeOpt);

  // ---- unsaved work across a login (F2) ----------------------------------------------------------------
  // Sign in is a full-page trip to Keycloak, so the typed text would be gone on return. A copy of the
  // trip on screen goes to sessionStorage (draft.ts) when a save is refused with 401 and when the page
  // goes away; after the reload the difference to the server's copy is offered back.
  const draftHost = h('div', { class: 'te-banners', attrs: { id: 'te-draft-banner' } });
  banners.before(draftHost);
  let offer: RestoreStep[] | null = null;

  function draftTripId(): string | null {
    return isNew || !store.trip.id ? null : store.trip.id;
  }

  function persistDraft(): void {
    const id = draftTripId();
    if (!id || offer || leaving) return; // never overwrite a copy the person has not answered yet
    const s = queue.snapshot();
    if (store.hasUnsynced() || s.error || s.status === 'offline') saveDraft(id, store.trip);
  }

  function onQueueChange(authRefused: boolean): void {
    const id = draftTripId();
    if (!id || offer) return;
    if (authRefused) { persistDraft(); return; }
    const s = queue.snapshot();
    if (s.status === 'idle' && s.lastSavedAt !== null && !store.hasUnsynced()) clearDraft(id);
  }

  function offerDraft(): void {
    const id = draftTripId();
    if (!id) return;
    const draft = loadDraft(id);
    if (!draft) return;
    const steps = planRestore(draft, store);
    if (steps.length === 0) { clearDraft(id); return; }
    offer = steps;
    const n = steps.length;
    const when = new Date(draft.savedAt).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
    const close = (message: string): void => {
      offer = null;
      clearDraft(id);
      draftHost.replaceChildren();
      announce(message);
    };
    draftHost.replaceChildren(h('div', { class: 'te-banner te-banner--offline', attrs: { role: 'status' } },
      h('div', { class: 'te-banner-text' },
        h('strong', { text: tr('editor.draft.title') }),
        h('span', { text: plural('editor.draft.text', n, { when }) })),
      h('div', { class: 'te-banner-actions' },
        h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'draft-restore', text: tr('editor.draft.restore'), on: { click: () => {
          applyRestore(steps);
          close(tr('editor.draft.restored'));
          mountView();
          renderChrome();
          schedulePreview();
        } } }),
        h('button', { type: 'button', class: 'btn btn-secondary btn-small', id: 'draft-discard', text: tr('editor.draft.discard'), on: { click: () => close(tr('editor.draft.discarded')) } }),
      )));
  }

  // The pinned header (title up to two lines + save status) is not a fixed height on a phone, and the step bar and the banners
  // stick right under it: publish its measured height as --te-bar-h (the CSS value is only the first-paint fallback).
  const bar = heading.closest<HTMLElement>('.te-bar');
  const pane = bar?.closest<HTMLElement>('.te');
  if (bar && pane && typeof ResizeObserver === 'function') {
    let last = '';
    const publish = (): void => {
      const phone = getComputedStyle(bar).position === 'sticky';
      const next = phone ? `${Math.ceil(bar.getBoundingClientRect().height)}px` : '';
      if (next === last) return; // nothing to write: no style change, so no second layout pass inside the observer callback
      last = next;
      if (next) pane.style.setProperty('--te-bar-h', next);
      else pane.style.removeProperty('--te-bar-h');
    };
    // Written on the next frame, outside the observer callback: WebKit raises "ResizeObserver loop completed with
    // undelivered notifications" when a callback changes layout that is itself observed.
    barObserver = new ResizeObserver(() => requestAnimationFrame(publish));
    barObserver.observe(bar);
    publish();
  }

  // ---- go ----------------------------------------------------------------------------------------------------
  wireStore();
  if (!isNew && view.step === 'city' && !store.dest(view.destKey)) view = { step: 'route' };
  mountView();
  renderChrome();
  renderSave();
  setTab('plan');
  renderPreview();
  if (!isNew) {
    const hash = hashFor(view);
    if (location.hash !== hash) history.replaceState(history.state, '', hash);
  }

  // The F2 copy is compared with the trip once the device's own changes are back on it (they would read as a difference).
  connectOutbox(isNew ? '' : String(store.trip.id ?? ''), true, offerDraft);

  // Printing prints the plan (modules/printDoc.ts), laid out like the trip page, never the app: the document is built from the
  // trip as it is when printing starts, so unsaved edits are on the paper too.
  const printDoc = mountPrintDoc(() => {
    const trip = store.trip;
    if (!trip) return null;
    // The editor holds a leg's stops by client key; the document places a leg by the id of the stop it arrives at.
    const idOf = new Map(trip.destinations.map((d) => [d._key, d.id] as const));
    const transits = trip.transits.flatMap((l) => {
      const from = idOf.get(l.from_key);
      const to = idOf.get(l.to_key);
      return from === undefined || to === undefined ? [] : [{ ...l, from_destination_id: from, to_destination_id: to }];
    });
    return { ...trip, transits };
  });


  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (!leaving) { store.flush(); persistDraft(); }
    life.abort();
    barObserver?.disconnect();
    clearTimeout(typingTimer);
    if (snackTimer) { clearTimeout(snackTimer); snackTimer = null; }
    unsubs.forEach((f) => f());
    unsubs.length = 0;
    stopReadOnly?.();
    stopReadOnly = null;
    sheet?.destroy();
    sheet = null;
    mounted?.destroy();
    mounted = null;
    queue.dispose();
    printDoc.destroy();
    canvas?.destroy();
    canvas = null;
    map.destroy();
  }

  async function settleForLeave(): Promise<boolean> {
    if (leaving) return true; // the trip is gone: nothing to protect
    store.flush();
    await Promise.race([queue.idle(), new Promise<void>((r) => { setTimeout(r, SETTLE_MS); })]);
    const snap = queue.snapshot();
    return !store.hasUnsynced() && snap.pending === 0 && snap.status !== 'error' && snap.status !== 'offline';
  }

  return { store, go, dispose, settleForLeave };
}

export type { ETrip };
