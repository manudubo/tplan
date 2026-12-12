/**
 * State machine behind the place-search box (destinations and activities):
 * debounced type-ahead, a client cache, stale-answer protection, and the three
 * ways a place can come in — a geocoder hit, a pasted Google Maps link, or a
 * point picked on the map.
 *
 * Rate limits: the proxy answers 20 searches/minute/user (1 req/s upstream), so
 * type-ahead waits for a pause (650 ms), needs 3+ characters, reuses answers it
 * already has, and the demo build (browser -> Nominatim directly, `direct`
 * mode) only searches on an explicit Enter / button press.
 */

import { t } from '@/i18n';
import {
  extractCoordsFromGoogleMapsUrl,
  isGoogleMapsUrl,
  searchNominatim,
  geocoderMode,
  type NominatimResult,
} from '@/modules/geocoder';
import { scopedSearch, type SearchOutcome, type SearchScope } from '@/modules/placeScope';
import { dedupeKey, dedupePlaces } from '@/modules/placeDedupe';
import { hitToPlace, type Place } from './model';

export type SearchState =
  | { status: 'idle' }
  /** Typed, but too short to search yet. */
  | { status: 'short' }
  /** `preview`: rows from an earlier, shorter search of the same scope that already match; shown until the answer lands. */
  | { status: 'loading'; query: string; preview?: Place[] }
  /** `notice`: how the scope limited the answer (shown inline), when it did. */
  | { status: 'results'; query: string; places: Place[]; notice?: string }
  | { status: 'empty'; query: string; notice?: string }
  | { status: 'error'; query: string; message: string }
  /** A pasted Google Maps link with coordinates in it. `link` is what a LinkReader found besides the point (WP-13). */
  | { status: 'link'; query: string; lat: number; lng: number; link?: LinkInfo }
  /** A pasted link we could not read coordinates from. `message` replaces the generic sentence (WP-13: short links). */
  | { status: 'badlink'; query: string; message?: string };

/** The name and the canonical URL a LinkReader found in a pasted link (null: none, so the caller falls back). */
export interface LinkInfo { name: string | null; url: string | null }

/**
 * A reader for pasted links that replaces the built-in one (modules/geocoder.ts). The add-place package (WP-13) installs its
 * stricter, wider reader once its code has loaded; until then, and with the switch off, the built-in one runs.
 * `read` answers the point (with name and URL), 'short' for a link only Google's server can expand, or null for no coordinates.
 */
export interface LinkReader {
  is(text: string): boolean;
  read(text: string): { lat: number; lng: number; name: string | null; url: string | null } | 'short' | null;
  /** Sentence shown for a short link. */
  shortMessage: string;
}

/** A search function may answer plain rows or rows plus an inline notice (see modules/placeScope.ts). */
/** `signal` is aborted when a newer search makes this one stale: pass it to fetch so the request is cancelled. */
export type SearchFn = (q: string, signal?: AbortSignal) => Promise<NominatimResult[] | SearchOutcome>;

export interface PlaceSearchOptions {
  search?: SearchFn;
  /**
   * Identifies the scope the search currently runs in (countries, city). Answers are cached per scope,
   * so changing the trip's countries or switching city never serves an answer from another scope.
   */
  scopeKey?: () => string;
  debounceMs?: number;
  minChars?: number;
  mode?: 'proxy' | 'direct';
  cacheSize?: number;
}

/** Pause in typing before a search starts. 650 ms before V4-05; the proxy holds 20 searches/min/user, so not lower. */
export const DEFAULT_DEBOUNCE_MS = 450;

/**
 * The error line for a failed search, by who failed (UX-01). An HTTP answer means the request got through, so the line
 * never says "check your connection" for it: 429 is too many searches, any other status is the place search service
 * (Nominatim, or our proxy in front of it) not answering. No answer at all (offline, timeout) keeps the connection line.
 */
export function searchErrorMessage(err?: unknown): string {
  const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
  if (typeof status !== 'number' || (typeof navigator !== 'undefined' && navigator.onLine === false)) return t('editor.search.error');
  return t(status === 429 ? 'editor.search.busy' : 'editor.search.serviceDown');
}

function normalize(q: string): string {
  return q.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export class PlaceSearch {
  private state: SearchState = { status: 'idle' };
  private listeners = new Set<(s: SearchState) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private inflight: AbortController | null = null;
  private cache = new Map<string, { places: Place[]; notice?: string }>();
  private readonly search: SearchFn;
  private readonly scopeKey: () => string;
  private readonly debounceMs: number;
  private readonly minChars: number;
  private readonly mode: 'proxy' | 'direct';
  private readonly cacheSize: number;
  private linkReader: LinkReader | null = null;

  constructor(opts: PlaceSearchOptions = {}) {
    this.search = opts.search ?? ((q, signal) => searchNominatim(q, { signal }));
    this.scopeKey = opts.scopeKey ?? (() => '');
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.minChars = opts.minChars ?? 3;
    this.mode = opts.mode ?? geocoderMode();
    this.cacheSize = opts.cacheSize ?? 50;
  }

  /** Install (or, with null, remove) the pasted-link reader of WP-13. */
  setLinkReader(reader: LinkReader | null): void {
    this.linkReader = reader;
  }

  private isLink(q: string): boolean {
    return this.linkReader ? this.linkReader.is(q) : isGoogleMapsUrl(q);
  }

  get current(): SearchState {
    return this.state;
  }

  subscribe(fn: (s: SearchState) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private set(state: SearchState): void {
    this.state = state;
    for (const fn of this.listeners) fn(state);
  }

  private cancelTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  /** Cancel the request in flight (a newer keystroke, a pick, a reset): nobody is waiting for its answer. */
  private abortInflight(): void {
    this.inflight?.abort();
    this.inflight = null;
  }

  /**
   * Rows of the longest earlier query of this scope that is a prefix of `q` and whose rows still match it: typing
   * "Kinkaku-ji" after "Kinkaku" shows the rows at once while the exact answer is on its way.
   */
  private previewFor(q: string): Place[] {
    const wanted = normalize(q);
    const needle = dedupeKey(q);
    const scope = `${this.scopeKey()}\u0000`;
    let best: { len: number; places: Place[] } | null = null;
    for (const [key, v] of this.cache) {
      if (!key.startsWith(scope)) continue;
      const cached = key.slice(scope.length);
      if (cached.length < this.minChars || cached.length >= wanted.length || !wanted.startsWith(cached)) continue;
      if (!best || cached.length > best.len) best = { len: cached.length, places: v.places };
    }
    return best ? best.places.filter((p) => dedupeKey(p.label).includes(needle)) : [];
  }

  /** Typing: updates the state, searches after a pause (proxy mode only). */
  input(text: string): void {
    this.cancelTimer();
    const q = text.trim();
    this.seq += 1; // any answer still in flight is now stale
    this.abortInflight();
    if (!q) { this.set({ status: 'idle' }); return; }
    if (this.isLink(q)) { this.resolveLink(q); return; }
    if (q.length < this.minChars) { this.set({ status: 'short' }); return; }
    const hit = this.cache.get(this.cacheKey(q));
    if (hit) { this.set(this.answer(q, hit)); return; }
    if (this.mode === 'direct') { this.set({ status: 'short' }); return; }
    // Never wait in silence: rows that already match, else a loading state, appear on the keystroke, the request follows the pause.
    const preview = this.previewFor(q);
    if (preview.length > 0) this.set({ status: 'loading', query: q, preview });
    else if (this.state.status !== 'results' && this.state.status !== 'loading') this.set({ status: 'loading', query: q });
    this.timer = setTimeout(() => { this.timer = null; void this.run(q); }, this.debounceMs);
  }

  /** Enter / the Search button: search now, whatever the mode. */
  submit(text: string): Promise<void> {
    this.cancelTimer();
    const q = text.trim();
    this.seq += 1;
    this.abortInflight();
    if (!q) { this.set({ status: 'idle' }); return Promise.resolve(); }
    if (this.isLink(q)) { this.resolveLink(q); return Promise.resolve(); }
    if (q.length < 2) { this.set({ status: 'short' }); return Promise.resolve(); }
    return this.run(q);
  }

  /** Forget the current results (a place was chosen). */
  reset(): void {
    this.cancelTimer();
    this.seq += 1;
    this.abortInflight();
    this.set({ status: 'idle' });
  }

  private resolveLink(q: string): void {
    if (this.linkReader) {
      const got = this.linkReader.read(q);
      if (got === 'short') this.set({ status: 'badlink', query: q, message: this.linkReader.shortMessage });
      else if (got) this.set({ status: 'link', query: q, lat: got.lat, lng: got.lng, link: { name: got.name, url: got.url } });
      else this.set({ status: 'badlink', query: q });
      return;
    }
    const c = extractCoordsFromGoogleMapsUrl(q);
    const lat = c ? Number(c.lat) : NaN;
    const lng = c ? Number(c.lng) : NaN;
    if (c && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
      this.set({ status: 'link', query: q, lat, lng });
    } else {
      this.set({ status: 'badlink', query: q });
    }
  }

  private cacheKey(q: string): string {
    return `${this.scopeKey()}\u0000${normalize(q)}`;
  }

  private answer(q: string, a: { places: Place[]; notice?: string }): SearchState {
    const notice = a.notice ? { notice: a.notice } : {};
    return a.places.length ? { status: 'results', query: q, places: a.places, ...notice } : { status: 'empty', query: q, ...notice };
  }

  private async run(q: string): Promise<void> {
    const key = this.cacheKey(q);
    const mine = ++this.seq;
    const cached = this.cache.get(key);
    if (cached) {
      this.set(this.answer(q, cached));
      return;
    }
    const preview = this.previewFor(q);
    this.set({ status: 'loading', query: q, ...(preview.length > 0 ? { preview } : {}) });
    const controller = new AbortController();
    this.inflight = controller;
    try {
      const out = await this.search(q, controller.signal);
      if (mine !== this.seq) return;
      const rows = Array.isArray(out) ? out : (out?.results ?? []);
      const notice = Array.isArray(out) ? undefined : out?.notice;
      const places = dedupePlaces((Array.isArray(rows) ? rows : []).map(hitToPlace).filter((p): p is Place => p !== null));
      const answered = { places, ...(notice ? { notice } : {}) };
      this.remember(key, answered);
      this.set(this.answer(q, answered));
    } catch (err) {
      if (mine !== this.seq) return; // stale or aborted: a newer search owns the state
      this.set({ status: 'error', query: q, message: searchErrorMessage(err) });
    } finally {
      if (this.inflight === controller) this.inflight = null;
    }
  }

  private remember(key: string, answered: { places: Place[]; notice?: string }): void {
    this.cache.set(key, answered);
    if (this.cache.size > this.cacheSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }
}

/**
 * The search used in the editor: unrestricted without a scope, otherwise limited by `scope()` as it is
 * at the moment of each search (the trip's countries can change between two keystrokes). Answers are
 * cached per scope.
 */
export function scopedPlaceSearch(scope?: () => SearchScope): PlaceSearch {
  if (!scope) return new PlaceSearch();
  return new PlaceSearch({
    search: (q, signal) => scopedSearch(q, scope(), (query, o) => searchNominatim(query, { ...o, signal })),
    scopeKey: () => {
      const s = scope();
      return JSON.stringify([s.center ? [s.center.lat, s.center.lng] : null, s.countrycodes]);
    },
  });
}
