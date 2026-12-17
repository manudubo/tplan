import * as L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { Activity, Day, Hotel } from '@/types';
import { getMapsUrl } from '@/data/maps';
import { createBaseMap, switchBaseMapTheme } from './baseMap';
import { DeclutteredMarker, declutterMarkers } from './declutter';
import { markerSpacingForZoom } from './markerScale';
import { createDirectionsUrl, announceToScreenReader } from './utils';
import DOMPurify from 'dompurify';
import { paintMarker } from '@/modules/markerColors';
import { selectDayAndFocusActivity } from './activityFocus';
import { t } from '@/i18n';
import { demoDayLabel } from './demoLabels';
import { attachMapExpand } from './mapExpand';
import { createDayFocus } from './dayFocus';
import { renderCityShell, moveHotelInfo, type CityShell } from './cityPage';
import { demoCity, demoText, placeKey } from './demoCity';

export { selectDayAndFocusActivity, legendItemFor, type FocusOptions, type FocusResult } from './activityFocus';

let currentTileLayer: L.TileLayer | null = null;

export { centerNavOnActive } from './nav';

export { moveHotelInfo };

function createMarkerIcon(label: string | number, color: string, isOptional = false): L.DivIcon {
  const markerClass = isOptional ? 'numbered-marker optional' : 'numbered-marker';
  const div = document.createElement('div');
  div.className = markerClass;
  paintMarker(div, color);
  div.textContent = String(label);
  return L.divIcon({
    className: 'custom-marker',
    html: div,
    iconSize: [28, 28],
    iconAnchor: [14, 14]
  });
}

function createHotelIcon(): L.DivIcon {
  return L.divIcon({
    className: 'custom-marker',
    html: '<div class="hotel-marker">H</div>',
    iconSize: [32, 32],
    iconAnchor: [16, 16]
  });
}

export function createPopupContent(activity: Activity, day: Day, mapsUrl: string | null, dayLabel: string = day.label): string {
  const optionalBadge = activity.optional ? `<span class="optional-badge">${t('demo.option', { label: activity.optional })}</span>` : '';
  let content = `<div class="day-label">${dayLabel}${optionalBadge}</div><h4>${activity.name}</h4>`;
  if (activity.notes) content += `<p>${activity.notes}</p>`;
  if (!activity.isGeneric && mapsUrl && activity.coords) {
    const directionsUrl = createDirectionsUrl(activity.coords);
    content += `<div class="popup-links"><a href="${mapsUrl}" target="_blank" rel="noopener" class="popup-link"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg><span>${t('demo.viewOnMaps')}</span></a><a href="${directionsUrl}" target="_blank" rel="noopener" class="popup-link directions"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M3 11l19-9-9 19-2-8-8-2z"/></svg><span>${t('demo.directions')}</span></a></div>`;
  }
  return DOMPurify.sanitize(content);
}

export function createHotelPopup(hotel: Hotel, mapsUrl: string | null): string {
  let content = `<h4>${hotel.name}</h4><p>${t('demo.accommodation')}</p>`;
  if (mapsUrl && hotel.coords) {
    const directionsUrl = createDirectionsUrl(hotel.coords);
    content += `<div class="popup-links"><a href="${mapsUrl}" target="_blank" rel="noopener" class="popup-link"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg><span>${t('demo.viewOnMaps')}</span></a><a href="${directionsUrl}" target="_blank" rel="noopener" class="popup-link directions"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M3 11l19-9-9 19-2-8-8-2z"/></svg><span>${t('demo.directions')}</span></a></div>`;
  }
  return DOMPurify.sanitize(content);
}

export function initCityMap(city: string): L.Map | null {
  // Same display copy as the list (P-01): names and notes in the app's language, stable keys for maps and deep links.
  const data = demoCity(city);
  if (!data) return null;

  // Day buttons, activity list and hotel card do not need Leaflet: main.ts draws them first, and this is a no-op then.
  const shell = renderCityShell(city);

  const { map, tileLayer } = createBaseMap('map', data.center, data.zoom);
  currentTileLayer = tileLayer;
  window.currentMap = map;
  window.currentTileLayer = currentTileLayer;
  const mapHost = document.querySelector<HTMLElement>('.map-container');
  if (mapHost) attachMapExpand(map, mapHost);

  const markersByDay: Record<string, L.Marker[]> = {};
  const allMarkers: DeclutteredMarker[] = [];
  const daySelector = shell?.daySelector ?? document.getElementById('day-selector');

  Object.entries(data.days).forEach(([dateKey, day]) => {
    markersByDay[dateKey] = [];
    day.activities.forEach((activity, idx) => {
      if (!activity.coords) return;
      const isOptional = !!activity.optional;
      const markerLabel = isOptional ? activity.optional! : (idx + 1);
      const markerColor = isOptional ? '#af52de' : day.color;
      const marker = new DeclutteredMarker(activity.coords, { icon: createMarkerIcon(markerLabel, markerColor, isOptional), alt: activity.name });
      const mapsUrl = getMapsUrl(placeKey(activity));
      marker.bindPopup(createPopupContent(activity, day, mapsUrl, demoDayLabel(dateKey, day.label)));
      markersByDay[dateKey].push(marker);
      allMarkers.push(marker);
    });
  });

  let hotelMarker: DeclutteredMarker | null = null;
  if (data.hotel?.coords) {
    const hotelMapsUrl = getMapsUrl(data.hotel.name);
    hotelMarker = new DeclutteredMarker(data.hotel.coords, { icon: createHotelIcon(), alt: data.hotel.name });
    hotelMarker.bindPopup(createHotelPopup(data.hotel, hotelMapsUrl)).addTo(map);
  }

  allMarkers.forEach(m => m.addTo(map));
  // Overlapping markers are nudged apart (A11Y-04 target-size); redo it when the zoom or the day filter changes.
  const declutter = (): void => { declutterMarkers(map, hotelMarker ? [hotelMarker, ...allMarkers] : allMarkers, markerSpacingForZoom(map.getZoom())); };
  declutter();
  // A pinch can end several zoom steps in quick succession: lay the markers out once per frame, not once per event.
  let declutterQueued = false;
  const queueDeclutter = (): void => {
    if (declutterQueued) return;
    declutterQueued = true;
    requestAnimationFrame(() => { declutterQueued = false; declutter(); });
  };
  map.on('zoomend', queueDeclutter);
  // The pass also keeps markers out from under the map controls (declutter.ts): their place changes with the map's
  // size (expand, rotate) and with the font that sizes the attribution once it has loaded.
  map.on('resize', queueDeclutter);
  void document.fonts?.ready.then(queueDeclutter);
  if (shell) bindDayFilter(shell, map, markersByDay, declutter);

  const hotelBtn = document.getElementById('hotel-btn');
  const hotelCoords = data.hotel?.coords;
  if (hotelBtn && hotelCoords) {
    hotelBtn.setAttribute('aria-label', t('city.centerHotel'));
    hotelBtn.addEventListener('click', () => map.setView(hotelCoords, 15));
  }

  // Deep link (?day=...&activity=...[&activityId=...]): select the day and focus the activity.
  // The URL is left as it is, so the link stays shareable and reload/back keep working.
  const urlParams = new URLSearchParams(window.location.search);
  const dayParam = urlParams.get('day');
  const activityParam = urlParams.get('activity');

  if (dayParam && activityParam) {
    // Wait for map to be fully initialized
    setTimeout(() => {
      // The stable key of the link to the name shown in the page's language (P-01); a shown name passes unchanged.
      selectDayAndFocusActivity(dayParam, demoText(activityParam), daySelector, map, data, markersByDay, {
        activityId: urlParams.get('activityId'),
      });
    }, 300);
  }

  announceToScreenReader(t('demo.loaded', { city: data.name, n: allMarkers.length }));
  return map;
}

/**
 * The map side of the day filter: the buttons and the list are already updated by cityPage.ts, so this only swaps the
 * other days' markers and moves the view (modules/dayFocus.ts). A day picked before the map loaded is applied at once.
 */
function bindDayFilter(
  shell: CityShell, map: L.Map, markersByDay: Record<string, L.Marker[]>, onMarkersChanged: () => void,
): void {
  const focus = createDayFocus(L, map, markersByDay, {
    center: shell.data.center,
    zoom: shell.data.zoom,
    onChange: onMarkersChanged,
    onReset: () => shell.daySelector?.querySelector<HTMLElement>('.day-btn.active')?.click(),
  });
  shell.onDayChange((dayKey) => focus.focus(dayKey));
  const already = shell.activeDay();
  if (already !== null) focus.focus(already);
}

export function updateMapTheme(): void {
  if (!window.currentMap || !window.currentTileLayer) return;
  window.currentTileLayer = switchBaseMapTheme(window.currentTileLayer);
}
