/**
 * "Where are you going?" in the create-trip dialog of the dashboard (audit 2026-12-12, REF-03 and UX-03; switch
 * VITE_FEATURE_DEST_FIRST, modules/destFirstFlag.ts).
 *
 * The field is a combobox over the editor's own place search (pages/trip-edit/placeSearch.ts: debounced type-ahead through
 * GET /api/geocode, its cache and its stale-answer guard), so the dialog and the editor find the same places. Choosing one
 * fills the trip name from the place and the start month ("Kyoto, March 2027"); the name stays a normal field the person can
 * change, and once they typed their own it is never overwritten. The dialog then creates the trip and adds this place as its
 * first stop (POST /trips, then POST /trips/:id/destinations), so the editor opens on that city.
 *
 * Loaded with the dialog (its own chunk, with its CSS): the dashboard's first load does not carry it.
 */
import { formatDay, plural, t } from '@/i18n';
import '@/i18n/areas/dashboard';
import '@/styles/createDest.css';
import { geocoderMode, warmGeocoder } from '@/modules/geocoder';
import { isIsoDate } from '@/modules/dates';
import type { PendingDestination } from '@/modules/pendingTrip';
import { fetchSuggestionCandidates, pickSuggestions, type SuggestionCandidate } from '@/modules/suggestions';
import { PlaceSearch, type SearchState } from './trip-edit/placeSearch';
import { LIMITS, type Place } from './trip-edit/model';

/** The trip name a place gives: "Kyoto" with no dates, "Kyoto, March 2027" once the trip has a start date. */
export function tripNameFor(city: string, startIso: string | null): string {
  const name = startIso && isIsoDate(startIso)
    ? t('createDest.autoName', { city, month: formatDay(startIso, { month: 'long', year: 'numeric' }) })
    : city;
  return name.slice(0, LIMITS.tripName);
}

/** What the editor needs to add the chosen place as the trip's first stop (the API's limits applied). */
export function toPendingDestination(place: Place): PendingDestination {
  return {
    city_name: place.name.slice(0, LIMITS.city),
    country: place.country.slice(0, LIMITS.country),
    lat: place.lat,
    lng: place.lng,
  };
}

export interface DestinationField {
  /** The place chosen from the list; null while none is, or once the text was changed after the choice. */
  chosen(): Place | null;
  /** What is typed in the field, trimmed. */
  text(): string;
  /** Show (or clear with null) the field's own error, with its aria-invalid state. */
  setError(message: string | null): void;
  focus(): void;
  /** Remove the listeners (the dashboard is torn down). */
  dispose(): void;
}

export interface DestinationFieldOptions {
  input: HTMLInputElement;
  list: HTMLElement;
  status: HTMLElement;
  error: HTMLElement;
  /** The trip name field: filled from the chosen place while the person has not typed a name of their own. */
  nameInput: HTMLInputElement;
  /** The start date field: its month goes into the filled-in name. */
  startInput: HTMLInputElement;
  /** Tests pass a search with a stubbed geocoder; the dialog uses the editor's, unrestricted (no trip, no countries yet). */
  search?: PlaceSearch;
  /** "Popular in Kyoto" (UX-03): filled once a place is chosen; absent, nothing is asked for. */
  popular?: HTMLElement;
  /** Where the popular places come from; default GET /api/suggestions (Wikidata through the backend, as the editor's city view). */
  fetchPopular?: (place: Place) => Promise<SuggestionCandidate[] | null>;
}

/** How many popular places the dialog names. Enough to recognise the place and see what is there; the city view has the rest. */
export const POPULAR_SHOWN = 5;

/**
 * UX-03, "Popular in Kyoto": a few well-known places of the chosen destination, under the field, so the person sees at once that
 * this is the place they mean and what is there. The list is the editor's own suggestions (GET /api/suggestions, the backend's
 * cached Wikidata proxy; the city view offers the same places with an Add button), so no new service. Plain text, not buttons:
 * nothing in it can be pressed. Nothing is shown when there is no answer, an empty one, or the choice changed meanwhile.
 */
function popularList(host: HTMLElement, fetchPopular: (place: Place) => Promise<SuggestionCandidate[] | null>): { show(place: Place | null): void } {
  let seq = 0;
  const hide = (): void => { host.hidden = true; host.replaceChildren(); };
  return {
    show(place) {
      const mine = ++seq;
      hide();
      if (!place) return;
      void fetchPopular(place).catch(() => null).then((candidates) => {
        if (mine !== seq || !candidates) return;
        const picked = pickSuggestions(candidates, [], POPULAR_SHOWN);
        if (picked.length === 0) return;
        const title = document.createElement('p');
        title.className = 'create-dest-popular-title';
        title.id = `${host.id || 'create-dest-popular'}-title`;
        title.textContent = t('createPopular.title', { city: place.name });
        const list = document.createElement('ul');
        list.className = 'create-dest-popular-list';
        list.setAttribute('role', 'list'); // a styled list keeps its list semantics in Safari
        list.setAttribute('aria-labelledby', title.id);
        for (const c of picked) {
          const li = document.createElement('li');
          li.textContent = c.name;
          list.append(li);
        }
        host.replaceChildren(title, list);
        host.hidden = false;
      });
    },
  };
}

function splitLabel(label: string): { main: string; rest: string } {
  const parts = label.split(',').map((p) => p.trim()).filter(Boolean);
  return { main: parts[0] ?? label, rest: parts.slice(1).join(', ') };
}

export function mountDestinationField(opts: DestinationFieldOptions): DestinationField {
  const { input, list, status, error, nameInput, startInput } = opts;
  const search = opts.search ?? new PlaceSearch();
  const popular = opts.popular
    ? popularList(opts.popular, opts.fetchPopular ?? ((p) => fetchSuggestionCandidates({ lat: p.lat, lng: p.lng, city: p.name })))
    : null;
  const life = new AbortController();
  const on = { signal: life.signal } as const;
  let chosen: Place | null = null;
  let places: Place[] = [];
  let active = -1;
  /** The name this field last wrote: a name still equal to it was not typed by the person, so it may follow the place. */
  let autoName = '';

  function syncName(): void {
    const next = chosen ? tripNameFor(chosen.name, startInput.value || null) : '';
    const current = nameInput.value;
    if (current !== '' && current !== autoName) return; // the person's own name: never overwritten
    autoName = next;
    if (current === next) return;
    nameInput.value = next;
    // As a typed value would: clears the name's own error and the form's sentence (dashboard.ts, wireCreateFormFeedback).
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function setOpen(open: boolean): void {
    list.hidden = !open || places.length === 0;
    input.setAttribute('aria-expanded', String(!list.hidden));
    if (list.hidden) { input.removeAttribute('aria-activedescendant'); active = -1; }
  }

  function setActive(i: number): void {
    active = i;
    Array.from(list.children).forEach((node, idx) => {
      node.classList.toggle('is-active', idx === i);
      node.setAttribute('aria-selected', String(idx === i));
    });
    const node = i >= 0 ? list.children[i] : undefined;
    if (node) {
      input.setAttribute('aria-activedescendant', node.id);
      (node as HTMLElement).scrollIntoView?.({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  function choose(place: Place): void {
    chosen = place;
    input.value = place.name;
    setError(null);
    places = [];
    search.reset(); // renders the idle state, which says what was chosen
    syncName();
    popular?.show(place);
  }

  function option(place: Place, i: number): HTMLElement {
    const { main, rest } = splitLabel(place.label);
    const li = document.createElement('li');
    li.className = 'create-dest-option';
    li.id = `${input.id}-opt-${i}`;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', 'false');
    const strong = document.createElement('strong');
    strong.textContent = main;
    li.append(strong);
    if (rest) {
      const small = document.createElement('small');
      small.textContent = rest;
      li.append(small);
    }
    li.addEventListener('mousedown', (e) => { e.preventDefault(); }); // the focus stays in the field
    li.addEventListener('click', () => { choose(place); input.focus(); });
    return li;
  }

  function render(s: SearchState): void {
    const shown = s.status === 'results' ? s.places : s.status === 'loading' ? s.preview ?? [] : [];
    places = shown;
    list.replaceChildren(...shown.map(option));
    list.setAttribute('aria-busy', String(s.status === 'loading'));
    let message = '';
    if (s.status === 'results') message = plural('createDest.results', shown.length);
    else if (s.status === 'loading') message = t('createDest.searching');
    else if (s.status === 'empty' || s.status === 'link' || s.status === 'badlink') message = t('createDest.empty');
    else if (s.status === 'error') message = t('createDest.searchFailed');
    else if (s.status === 'short' && input.value.trim() !== '') message = geocoderMode() === 'direct' ? t('createDest.pressEnter') : t('createDest.keepTyping');
    else if (s.status === 'idle' && chosen) message = t('createDest.chosen', { place: chosen.label });
    status.textContent = message;
    setOpen(document.activeElement === input);
  }

  function setError(message: string | null): void {
    error.textContent = message ?? '';
    error.hidden = !message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  const unsubscribe = search.subscribe(render);

  input.addEventListener('input', () => {
    setError(null);
    if (chosen && input.value !== chosen.name) {
      chosen = null;
      syncName(); // a name that only followed the old place is emptied with it
      popular?.show(null);
    }
    search.input(input.value);
  }, on);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (places.length === 0) return;
      e.preventDefault();
      setOpen(true);
      const n = places.length;
      setActive(e.key === 'ArrowDown' ? (active + 1) % n : active <= 0 ? n - 1 : active - 1);
    } else if (e.key === 'Enter') {
      // A place already chosen and the text unchanged: Enter sends the form, as in any other field.
      if (chosen && input.value === chosen.name && list.hidden) return;
      e.preventDefault();
      const pick = !list.hidden && active >= 0 ? places[active] : undefined;
      if (pick) choose(pick);
      else void search.submit(input.value);
    } else if (e.key === 'Escape' && !list.hidden) {
      // Closes the list, not the dialog.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  }, on);
  input.addEventListener('focus', () => { warmGeocoder(); setOpen(true); }, on);
  input.addEventListener('blur', () => { setOpen(false); }, on);
  for (const type of ['input', 'change'] as const) startInput.addEventListener(type, syncName, on);

  return {
    chosen: () => chosen,
    text: () => input.value.trim(),
    setError,
    focus: () => { input.focus(); },
    dispose: () => { life.abort(); unsubscribe(); search.reset(); popular?.show(null); },
  };
}
