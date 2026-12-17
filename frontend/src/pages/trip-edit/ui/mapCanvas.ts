/**
 * The map as a canvas (docs/design/MAP-CANVAS.md, roadmap ficha 10 step 4), a lazy chunk the editor loads only when
 * VITE_FEATURE_MAP_CANVAS is on and a city is shown. On the existing raster Leaflet map (the vector map stays out, see the
 * decision record in the design note):
 *
 * - Day chips over the map (a toolbar: Tab reaches it once, the arrows move between chips, Enter or Space shows a day). They
 *   mirror the city view's day tabs both ways: a chip calls the same `selectDate` as the row under the map did, and every
 *   preview render brings the chips up to date. The row under the map is hidden while the chips are there (one selector).
 * - "Add here": a long press (touch), a right click or the context-menu key on an empty point (ui/mapPress.ts) opens a small
 *   sheet: the point's name (GET /api/geocode/reverse; until it answers, or when it finds nothing, the editor's pinned-place
 *   name), "Add to <day>" and, with the place bank on, "Save as idea". A tap on a search result drawn on the map opens the
 *   same sheet with the result's name.
 * - With the place bank on, the trip's ideas (no day) are hollow squares, never numbered, never framed; their popup offers
 *   "Add to <day>" (the bank store's own schedule call, If-Match and Idempotency-Key through the outbox).
 * - Nothing it draws hides the focus (WCAG 2.4.11): a marker that takes the focus, or a popup that opens, under the chips is
 *   panned clear of them.
 *
 * Every action here has a list equivalent (WCAG 2.5.7): the day tabs, the add box and "Drop a pin", "Move to a day...".
 */

import '@/i18n/areas/mapcanvas';
import '@/styles/trip-edit-canvas.css';
import * as L from 'leaflet';
import { t as tr } from '@/i18n';
import { openSheet, type SheetHandle } from '@/modules/sheet';
import { prefersReducedMotion } from '@/modules/motion';
import { reverseGeocoder, type ReverseGeocoder } from '@/modules/reverseGeocode';
import { pinnedPlaceName } from '../model';
import { h } from './h';
import { installMapPress } from './mapPress';

export interface CanvasDay { date: string; label: string; color: string }
export interface CanvasPoint { name: string; lat: number; lng: number }

export interface CanvasCity {
  days: CanvasDay[];
  /** The day the map shows; null = every day. */
  shown: string | null;
  /** Where "Add" puts a place: the city view's day, or null when the city has no days yet. */
  addDay: { date: string; label: string } | null;
  canEdit: boolean;
  /** The place bank is on: "Save as idea" and the ideas' markers. */
  bank: boolean;
  ideas: Array<CanvasPoint & { key: string }>;
  results: Array<CanvasPoint & { label: string }>;
}

export interface CanvasHost {
  map: L.Map;
  /** The map's wrapper (`.te-map-wrap`): the chips are drawn in it, over the map. */
  wrap: HTMLElement;
  /** The cards under the map: their own day row is hidden while the chips are on the map. */
  cards: HTMLElement;
  selectDate(date: string | null): void;
  /** Add a place where it was pressed (or a search result): to the city view's day, or to the ideas. */
  add(place: CanvasPoint, to: 'day' | 'idea', from: 'press' | 'result'): boolean;
  /** Give an idea the city view's day. */
  schedule(ideaKey: string): boolean;
  isPicking(): boolean;
  /** Injectable for tests; the app's own reverse geocoder by default (null in a demo-only build). */
  reverse?: ReverseGeocoder | null;
}

export interface MapCanvas {
  readonly chips: HTMLElement;
  update(city: CanvasCity | null): void;
  /** The add sheet for a point, as a press opens it. `known`: a search result, whose name needs no lookup. */
  openAt(lat: number, lng: number, known?: { name: string }): void;
  destroy(): void;
}

/** Room kept between the chips and a marker or popup brought out from under them. */
const CLEAR_PX = 8;
/** Six decimals, as the editor stores a dropped pin. */
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

function ideaIcon(): L.DivIcon {
  const div = h('div', { class: 'numbered-marker te-idea-marker' });
  div.setAttribute('aria-hidden', 'true');
  return L.divIcon({ className: 'custom-marker', html: div, iconSize: [24, 24], iconAnchor: [12, 12] });
}

function resultIcon(): L.DivIcon {
  const div = h('div', { class: 'te-result-marker', text: '+' });
  div.setAttribute('aria-hidden', 'true');
  return L.divIcon({ className: 'custom-marker', html: div, iconSize: [28, 28], iconAnchor: [14, 14] });
}

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.width > 0 && b.width > 0 && a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left;
}

export function mountMapCanvas(host: CanvasHost): MapCanvas {
  const { map, wrap, cards } = host;
  const container = map.getContainer();
  const reverse = host.reverse === undefined ? reverseGeocoder() : host.reverse;
  let city: CanvasCity | null = null;
  let sheet: SheetHandle | null = null;
  let lookup: AbortController | null = null;
  let ghost: L.Marker | null = null;

  // ---- the day chips over the map ------------------------------------------------------------------------------------
  const chips = h('div', { class: 'te-map-days', id: 'te-map-days', hidden: true, attrs: { role: 'toolbar', 'aria-label': tr('mapcanvas.days'), 'aria-orientation': 'horizontal' } });
  wrap.append(chips);
  container.classList.add('te-map-canvas');
  // The map's description says how to add from it (the keys have no visible label): one more id on aria-describedby.
  const help = h('p', { class: 'sr-only', id: 'te-map-canvas-help', text: tr('mapcanvas.help') });
  wrap.append(help);
  const describedBy = (on: boolean): void => {
    const ids = (container.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== help.id);
    if (on) ids.push(help.id);
    if (ids.length) container.setAttribute('aria-describedby', ids.join(' '));
    else container.removeAttribute('aria-describedby');
  };

  const buttons = (): HTMLButtonElement[] => Array.from(chips.querySelectorAll<HTMLButtonElement>('button'));
  chips.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-day]');
    if (!btn) return;
    const day = btn.dataset['day']!;
    host.selectDate(day === '*' ? null : day);
  });
  chips.addEventListener('keydown', (e) => {
    const list = buttons();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    let to = -1;
    if (e.key === 'ArrowRight') to = Math.min(list.length - 1, i + 1);
    else if (e.key === 'ArrowLeft') to = Math.max(0, i - 1);
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = list.length - 1;
    if (to < 0) return;
    e.preventDefault();
    for (const b of list) b.tabIndex = -1;
    list[to]!.tabIndex = 0;
    list[to]!.focus();
  });
  // A chip that takes the focus is scrolled into the row (the row scrolls sideways when the days do not fit): never hidden.
  chips.addEventListener('focusin', (e) => {
    (e.target as HTMLElement).scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
  });

  let chipsSig = '';
  function renderChips(c: CanvasCity): void {
    const days = c.days.filter((d) => d.date !== '');
    chips.hidden = days.length === 0;
    cards.classList.toggle('te-cards--days-on-map', days.length > 0);
    const opts = [{ date: '*', label: tr('mapcanvas.allDays'), color: '' }, ...days];
    const shown = c.shown && days.some((d) => d.date === c.shown) ? c.shown : '*';
    const sig = JSON.stringify([opts, shown, document.documentElement.lang]);
    if (sig === chipsSig) return;
    chipsSig = sig;
    const hadFocus = chips.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset['day'] : undefined;
    chips.replaceChildren(...opts.map((o) => {
      const on = o.date === shown;
      const btn = h('button', { type: 'button', class: 'te-map-day', attrs: { 'data-day': o.date, 'aria-pressed': String(on) } },
        o.color ? h('span', { class: 'te-map-day-dot', attrs: { 'aria-hidden': 'true' } }) : null,
        h('span', { class: 'te-map-day-text', text: o.label }));
      if (o.color) btn.querySelector<HTMLElement>('.te-map-day-dot')!.style.setProperty('background', o.color);
      btn.classList.toggle('is-on', on);
      btn.tabIndex = on ? 0 : -1;
      return btn;
    }));
    if (hadFocus) buttons().find((b) => b.dataset['day'] === hadFocus)?.focus({ preventScroll: true });
  }

  // ---- focus never under the chips (WCAG 2.4.11) -------------------------------------------------------------------------
  function keepClear(el: Element | null | undefined): void {
    if (!el || chips.hidden) return;
    const bar = chips.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (!overlaps(bar, box)) return;
    map.panBy([0, -(bar.bottom - box.top + CLEAR_PX)], { animate: !prefersReducedMotion() });
  }
  const onFocusIn = (e: FocusEvent): void => {
    const t = e.target as HTMLElement;
    if (t.classList?.contains('leaflet-marker-icon')) keepClear(t);
  };
  container.addEventListener('focusin', onFocusIn);
  const onPopup = (e: L.PopupEvent): void => { keepClear(e.popup.getElement()); };
  map.on('popupopen', onPopup);

  // ---- ideas (hollow) and search results on the map ---------------------------------------------------------------------
  const ideasLayer = L.layerGroup().addTo(map);
  const resultsLayer = L.layerGroup().addTo(map);
  let ideasSig = '';
  let resultsSig = '';

  function ideaPopup(idea: CanvasPoint & { key: string }): HTMLElement {
    const day = city?.addDay ?? null;
    const add = city?.canEdit && day
      ? h('button', { type: 'button', class: 'btn btn-primary btn-small te-idea-add', text: tr('mapcanvas.addTo', { day: day.label }), attrs: { 'data-idea': idea.key } })
      : null;
    add?.addEventListener('click', () => {
      map.closePopup();
      host.schedule(idea.key);
    });
    return h('div', { class: 'te-idea-popup' },
      h('div', { class: 'day-label', text: tr('mapcanvas.ideaNoDay') }),
      h('h4', { text: idea.name }),
      add);
  }

  function renderIdeas(c: CanvasCity | null): void {
    const ideas = c?.bank ? c.ideas : [];
    const sig = JSON.stringify([ideas, c?.addDay ?? null, c?.canEdit ?? false, document.documentElement.lang]);
    if (sig === ideasSig) return;
    ideasSig = sig;
    ideasLayer.clearLayers();
    for (const idea of ideas) {
      const m = L.marker([idea.lat, idea.lng], { icon: ideaIcon(), title: idea.name, alt: idea.name, riseOnHover: true });
      m.bindPopup(() => ideaPopup(idea));
      m.addTo(ideasLayer);
      const el = m.getElement();
      el?.classList.add('te-idea-icon');
      el?.setAttribute('aria-label', tr('mapcanvas.idea', { name: idea.name }));
      if (el) el.dataset['idea'] = idea.key;
    }
  }

  function renderResults(c: CanvasCity | null): void {
    const results = c?.canEdit ? c.results : [];
    const sig = JSON.stringify(results);
    if (sig === resultsSig) return;
    resultsSig = sig;
    resultsLayer.clearLayers();
    for (const r of results) {
      const m = L.marker([r.lat, r.lng], { icon: resultIcon(), title: r.label, alt: r.name, riseOnHover: true, zIndexOffset: 500 });
      m.on('click', () => api.openAt(r.lat, r.lng, { name: r.name }));
      m.addTo(resultsLayer);
      const el = m.getElement();
      el?.classList.add('te-result-icon');
      el?.setAttribute('aria-label', tr('mapcanvas.result', { name: r.name }));
    }
  }

  // ---- the add sheet ------------------------------------------------------------------------------------------------------
  function closeSheet(): void {
    lookup?.abort();
    lookup = null;
    sheet?.close();
    sheet = null;
  }
  function clearGhost(): void {
    if (ghost) map.removeLayer(ghost);
    ghost = null;
  }

  function openAt(lat: number, lng: number, known?: { name: string }): void {
    const c = city;
    if (!c || !c.canEdit) return;
    closeSheet();
    const point = { lat: round6(lat), lng: round6(lng) };
    const canDay = c.addDay !== null;
    const canIdea = c.bank;
    clearGhost();
    ghost = L.marker([point.lat, point.lng], {
      icon: L.divIcon({ className: 'custom-marker', html: h('div', { class: 'te-press-marker', attrs: { 'aria-hidden': 'true' } }), iconSize: [20, 20], iconAnchor: [10, 10] }),
      interactive: false, keyboard: false,
    }).addTo(map);

    let name = known?.name ?? null;
    const status = h('p', { class: 'te-add-status', id: 'te-add-status', attrs: { role: 'status' } });
    const where = h('p', { class: 'te-add-where form-hint', text: `${point.lat.toFixed(4)}, ${point.lng.toFixed(4)}` });
    const body = h('div', { class: 'te-add-body' }, where, status, canDay ? null : h('p', { class: 'te-add-nodays', text: tr('mapcanvas.noDays') }));
    const go = (to: 'day' | 'idea'): void => {
      const final = name ?? pinnedPlaceName();
      closeSheet();
      host.add({ name: final, lat: point.lat, lng: point.lng }, to, known ? 'result' : 'press');
    };
    const ideaBtn = canIdea ? h('button', { type: 'button', class: 'btn btn-secondary', id: 'te-add-idea', text: tr('mapcanvas.saveIdea') }) : null;
    const dayBtn = canDay ? h('button', { type: 'button', class: 'btn btn-primary', id: 'te-add-day', text: tr('mapcanvas.addTo', { day: c.addDay!.label }) }) : null;
    ideaBtn?.addEventListener('click', () => go('idea'));
    dayBtn?.addEventListener('click', () => go('day'));
    const footer = ideaBtn || dayBtn ? h('div', { class: 'te-add-actions' }, ideaBtn, dayBtn) : undefined;

    sheet = openSheet({
      title: known?.name ?? tr('mapcanvas.sheetLooking'),
      body,
      footer,
      describedBy: 'te-add-status',
      className: 'te-add-sheet',
      initialFocus: () => dayBtn ?? ideaBtn,
      opener: document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : container,
      onClose: () => { lookup?.abort(); lookup = null; sheet = null; clearGhost(); },
    });

    if (known || !reverse) {
      if (!known) status.textContent = tr('mapcanvas.noName', { name: pinnedPlaceName() });
      return;
    }
    status.textContent = tr('mapcanvas.looking');
    const ac = new AbortController();
    lookup = ac;
    const title = sheet.element.querySelector<HTMLElement>('.jp-sheet__title');
    reverse(point.lat, point.lng, ac.signal).then((found) => {
      if (ac.signal.aborted) return;
      if (found) {
        name = found.name;
        if (title) title.textContent = found.name;
        status.textContent = tr('mapcanvas.found', { name: found.name });
      } else {
        status.textContent = tr('mapcanvas.noName', { name: pinnedPlaceName() });
      }
    }, () => {
      if (!ac.signal.aborted) status.textContent = tr('mapcanvas.noName', { name: pinnedPlaceName() });
    });
  }

  const stopPress = installMapPress(container, {
    enabled: () => city !== null && city.canEdit && !host.isPicking() && (city.addDay !== null || city.bank),
    onPress: (p) => {
      const r = container.getBoundingClientRect();
      const ll = map.containerPointToLatLng(L.point(p.x - r.left, p.y - r.top));
      openAt(ll.lat, ll.lng);
    },
  });

  const api: MapCanvas = {
    chips,
    update(next) {
      city = next;
      describedBy(next !== null && next.canEdit);
      if (!next) {
        chips.hidden = true;
        cards.classList.remove('te-cards--days-on-map');
        chipsSig = '';
        closeSheet();
      } else {
        renderChips(next);
      }
      renderIdeas(next);
      renderResults(next);
    },
    openAt,
    destroy() {
      closeSheet();
      clearGhost();
      stopPress();
      container.removeEventListener('focusin', onFocusIn);
      map.off('popupopen', onPopup);
      ideasLayer.remove();
      resultsLayer.remove();
      chips.remove();
      help.remove();
      describedBy(false);
      container.classList.remove('te-map-canvas');
      cards.classList.remove('te-cards--days-on-map');
    },
  };
  return api;
}
