import type * as Leaflet from 'leaflet';
import { t } from '@/i18n';
import { prefersReducedMotion } from './motion';
import '@/styles/map-focus.css';

/**
 * Day focus on a city map (docs/design/ux-redesign-v2/10-map-focus.md).
 *
 * The marker colour stays per day (it ties the swatch of the list to the map), but a dense city shows about 40
 * markers of 8 colours. Picking a day therefore no longer removes the other days: their markers are dimmed
 * (`is-dimmed` in map.css: faded, no pointer events, still in the tab order and still announced by their `alt`),
 * the picked day's markers come to the front (`is-day-focus`), its route is drawn, and the map fits its markers.
 * A visible "All days" button on the map goes back; it acts through the day chip, which stays the one source of truth.
 *
 * P-04 (production, 2026-12-17): with no day picked, every day's "1", "2", "3" showed at once and overlapped in dense
 * areas. A number only means something inside one day, so it is shown only there: with several days and none picked
 * the container carries `map-all-days` and the markers are small squares in their day's colour (the overview most map
 * apps show for a saved list); the dimmed days are small squares too. Picking a day brings its numbered squares back
 * at full size. A marker under the finger, the list's highlight or the keyboard focus always shows its number, and
 * the Leaflet icon box (the target) never shrinks. A one-day map keeps its numbers: nothing repeats there.
 */

type Marker = Leaflet.Marker;

export interface DayFocusOptions {
  center: Leaflet.LatLngExpression;
  zoom: number;
  /** Called after the markers change class (the declutter pass is cheap to redo and keeps leader lines in step). */
  onChange?: () => void;
  /** The "All days" button was pressed: clear the selection where it lives (the day chips). */
  onReset: () => void;
}

export interface DayFocus {
  /** A day key to focus, null for all days. */
  focus(dayKey: string | null): void;
  destroy(): void;
}

/** On the map container while several days show and none is picked: markers drawn as small unnumbered squares. */
export const ALL_DAYS_CLASS = 'map-all-days';

const CLOSE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function toggle(marker: Marker, cls: string, on: boolean): void {
  marker.getElement()?.classList.toggle(cls, on);
}

export function createDayFocus(
  L: typeof Leaflet, map: Leaflet.Map, markersByDay: Record<string, Marker[]>, opts: DayFocusOptions,
): DayFocus {
  let route: Leaflet.Polyline | null = null;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'map-focus-reset';
  button.hidden = true;
  button.innerHTML = CLOSE_ICON;
  const label = document.createElement('span');
  label.textContent = t('map.allDays');
  button.appendChild(label);
  button.addEventListener('click', () => opts.onReset());
  // The button sits inside the map container: keep a double press from also zooming the map.
  ['dblclick', 'mousedown', 'touchstart'].forEach((type) => button.addEventListener(type, (e) => e.stopPropagation()));
  map.getContainer().appendChild(button);

  const container = map.getContainer();
  const multiDay = Object.values(markersByDay).filter((list) => list.length > 0).length > 1;
  container.classList.toggle(ALL_DAYS_CLASS, multiDay);

  const clearRoute = (): void => {
    if (route) map.removeLayer(route);
    route = null;
  };

  const focus = (dayKey: string | null): void => {
    clearRoute();
    const picked = dayKey === null ? null : markersByDay[dayKey] ?? null;
    Object.entries(markersByDay).forEach(([key, list]) => {
      const isPicked = dayKey !== null && key === dayKey;
      list.forEach((m) => {
        toggle(m, 'is-dimmed', dayKey !== null && !isPicked);
        toggle(m, 'is-day-focus', isPicked);
      });
    });
    button.hidden = dayKey === null;
    container.classList.toggle(ALL_DAYS_CLASS, dayKey === null && multiDay);
    const animate = !prefersReducedMotion();
    if (dayKey === null) {
      map.setView(opts.center, opts.zoom, { animate });
    } else if (picked && picked.length > 0) {
      if (picked.length > 1) {
        route = L.polyline(picked.map((m) => m.getLatLng()), { className: 'day-focus-route', interactive: false }).addTo(map);
      }
      map.fitBounds(L.featureGroup(picked).getBounds().pad(0.3), { animate, maxZoom: 16 });
    }
    opts.onChange?.();
  };

  return {
    focus,
    destroy: () => {
      clearRoute();
      button.remove();
      container.classList.remove(ALL_DAYS_CLASS);
    },
  };
}
