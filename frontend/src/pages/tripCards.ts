/**
 * Dashboard trip cards and list states (loading skeleton, empty, slow, error).
 *
 * DOM builders only: dashboard.ts decides when each state is shown. Everything user-supplied
 * (name, description, city names, cover URL) is inserted as text or through a validated URL.
 */

import { HOME_HREF } from '@/auth/homeIntent';
import { t } from '@/i18n';
import { renderFailure, type Failure } from '@/modules/failure';
import type { ApiTrip } from '@/types';
import { setStyle, setText } from '@/modules/dom';
import { coverSourceOf, paintCover } from '@/modules/tripCover';
import { themeFromCover } from '@/modules/coverThemeFlag';
import { coverArt } from '@/modules/tripCoverArt';
import { buildTripStops, describeCounts, groupTrips, summarizeTrip, tripHref } from '@/modules/tripView';

// ---------------------------------------------------------------------------
// Cover
// ---------------------------------------------------------------------------

const MAX_ROUTE_CHIPS = 5;

/** Three squares in a column, the overflow glyph (inline SVG in currentColor, square like the rest; the button's name is its aria-label). */
const KEBAB_ICON =
  '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true" focusable="false"><rect x="10.5" y="4" width="3" height="3"/><rect x="10.5" y="10.5" width="3" height="3"/><rect x="10.5" y="17" width="3" height="3"/></svg>';

function buildCover(trip: ApiTrip, phaseLabel: string, phase: string): HTMLElement {
  // A calm generated cover, the same for the same name every time (modules/tripCoverArt.ts: a token colour and one of six flat
  // compositions, drawn in dashboard.css); an uploaded image sits on top of it, so a blocked or broken image still looks intentional.
  const cover = document.createElement('div');
  cover.className = 'trip-card-cover trip-card-cover--generated';
  const art = coverArt(trip.name);
  cover.dataset['art'] = String(art.shape);
  cover.dataset['tint'] = String(art.colour);
  setStyle(cover, '--cx', `${art.x}%`);

  // A photo the owner uploaded (fetched with the sign-in token, kept on this device) or a link; nothing until it is here.
  paintCover(cover, coverSourceOf(trip), { imageClass: 'trip-card-cover--image' });

  if (trip.is_public) {
    const badge = document.createElement('span');
    badge.className = 'trip-card-badge trip-card-badge--public';
    badge.textContent = t('cards.public');
    cover.appendChild(badge);
  }
  if (phase !== 'undated') {
    const badge = document.createElement('span');
    badge.className = 'trip-card-badge trip-card-badge--phase';
    setText(badge, phaseLabel);
    cover.appendChild(badge);
  }

  // The route in words (the first cities by name), on a quiet strip along the foot of the cover: more useful than initials, and it
  // reads the same over a photo or the generated art.
  const stops = buildTripStops(trip);
  if (stops.length > 0) {
    const route = document.createElement('ol');
    route.className = 'trip-card-route';
    stops.slice(0, MAX_ROUTE_CHIPS).forEach((s) => {
      const li = document.createElement('li');
      setText(li, s.name);
      route.appendChild(li);
    });
    if (stops.length > MAX_ROUTE_CHIPS) {
      const more = document.createElement('li');
      more.className = 'more';
      more.textContent = `+${stops.length - MAX_ROUTE_CHIPS}`;
      route.appendChild(more);
    }
    cover.appendChild(route);
  }
  return cover;
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

export interface TripCardOptions {
  /**
   * WP-16: with it the card gets a "More" button (Share, Duplicate, Delete) after View and Edit. Only the owner's own
   * list passes it; a card of "Shared with me" never has it (nothing there to share, copy or delete).
   */
  onManage?: (trip: ApiTrip, opener: HTMLElement) => void;
  /**
   * The trip the "happening now" banner already shows in full: its card is left out of the list, so the same trip
   * is not drawn twice one under the other. The banner carries its Open, Edit and More actions.
   */
  omitTripId?: string | number | null;
  /**
   * The list already says "No dates yet" in a heading over this card: the card then leaves out its own "Dates not set yet" line
   * (one message once, not twice). Set by `renderTripGroups` when the list has more than one group.
   */
  groupSaysUndated?: boolean;
}

export function renderTripCard(trip: ApiTrip, now: Date = new Date(), options: TripCardOptions = {}): HTMLElement {
  const sum = summarizeTrip(trip, now);

  const card = document.createElement('article');
  card.className = 'trip-card';
  card.dataset['phase'] = sum.phase;
  card.appendChild(buildCover(trip, sum.phaseLabel, sum.phase));
  themeFromCover(card, coverSourceOf(trip)); // VITE_FEATURE_COVER_THEME: the card's accent from its photo (off: nothing)

  const body = document.createElement('div');
  body.className = 'trip-card-body';

  const title = document.createElement('h3');
  title.className = 'trip-card-title';
  const link = document.createElement('a');
  link.className = 'trip-card-link';
  link.href = tripHref({ tripId: trip.id });
  setText(link, trip.name);
  title.appendChild(link);
  body.appendChild(title);

  if (trip.description) {
    const desc = document.createElement('p');
    desc.className = 'trip-card-desc';
    setText(desc, trip.description);
    body.appendChild(desc);
  }

  // One tidy line: dates, then the counts that mean something (a zero is left out). A trip with no stop at all says
  // so in words and names the next step, instead of "0 cities, 0 days, 0 places".
  const line = document.createElement('div');
  line.className = 'trip-card-line';
  // One dates line, or none: an undated trip under a "No dates yet" heading says it once, in the heading.
  if (sum.dateRange || !options.groupSaysUndated) {
    const dates = document.createElement('p');
    dates.className = 'trip-card-dates';
    setText(dates, sum.dateRange || t('cards.noDates'));
    line.appendChild(dates);
  }
  if (sum.cityCount > 0) {
    const meta = document.createElement('ul');
    meta.className = 'trip-card-meta';
    meta.setAttribute('aria-label', t('cards.glance'));
    const counts = [sum.cityCount, sum.dayCount, sum.placeCount];
    for (const text of describeCounts(sum).filter((_, i) => (counts[i] ?? 0) > 0)) {
      const li = document.createElement('li');
      li.textContent = text;
      meta.appendChild(li);
    }
    line.appendChild(meta);
  }
  if (line.childElementCount > 0) body.appendChild(line);
  if (sum.cityCount === 0) {
    const hint = document.createElement('p');
    hint.className = 'trip-card-desc trip-card-hint';
    setText(hint, t('cards.noStops'));
    body.appendChild(hint);
  }

  // Progress only where it says something: a trip with stops that is under way or finished. Never for an
  // empty trip. The phase badge on the cover says the same in words.
  const hasContent = sum.cityCount > 0;
  if ((sum.phase === 'active' || sum.phase === 'past') && hasContent) {
    const bar = document.createElement('div');
    bar.className = 'trip-card-progress';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', t('cards.progress', { name: trip.name }));
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(sum.progress ?? 0));
    bar.setAttribute('aria-valuetext', sum.phaseLabel);
    const fill = document.createElement('span');
    setStyle(fill, 'width', `${sum.progress ?? 0}%`);
    bar.appendChild(fill);
    body.appendChild(bar);
  }
  card.appendChild(body);

  // The whole card is the link to the trip (the title link is stretched over it), so there is no "View" button.
  const { onManage } = options;
  if (onManage) {
    // Everything else (Edit, Share, Duplicate, Delete) is behind ONE overflow button at the corner of the body: a 44 px square
    // above the title link's hit area, opening the same sheet as before (modules/tripActions.ts). No row of words under the card.
    const more = document.createElement('button');
    more.type = 'button';
    // Both class names: `trip-card-more` is the button's name everywhere (banner, specs); `trip-card-menu` is its corner look.
    more.className = 'trip-card-more trip-card-menu';
    more.setAttribute('aria-label', t('cards.moreNamed', { name: trip.name }));
    more.setAttribute('aria-haspopup', 'dialog');
    more.innerHTML = KEBAB_ICON;
    // The word stays for the accessible name and for a reader of the DOM; only the glyph is drawn.
    const word = document.createElement('span');
    word.className = 'sr-only';
    word.textContent = t('cards.more');
    more.appendChild(word);
    more.addEventListener('click', () => onManage(trip, more));
    body.appendChild(more);
    card.classList.add('trip-card--menu');
  } else {
    // No sheet for this card (a trip shared with me, or sharing is off): the one action it has stays a quiet word at the foot.
    const actions = document.createElement('div');
    actions.className = 'trip-card-actions';
    const edit = document.createElement('a');
    edit.href = `trip-edit.html?tripId=${encodeURIComponent(trip.id)}`;
    edit.className = 'trip-card-edit';
    edit.textContent = t('cards.edit');
    edit.setAttribute('aria-label', t('cards.editNamed', { name: trip.name }));
    actions.appendChild(edit);
    card.appendChild(actions);
  }

  return card;
}

/** The trips as dashboard sections (titles only when there is more than one group). */
export function renderTripGroups(grid: HTMLElement, trips: ApiTrip[], now: Date = new Date(), options: TripCardOptions = {}): void {
  const omit = options.omitTripId == null ? null : String(options.omitTripId);
  const groups = groupTrips(trips, now)
    .map((g) => ({ ...g, trips: g.trips.filter((x) => String(x.id) !== omit) }))
    .filter((g) => g.trips.length > 0);
  grid.innerHTML = '';
  for (const group of groups) {
    // Each group is its own grid, so a lone card in "Upcoming" is not left in one column of a grid shared with "Past".
    const section = document.createElement('section');
    section.className = 'trips-group';
    if (groups.length > 1) {
      const heading = document.createElement('h2');
      heading.className = 'trips-section-title';
      heading.textContent = group.title;
      section.appendChild(heading);
    }
    // The heading sits outside the cards' grid: a heading that spans every column would keep auto-fit from collapsing.
    const cards = document.createElement('div');
    cards.className = 'trips-group-cards';
    group.trips.forEach((trip) => cards.appendChild(renderTripCard(trip, now, { ...options, groupSaysUndated: groups.length > 1 && group.key === 'undated' })));
    section.appendChild(cards);
    grid.appendChild(section);
  }
}

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

function button(id: string, label: string, kind: 'primary' | 'secondary', onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = id;
  btn.className = `btn btn-${kind}`;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

/** Placeholders for the first cards; the same markup and size as the static ones in dashboard.html (WP-01). */
export const SKELETON_CARDS = 2;

export function renderSkeletonCards(grid: HTMLElement, count = SKELETON_CARDS): void {
  grid.innerHTML = '';
  grid.setAttribute('aria-busy', 'true');
  // Plain text, not a live region: the dashboard announces it from its own status region (#trips-status, D-12).
  const status = document.createElement('p');
  status.className = 'sr-only';
  status.textContent = t('cards.loading');
  grid.appendChild(status);
  for (let i = 0; i < count; i++) {
    const card = document.createElement('div');
    card.className = 'trip-card trip-card--skeleton';
    card.setAttribute('aria-hidden', 'true');
    const cover = document.createElement('div');
    cover.className = 'skeleton skeleton-cover';
    const body = document.createElement('div');
    body.className = 'trip-card-body';
    for (let l = 0; l < 3; l++) {
      const line = document.createElement('div');
      line.className = 'skeleton skeleton-line';
      body.appendChild(line);
    }
    card.append(cover, body);
    grid.appendChild(card);
  }
}

/** Banner above the skeleton when the API is slow: the request keeps going, the user may retry. */
export function showSlowNotice(grid: HTMLElement, onRetry: () => void): void {
  if (grid.querySelector('#trips-slow')) return;
  const notice = document.createElement('div');
  notice.id = 'trips-slow';
  notice.className = 'trips-notice';
  const text = document.createElement('span');
  text.textContent = t('cards.slow');
  notice.append(text, button('trips-slow-retry', t('common.tryAgain'), 'secondary', onRetry));
  grid.prepend(notice);
}

/**
 * No trips of your own, but invitations or shared trips are on the page (V4-01): one quiet line and the create button,
 * not the full "Plan your first trip" panel, so the invitations stay the first thing on the screen.
 */
export function renderNoOwnTrips(grid: HTMLElement, onCreate: () => void): void {
  grid.innerHTML = '';
  grid.removeAttribute('aria-busy');
  const box = document.createElement('div');
  box.className = 'trips-state trips-state--compact';
  const p = document.createElement('p');
  p.textContent = t('cards.noOwn');
  const actions = document.createElement('div');
  actions.className = 'trips-state-actions';
  actions.append(button('empty-state-create-btn', t('dashboard.newTrip'), 'secondary', onCreate));
  box.append(p, actions);
  grid.appendChild(box);
}

export function renderEmptyState(grid: HTMLElement, onCreate: () => void, demoHref = `${HOME_HREF}#demo`): void {
  grid.innerHTML = '';
  grid.removeAttribute('aria-busy');
  const empty = document.createElement('div');
  empty.className = 'trips-state trips-empty';

  const heading = document.createElement('h2');
  heading.textContent = t('cards.empty.title');
  const p = document.createElement('p');
  p.textContent = t('cards.empty.body');

  const actions = document.createElement('div');
  actions.className = 'trips-state-actions';
  const create = button('empty-state-create-btn', t('cards.empty.create'), 'primary', onCreate);
  const demo = document.createElement('a');
  demo.className = 'btn btn-secondary';
  demo.id = 'empty-state-demo-link';
  demo.href = demoHref;
  demo.textContent = t('cards.empty.demo');
  actions.append(create, demo);

  empty.append(heading, p, actions);
  grid.appendChild(empty);
}

/** F1: the address already belongs to an account with another sign-in; retrying can never help, so say so. */
export function renderAccountConflict(grid: HTMLElement): void {
  grid.innerHTML = '';
  grid.removeAttribute('aria-busy');
  const box = document.createElement('div');
  box.className = 'trips-state trips-error';
  box.id = 'trips-conflict';
  box.setAttribute('role', 'alert');
  const heading = document.createElement('h2');
  heading.textContent = t('cards.conflict.title');
  const p = document.createElement('p');
  p.textContent = t('cards.conflict.body');
  box.append(heading, p);
  grid.appendChild(box);
}

/**
 * The list could not be loaded: the shared failure piece (modules/failure.ts) with this screen's heading and note.
 * `failure` says which kind it was (no connection, server problem, rate limit with its wait); the retry button runs
 * the load again. Returns the piece so the caller can put the focus on it after a retry the person asked for.
 */
export function renderLoadError(
  grid: HTMLElement,
  onRetry: () => void,
  failure: Failure = { kind: 'network', retryAfterSec: null },
): HTMLElement {
  grid.innerHTML = '';
  grid.removeAttribute('aria-busy');
  const box = renderFailure({
    failure,
    heading: t('cards.error.title'),
    note: t('cards.error.safe'),
    onRetry,
    id: 'trips-error',
    className: 'trips-state trips-error',
    page: true,
    actionsClass: 'trips-state-actions',
    retryId: 'trips-retry-btn',
  });
  grid.appendChild(box);
  return box;
}
