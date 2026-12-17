/**
 * The place-search box: an ARIA combobox over a PlaceSearch. Used to add a
 * destination, a place to a day, a hotel, or to move a place's pin.
 *
 * Choosing an option calls the matching callback; the owner decides what a
 * place *means* (new city, new activity, new location of an existing one).
 */

import { plural, t as tr } from '@/i18n';
import { PlaceSearch, type LinkInfo, type SearchState } from '../placeSearch';
import type { Place } from '../model';
import type { PlaceKind } from '@/modules/placeKind';
import { h, icon, uid, clear } from './h';
import { withFieldAttrs } from '@/modules/formAttrs';
import { fitAboveKeyboard } from '@/modules/aboveKeyboard';
import { warmGeocoder } from '@/modules/geocoder';

/** The word each kind shows next to the address (modules/placeKind.ts): literal keys, so the catalog check sees them. */
const KIND_KEY = {
  station: 'editor.pb.kind.station',
  worship: 'editor.pb.kind.worship',
  museum: 'editor.pb.kind.museum',
  park: 'editor.pb.kind.park',
  castle: 'editor.pb.kind.castle',
  attraction: 'editor.pb.kind.attraction',
  viewpoint: 'editor.pb.kind.viewpoint',
  market: 'editor.pb.kind.market',
  shop: 'editor.pb.kind.shop',
  lodging: 'editor.pb.kind.lodging',
  food: 'editor.pb.kind.food',
  cafe: 'editor.pb.kind.cafe',
  town: 'editor.pb.kind.town',
  area: 'editor.pb.kind.area',
} as const satisfies Record<PlaceKind, string>;

const sameQuery = (a: string, b: string): boolean =>
  a.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase() === b.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

export interface PlaceBoxOptions {
  label: string;
  placeholder: string;
  hint?: string;
  /** Hide the visible label (still announced). */
  labelHidden?: boolean;
  search?: PlaceSearch;
  onPlace: (place: Place) => void;
  /** A pasted Google Maps link with coordinates. */
  onLink?: (point: { lat: number; lng: number }, url: string, info?: LinkInfo) => void;
  /** "Add “text” without a map location" — omit to hide that option. */
  onFreeText?: (text: string) => void;
  freeTextLabel?: (text: string) => string;
  /** Clear the box after a choice (default true). */
  clearOnPick?: boolean;
  inputId?: string;
}

export interface PlaceBox {
  el: HTMLElement;
  input: HTMLInputElement;
  focus(): void;
  clear(): void;
}

interface Option {
  id: string;
  node: HTMLElement;
  run: () => void;
}

export function splitLabel(label: string): { main: string; rest: string } {
  const parts = label.split(',').map((p) => p.trim()).filter(Boolean);
  return { main: parts[0] ?? label, rest: parts.slice(1).join(', ') };
}

export function createPlaceBox(opts: PlaceBoxOptions): PlaceBox {
  const search = opts.search ?? new PlaceSearch();
  const inputId = opts.inputId ?? uid('place');
  const listId = `${inputId}-list`;
  const statusId = `${inputId}-status`;
  let options: Option[] = [];
  let active = -1;
  let open = false;

  const input = h('input', {
    id: inputId,
    type: 'text',
    class: 'place-input',
    autocomplete: 'off',
    spellcheck: false,
    maxLength: 300,
    placeholder: opts.placeholder,
    attrs: {
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': 'false',
      'aria-controls': listId,
      'aria-describedby': statusId,
    },
  });
  withFieldAttrs(input, 'search');
  const clearBtn = h('button', { type: 'button', class: 'place-clear', hidden: true, title: tr('editor.pb.clear'), attrs: { 'aria-label': tr('editor.pb.clearSearch') } }, icon('close', 16));
  const list = h('ul', { id: listId, class: 'place-results', hidden: true, attrs: { role: 'listbox', 'aria-label': tr('editor.pb.suggestions', { label: opts.label }) } });
  const status = h('p', { id: statusId, class: 'place-status', attrs: { role: 'status' } });
  // Static (not animated) placeholder rows while the first answer is on its way; decorative, the status line says "Searching".
  const skeleton = h('div', { class: 'place-skeleton', hidden: true, attrs: { 'aria-hidden': 'true' } },
    h('span', { class: 'place-skeleton-row' }), h('span', { class: 'place-skeleton-row' }), h('span', { class: 'place-skeleton-row' }));
  // Offered when the search failed: the typed text stays, one press tries again.
  const retryBtn = h('button', { type: 'button', class: 'place-retry', hidden: true, text: tr('editor.pb.retry') });
  // How the search scope limited the answer ("Only places within 400 km of Madrid are shown"); empty = hidden.
  const notice = h('p', { class: 'place-notice', hidden: true });
  const label = h('label', { class: opts.labelHidden ? 'sr-only' : 'place-label', htmlFor: inputId, text: opts.label });
  const hint = opts.hint ? h('p', { class: 'form-hint', text: opts.hint }) : null;
  const root = h('div', { class: 'place-box' },
    label,
    h('div', { class: 'place-input-wrap' }, icon('search', 18), input, clearBtn),
    hint,
    notice,
    skeleton,
    list,
    status,
    retryBtn,
  );

  // With the on-screen keyboard up the list is scrolled and sized to end above it (modules/aboveKeyboard.ts); the
  // keyboard can also arrive after the results, so the fit repeats while the list is open and the viewport changes.
  const fit = (): void => fitAboveKeyboard(list, input);
  const setOpen = (v: boolean): void => {
    open = v;
    const wasHidden = list.hidden;
    list.hidden = !v || options.length === 0;
    input.setAttribute('aria-expanded', String(!list.hidden));
    if (list.hidden) { input.removeAttribute('aria-activedescendant'); list.style.maxHeight = ''; }
    if (list.hidden !== wasHidden) {
      const vv = window.visualViewport;
      if (list.hidden) vv?.removeEventListener('resize', fit);
      else vv?.addEventListener('resize', fit);
    }
    if (!list.hidden) fit();
  };

  const setActive = (i: number): void => {
    active = i;
    options.forEach((o, idx) => {
      o.node.classList.toggle('is-active', idx === i);
      o.node.setAttribute('aria-selected', String(idx === i));
    });
    if (i >= 0 && options[i]) {
      input.setAttribute('aria-activedescendant', options[i]!.id);
      options[i]!.node.scrollIntoView?.({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  };

  const finish = (): void => {
    if (opts.clearOnPick !== false) {
      input.value = '';
      clearBtn.hidden = true;
    }
    search.reset();
    options = [];
    status.textContent = '';
    setOpen(false);
  };

  const addOption = (node: HTMLElement, run: () => void): void => {
    const id = `${inputId}-opt-${options.length}`;
    node.id = id;
    node.setAttribute('role', 'option');
    node.setAttribute('aria-selected', 'false');
    node.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the input
    node.addEventListener('click', () => { run(); });
    options.push({ id, node, run });
    list.appendChild(node);
  };

  /** The last state drawn, so Enter can take the top row when it answers what is typed now. */
  let shown: SearchState = { status: 'idle' };
  /** How many rows at the top are places (or the pasted link): the ones Enter may take without a highlight. */
  let pickable = 0;

  const render = (s: SearchState): void => {
    shown = s;
    clear(list);
    options = [];
    active = -1;
    pickable = 0;
    let message = '';
    const text = input.value.trim();

    if (s.status === 'results' || (s.status === 'loading' && s.preview && s.preview.length > 0)) {
      const places = s.status === 'results' ? s.places : s.preview!;
      for (const place of places) {
        const { main, rest } = splitLabel(place.label);
        const kind = place.kind ? tr(KIND_KEY[place.kind]) : '';
        const small = [kind, rest].filter(Boolean).join(' · ');
        addOption(
          h('li', { class: 'place-option' }, icon('pin', 16), h('span', { class: 'place-option-text' }, h('strong', { text: main }), small ? h('small', { text: small }) : null)),
          () => { opts.onPlace(place); finish(); },
        );
      }
      if (s.status === 'results') pickable = places.length;
      message = s.status === 'results' ? plural('editor.pb.results', places.length) : tr('editor.pb.searching');
    } else if (s.status === 'link' && opts.onLink) {
      const { lat, lng, query, link } = s;
      addOption(
        h('li', { class: 'place-option' }, icon('pin', 16), h('span', { class: 'place-option-text' },
          h('strong', { text: tr('editor.pb.useLink') }), h('small', { text: `${lat.toFixed(4)}, ${lng.toFixed(4)}` }))),
        () => { opts.onLink!({ lat, lng }, query, link); finish(); },
      );
      pickable = 1;
      message = tr('editor.pb.linkFound');
    } else if (s.status === 'link' || s.status === 'badlink') {
      message = s.status === 'badlink'
        ? s.message ?? tr('editor.pb.badLink')
        : tr('editor.pb.linkUnsupported');
    } else if (s.status === 'loading') {
      message = tr('editor.pb.searching');
    } else if (s.status === 'empty') {
      message = tr('editor.pb.empty');
    } else if (s.status === 'error') {
      message = s.message;
    } else if (s.status === 'short' && text.length > 0) {
      message = tr('editor.pb.keepTyping');
    }

    if (opts.onFreeText && text.length >= 1 && s.status !== 'idle' && s.status !== 'loading' && s.status !== 'link' && s.status !== 'badlink') {
      const labelFn = opts.freeTextLabel ?? ((typed: string) => tr('editor.pb.freeText', { text: typed }));
      addOption(
        h('li', { class: 'place-option place-option--free' }, icon('plus', 16), h('span', { class: 'place-option-text' }, h('strong', { text: labelFn(text) }))),
        () => { opts.onFreeText!(text); finish(); },
      );
    }

    const note = s.status === 'results' || s.status === 'empty' ? s.notice ?? '' : '';
    notice.textContent = note;
    notice.hidden = note === '';
    list.setAttribute('aria-busy', String(s.status === 'loading'));
    skeleton.hidden = !(s.status === 'loading' && options.length === 0);
    retryBtn.hidden = s.status !== 'error';
    status.textContent = message;
    status.classList.toggle('is-error', s.status === 'error' || s.status === 'badlink');
    setOpen(options.length > 0);
  };

  /** True when the rows on screen are the answer to exactly what is in the box now, not to an earlier, shorter text. */
  const answersTyped = (s: SearchState): boolean =>
    (s.status === 'results' || s.status === 'link') && sameQuery(s.query, input.value);

  search.subscribe(render);

  input.addEventListener('input', () => {
    clearBtn.hidden = input.value === '';
    search.input(input.value);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      if (!options.length) return;
      e.preventDefault();
      if (!open) setOpen(true);
      setActive((active + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      if (!options.length) return;
      e.preventDefault();
      setActive(active <= 0 ? options.length - 1 : active - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (active >= 0 && options[active]) options[active]!.run();
      else if (answersTyped(shown) && pickable > 0 && options[0]) options[0]!.run(); // the keyboard's Go takes the top row
      else void search.submit(input.value);
    } else if (e.key === 'Escape') {
      if (open) { e.preventDefault(); e.stopPropagation(); setOpen(false); }
    }
  });
  root.addEventListener('focusout', (e) => {
    const next = (e as FocusEvent).relatedTarget as Node | null;
    if (!next || !root.contains(next)) setOpen(false);
  });
  input.addEventListener('focus', () => { warmGeocoder(); if (options.length) setOpen(true); });
  retryBtn.addEventListener('click', () => { void search.submit(input.value); input.focus(); });
  clearBtn.addEventListener('click', () => { input.value = ''; clearBtn.hidden = true; search.reset(); input.focus(); });

  return {
    el: root,
    input,
    focus: () => input.focus(),
    clear: () => { input.value = ''; clearBtn.hidden = true; search.reset(); },
  };
}
