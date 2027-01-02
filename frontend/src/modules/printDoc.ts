/**
 * The printed trip: one document laid out for paper, built from the trip data (not from the screen), so the trip page
 * and the editor print the same thing: a cover block, every city and day in order, a time column, the full notes.
 *
 * It is a `.print-doc` element at the end of the body. On screen it is `display: none` (styles/print-doc.css), so it
 * is not in the accessibility tree either; in print the rest of the page is hidden and only this shows. It is
 * (re)built when printing starts, from the data as it is then (`beforeprint`, and the `print` media query for the
 * browsers and test tools that switch the medium without the event), and once up front so the logo is already loaded.
 *
 * The running header and the page numbers are `@page` margin boxes (Chromium 131+); a browser without them prints the
 * pages without that line, the content does not depend on it.
 */
import { intlLocale, t } from '@/i18n';
import { BRAND_LOGO_URL } from '@/components/Navbar';
import { isCollabVisibleEnabled } from '@/modules/collabVisibleFlag';
import { formatIsoDate } from '@/modules/dates';
import { sortDestinationsChronologically } from '@/modules/destinationOrder';
import { safeHttpUrl } from '@/modules/tripAdapter';
import { describeTransitName, describeTransitTimes, sortTransits } from '@/modules/transits';
import type { ApiTransit } from '@/types';

export interface PrintActivity {
  name: string;
  notes: string | null;
  time: string | null;
  is_optional: boolean;
  maps_url: string | null;
  /** 0044: the street address as typed; printed under the name, before the notes. */
  address?: string | null;
  order_index: number;
  added_by_name?: string;
  added_by_you?: boolean;
}
export interface PrintDay {
  date: string;
  label: string | null;
  order_index: number;
  activities: readonly PrintActivity[];
}
export interface PrintHotel {
  name: string;
  check_in_date: string | null;
  check_out_date: string | null;
}
/** A transit leg as the document needs it: the ApiTransit fields, nothing of its price (that is the owner's budget data). */
export type PrintTransit = Pick<ApiTransit, 'id' | 'from_destination_id' | 'to_destination_id' | 'mode' | 'carrier' | 'number' | 'from_place' | 'to_place' | 'depart_at' | 'arrive_at' | 'reference_code' | 'notes' | 'order_index'>;
export interface PrintDestination {
  /** Needed to place the legs that arrive here; absent on the demo. */
  id?: string;
  city_name: string;
  start_date: string | null;
  end_date: string | null;
  order_index: number;
  hotel?: PrintHotel | null;
  days: readonly PrintDay[];
}
export interface PrintTrip {
  name: string;
  description: string | null;
  start_date: string | null;
  end_date: string | null;
  is_public: boolean;
  public_slug: string | null;
  destinations: readonly PrintDestination[];
  transits?: readonly PrintTransit[];
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const short = (iso: string | null | undefined): string => formatIsoDate(iso, { day: 'numeric', month: 'short' }, intlLocale());
const full = (iso: string | null | undefined): string => formatIsoDate(iso, { day: 'numeric', month: 'short', year: 'numeric' }, intlLocale());

function range(start: string | null, end: string | null, withYear: boolean): string {
  const f = withYear ? full : short;
  if (start && end && start !== end) return `${f(start)} \u2013 ${f(end)}`;
  return f(start || end);
}

/** A stored map link as short readable text: host and the start of the path, never the whole query string. */
export function shortLink(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname === '/' ? '' : u.pathname;
    const text = u.host.replace(/^www\./, '') + path;
    return text.length > 34 ? `${text.slice(0, 33)}\u2026` : text;
  } catch {
    return url;
  }
}

/** The address of the trip's public page, without the scheme, or null when the trip is not public. */
export function publicTripUrl(trip: Pick<PrintTrip, 'is_public' | 'public_slug'>, base: string = window.location.href): string | null {
  if (!trip.is_public || !trip.public_slug) return null;
  const url = new URL('trip.html', base);
  url.search = `?slug=${encodeURIComponent(trip.public_slug)}`;
  url.hash = '';
  return url.href.replace(/^https?:\/\//, '');
}

function buildRow(a: PrintActivity): HTMLLIElement {
  const li = el('li', 'pd-row' + (a.is_optional ? ' is-optional' : ''));
  li.appendChild(el('span', 'pd-time', a.time ?? ''));
  const body = el('div', 'pd-what');
  const head = el('p', 'pd-line');
  head.appendChild(el('strong', 'pd-name', a.name));
  if (a.is_optional) head.appendChild(el('span', 'pd-tag', t('common.optional')));
  body.appendChild(head);
  // The address is what a taxi driver or a passer-by is shown: right under the name, in the body colour, before the notes.
  const address = a.address?.trim();
  if (address) body.appendChild(el('p', 'pd-address', address));
  if (a.notes) body.appendChild(el('p', 'pd-note', a.notes));
  // Said only when somebody else added the place: "Added by you" on every row is noise.
  if (a.added_by_name && !a.added_by_you && isCollabVisibleEnabled()) {
    body.appendChild(el('p', 'pd-meta', t('print.addedBy', { name: a.added_by_name })));
  }
  const link = safeHttpUrl(a.maps_url);
  if (link) {
    const p = el('p', 'pd-meta');
    const a2 = el('a', 'pd-link', shortLink(link));
    a2.href = link;
    p.append(`${t('print.mapLink')}: `, a2);
    body.appendChild(p);
  }
  li.appendChild(body);
  return li;
}

/** One leg: what it is, when, where from and to, the booking reference and the notes. */
function buildLeg(leg: PrintTransit, cityOf: ReadonlyMap<string, string>): HTMLLIElement {
  const li = el('li', 'pd-leg');
  const head = el('p', 'pd-line');
  head.appendChild(el('strong', 'pd-name', describeTransitName(leg)));
  const when = describeTransitTimes(leg);
  if (when) head.append(` \u00b7 ${when}`);
  li.appendChild(head);
  const from = leg.from_place?.trim() || cityOf.get(String(leg.from_destination_id)) || '';
  const to = leg.to_place?.trim() || cityOf.get(String(leg.to_destination_id)) || '';
  if (from && to) li.appendChild(el('p', 'pd-meta', t('print.legRoute', { from, to })));
  const ref = leg.reference_code?.trim();
  if (ref) li.appendChild(el('p', 'pd-meta', t('print.legReference', { code: ref })));
  if (leg.notes?.trim()) li.appendChild(el('p', 'pd-note', leg.notes.trim()));
  return li;
}

function buildDay(day: PrintDay): HTMLElement {
  const section = el('section', 'pd-day');
  const title = formatIsoDate(day.date, { weekday: 'long', day: 'numeric', month: 'long' }, intlLocale()) || day.label || day.date;
  section.appendChild(el('h3', 'pd-day-title', title));
  const rows = el('ol', 'pd-rows');
  const activities = day.activities.slice().sort((x, y) => x.order_index - y.order_index);
  if (activities.length === 0) rows.appendChild(el('li', 'pd-row pd-empty', t('print.emptyDay')));
  for (const a of activities) rows.appendChild(buildRow(a));
  section.appendChild(rows);
  return section;
}

function buildCity(dest: PrintDestination, legs: readonly PrintTransit[], cityOf: ReadonlyMap<string, string>): HTMLElement {
  const section = el('section', 'pd-city');
  const head = el('h2', 'pd-city-title');
  head.appendChild(el('span', 'pd-city-name', dest.city_name));
  const dates = range(dest.start_date, dest.end_date, false);
  if (dates) head.appendChild(el('span', 'pd-city-dates', dates));
  section.appendChild(head);
  const hotel = dest.hotel;
  if (hotel?.name) {
    const parts = [t('print.hotel', { name: hotel.name })];
    if (hotel.check_in_date) parts.push(t('print.checkIn', { date: short(hotel.check_in_date) }));
    if (hotel.check_out_date) parts.push(t('print.checkOut', { date: short(hotel.check_out_date) }));
    section.appendChild(el('p', 'pd-hotel', parts.join(' \u00b7 ')));
  }
  if (legs.length > 0) {
    const block = el('div', 'pd-legs');
    block.appendChild(el('h3', 'pd-legs-title', t('print.gettingHere')));
    const list = el('ul', 'pd-leg-list');
    for (const leg of legs) list.appendChild(buildLeg(leg, cityOf));
    block.appendChild(list);
    section.appendChild(block);
  }
  const days = dest.days.slice().sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.order_index - y.order_index));
  for (const day of days) section.appendChild(buildDay(day));
  return section;
}

/** The content of the document (everything but the logo, which stays put so it is already loaded when printing starts). */
export function buildPrintContent(trip: PrintTrip, base?: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const destinations = sortDestinationsChronologically(trip.destinations.map((d) => ({ ...d }))) as PrintDestination[];

  const cover = el('header', 'pd-cover');
  cover.appendChild(el('h1', 'pd-title', trip.name.trim() || t('print.untitled')));
  const dates = range(trip.start_date, trip.end_date, true);
  if (dates) cover.appendChild(el('p', 'pd-dates', dates));
  const cities = destinations.map((d) => d.city_name).filter(Boolean);
  if (cities.length) cover.appendChild(el('p', 'pd-cities', cities.join(' \u00b7 ')));
  if (trip.description) cover.appendChild(el('p', 'pd-desc', trip.description));
  const url = publicTripUrl(trip, base);
  if (url) cover.appendChild(el('p', 'pd-open', t('print.openInTplan', { url })));
  frag.appendChild(cover);

  if (destinations.length === 0) frag.appendChild(el('p', 'pd-empty', t('print.empty')));
  const cityOf = new Map<string, string>();
  for (const d of destinations) if (d.id !== undefined) cityOf.set(String(d.id), d.city_name);
  // Every leg is printed once, in the city it arrives in; a leg whose arrival city is gone goes after the last city.
  const legs = sortTransits(trip.transits ?? []);
  const placed = new Set<string>();
  for (const dest of destinations) {
    const here = dest.id === undefined ? [] : legs.filter((l) => String(l.to_destination_id) === String(dest.id));
    here.forEach((l) => placed.add(String(l.id)));
    frag.appendChild(buildCity(dest, here, cityOf));
  }
  const loose = legs.filter((l) => !placed.has(String(l.id)));
  if (loose.length > 0) {
    const block = el('section', 'pd-city');
    block.appendChild(el('h2', 'pd-city-title', t('print.otherTransport')));
    const list = el('ul', 'pd-leg-list');
    for (const leg of loose) list.appendChild(buildLeg(leg, cityOf));
    block.appendChild(list);
    frag.appendChild(block);
  }
  return frag;
}

/** A CSS string literal for the margin boxes: the trip name between quotes, whatever it contains. */
function cssString(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/["\\]/g, '\\$&');
  return `"${clean.length > 70 ? `${clean.slice(0, 69)}\u2026` : clean}"`;
}

function pageStyle(title: string): string {
  return [
    '@page { size: A4; margin: 18mm 15mm 18mm;',
    `  @top-left { content: ${cssString(title)}; font: 8pt sans-serif; color: #444; }`,
    '  @top-right { content: "TPlan"; font: 8pt sans-serif; color: #444; }',
    '  @bottom-right { content: counter(page) " / " counter(pages); font: 8pt sans-serif; color: #444; } }',
    '@page :first { @top-left { content: none; } @top-right { content: none; } }',
  ].join('\n');
}

export interface PrintDocHandle {
  /** Rebuild the document from the current data. */
  refresh(): void;
  destroy(): void;
}

/** Add the print document to the page and keep it current. `source` returns the trip as it is now, or null while there is none. */
export function mountPrintDoc(source: () => PrintTrip | null): PrintDocHandle {
  document.querySelectorAll('.print-doc, style[data-print-doc]').forEach((n) => n.remove());
  const root = el('div', 'print-doc');
  const mark = el('img', 'pd-mark');
  mark.src = BRAND_LOGO_URL;
  mark.alt = '';
  mark.width = 120;
  mark.height = 46;
  const body = el('div', 'pd-body');
  root.append(mark, body);
  const style = document.createElement('style');
  style.dataset['printDoc'] = '';
  document.body.appendChild(root);
  document.head.appendChild(style);

  const refresh = (): void => {
    const trip = source();
    body.textContent = '';
    if (!trip) {
      document.documentElement.removeAttribute('data-print-doc');
      return;
    }
    body.appendChild(buildPrintContent(trip));
    style.textContent = pageStyle(trip.name.trim() || t('print.untitled'));
    // Only now does the print stylesheet hide the page: with no document to show it keeps the old behaviour.
    document.documentElement.setAttribute('data-print-doc', '');
  };
  const mql = typeof window.matchMedia === 'function' ? window.matchMedia('print') : null;
  const onMedia = (e: MediaQueryListEvent): void => { if (e.matches) refresh(); };
  window.addEventListener('beforeprint', refresh);
  mql?.addEventListener?.('change', onMedia);
  refresh();

  return {
    refresh,
    destroy() {
      window.removeEventListener('beforeprint', refresh);
      mql?.removeEventListener?.('change', onMedia);
      root.remove();
      style.remove();
      document.documentElement.removeAttribute('data-print-doc');
    },
  };
}
