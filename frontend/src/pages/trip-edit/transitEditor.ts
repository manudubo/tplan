/**
 * The editor's transit legs (TRANSIT-01): local state, validation and persistence of the legs
 * between two stops.
 *
 * Same model as the rest of the editor: every change is applied to `store.trip.transits` at once and
 * saved by the store's serial SaveQueue (a leg's POST always runs after the POSTs of the stops it
 * joins, because those were queued first). Field edits are debounced per leg and coalesced into one
 * PATCH; a leg with a blocking validation problem is kept on screen with its message and not sent.
 *
 * Dates: a leg's departure day is the last day of the stop it leaves and its arrival day is the first
 * day of the stop it reaches (plus one for an overnight leg); the user only types times of day. The
 * stored model is unchanged (`depart_at` / `arrive_at` timestamps, 00:00 meaning "no time"), and
 * `syncDates` re-derives the stored days whenever the stops' dates have moved.
 *
 * PII: a leg's booking reference is user data. It is only ever put in the request body; it never
 * reaches a queue label, an announcement or a log line. The same goes for the leg's price (budget data, owner
 * only): it travels as `price_minor` + `price_currency` in the body and nowhere else.
 */

import { t as tr } from '@/i18n';
import { formatAmountInput, moneyLocale, parseAmount, type ParseFailure } from '@/modules/money';
import type * as Client from '@/api/client';
import { SkipOp } from './saveQueue';
import { isTempId, keepVersion, newKey, newTempId, nextOrderIndex, versionArg, type EDest, type ETransit } from './model';
import {
  arriveDateOf, composeLegTime, departDateOf, describeTransitName, isNextDayArrival, timeOfDay, validateTransitFields,
  type TransitDraft, type TransitErrors,
} from '@/modules/transits';
import type { EditorStore } from './store';

export type TransitApi = Pick<typeof Client, 'createTransit' | 'updateTransit' | 'deleteTransit'>;

/** The fields a user edits; stops are fixed by where the leg sits in the route. */
export type TransitFields = Partial<Pick<ETransit, SavedField>>;

/** What the price inputs hold, besides the draft fields of the leg. */
export type PriceField = 'price_amount' | 'price_currency';
type SavedField = keyof TransitDraft | PriceField;
export type LegErrors = TransitErrors & Partial<Record<PriceField, string>>;

export interface TransitCheck {
  errors: LegErrors;
}

const PRICE_PARSE_MESSAGE: Readonly<Record<ParseFailure, string>> = {
  get empty() { return tr('editor.transit.priceNeedsAmount'); },
  get invalid() { return tr('editor.budget.parse.invalid'); },
  get too_many_decimals() { return tr('editor.budget.parse.decimals'); },
  get too_large() { return tr('editor.budget.parse.large'); },
  get not_positive() { return tr('editor.budget.parse.positive'); },
};

const DEBOUNCE_MS = 600;
const DEFAULT_MODE = 'train';
const DRAFT_KEYS: ReadonlyArray<SavedField> = [
  'mode', 'carrier', 'number', 'from_place', 'to_place', 'depart_at', 'arrive_at', 'reference_code', 'notes',
];

/** '' means "not set": the API wants null. */
function orNull(v: string): string | null {
  return v.trim() === '' ? null : v;
}

export class TransitEditor {
  private listeners = new Set<() => void>();
  private timers = new Map<string, { timer: ReturnType<typeof setTimeout>; fields: Set<string> }>();
  /** Edits made to a leg whose create call has not answered yet. */
  private awaiting = new Map<string, Set<string>>();
  /** Per leg: does it arrive the day after its destination stop starts? */
  private overnight = new Map<string, boolean>();
  /** Legs that exist only on screen: nothing was sent for them yet (V4-04: no empty record on the server). */
  private drafts = new Set<string>();

  constructor(private readonly store: EditorStore, private readonly api: TransitApi) {}

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private get legs(): ETransit[] {
    return this.store.trip.transits;
  }

  // ---- reading -----------------------------------------------------------------

  /** The legs that leave `destKey`, in route order. Legs whose other stop was removed are hidden. */
  from(destKey: string): ETransit[] {
    const keys = new Set(this.store.trip.destinations.map((d) => d._key));
    return this.legs
      .filter((t) => t.from_key === destKey && keys.has(t.to_key))
      .sort((a, b) => a.order_index - b.order_index);
  }

  /** City name of a stop by key ('' when it is gone). */
  destName(destKey: string): string {
    return this.store.dest(destKey)?.city_name ?? '';
  }

  find(key: string): ETransit | undefined {
    return this.legs.find((t) => t._key === key);
  }

  /** What the price box holds: the typed text, or the stored amount written the way the person types it ('' for no price). */
  amountOf(leg: ETransit): string {
    if (leg.price_amount !== null) return leg.price_amount;
    return leg.price_minor === null || leg.price_currency === '' ? '' : formatAmountInput(leg.price_minor, leg.price_currency, moneyLocale());
  }

  check(leg: ETransit): TransitCheck {
    const errors: LegErrors = { ...validateTransitFields(leg).errors };
    // The price is an amount and a currency together; both empty means no price.
    const amount = this.amountOf(leg).trim();
    if (amount !== '' || leg.price_currency !== '') {
      if (leg.price_currency === '') errors.price_currency = tr('editor.transit.priceNeedsCurrency');
      else {
        const parsed = parseAmount(amount, leg.price_currency, moneyLocale());
        if (!parsed.ok) errors.price_amount = PRICE_PARSE_MESSAGE[parsed.reason];
      }
    }
    return { errors };
  }

  // ---- dates derived from the stops ------------------------------------------------------

  /** The stops of a leg, or null when one is gone. */
  stops(leg: ETransit): { from: EDest; to: EDest } | null {
    const from = this.store.dest(leg.from_key);
    const to = this.store.dest(leg.to_key);
    return from && to ? { from, to } : null;
  }

  /** "Arrives the next day": remembered per leg (the stored day alone cannot tell once the stops move). */
  isOvernight(leg: ETransit): boolean {
    let v = this.overnight.get(leg._key);
    if (v === undefined) {
      const stops = this.stops(leg);
      v = !!stops && isNextDayArrival(leg.arrive_at, stops.to);
      this.overnight.set(leg._key, v);
    }
    return v;
  }

  /** The derived day each end of a leg falls on (null while its stop has no date). */
  derivedDates(leg: ETransit): { depart: string | null; arrive: string | null } {
    const stops = this.stops(leg);
    if (!stops) return { depart: null, arrive: null };
    return { depart: departDateOf(stops.from), arrive: arriveDateOf(stops.to, this.isOvernight(leg)) };
  }

  /**
   * Set the time of day of one end and/or the overnight flag. '' clears the time: the leg keeps its
   * day (stored at 00:00). Does nothing for an end whose stop has no date yet.
   */
  setTimes(key: string, change: { depart?: string; arrive?: string; nextDay?: boolean }): TransitCheck | null {
    const leg = this.find(key);
    if (!leg || !this.stops(leg)) return null;
    if (change.nextDay !== undefined) this.overnight.set(key, change.nextDay);
    const d = this.derivedDates(leg);
    const fields: TransitFields = {};
    if (change.depart !== undefined) {
      const v = composeLegTime(d.depart, change.depart);
      if (v !== null) fields.depart_at = v;
    }
    if (change.arrive !== undefined || change.nextDay !== undefined) {
      const v = composeLegTime(d.arrive, change.arrive ?? timeOfDay(leg.arrive_at));
      if (v !== null) fields.arrive_at = v;
    }
    return Object.keys(fields).length ? this.patch(key, fields) : this.check(leg);
  }

  /**
   * Follow the stops: a leg that has a day stored gets the day its stops now give it, keeping its
   * time of day and overnight flag; the change is saved like any other edit. A leg with no day, or
   * whose stop has no date, is left alone.
   */
  syncDates(): void {
    for (const leg of [...this.legs]) {
      const d = this.derivedDates(leg);
      const fields: TransitFields = {};
      if (leg.depart_at && d.depart) {
        const v = composeLegTime(d.depart, timeOfDay(leg.depart_at));
        if (v && v !== leg.depart_at) fields.depart_at = v;
      }
      if (leg.arrive_at && d.arrive) {
        const v = composeLegTime(d.arrive, timeOfDay(leg.arrive_at));
        if (v && v !== leg.arrive_at) fields.arrive_at = v;
      }
      if (Object.keys(fields).length) this.patch(leg._key, fields);
    }
  }

  // ---- unsynced work ---------------------------------------------------------------

  hasPending(): boolean {
    return this.timers.size > 0;
  }

  /**
   * Send the buffered edits now (step change, page hide). A draft with content is saved; an empty one is
   * dropped, so leaving the form never leaves an empty record behind.
   */
  flush(): void {
    for (const key of [...this.timers.keys()]) this.fire(key);
    for (const key of [...this.drafts]) this.settle(key, false);
  }

  // ---- drafts (V4-04) ------------------------------------------------------------------

  /** A draft is a leg that is on screen but not saved: it is created on the server only once it has content. */
  isDraft(key: string): boolean {
    return this.drafts.has(key);
  }

  /** Does the leg hold anything the person typed or chose? (The mode counts only when `withMode`.) */
  hasContent(leg: ETransit, withMode = false): boolean {
    const filled = (v: string | null): boolean => (v ?? '').trim() !== '';
    return filled(leg.carrier) || filled(leg.number) || filled(leg.from_place) || filled(leg.to_place)
      || filled(leg.depart_at) || filled(leg.arrive_at) || filled(leg.reference_code) || filled(leg.notes)
      || leg.price_currency !== '' || filled(leg.price_amount)
      || (withMode && leg.mode !== DEFAULT_MODE);
  }

  /**
   * "Done" on a draft: save it when it has content (or a chosen mode, since the person confirmed it),
   * remove it when it is empty. Returns what happened; a leg that is not a draft is untouched ('kept').
   */
  finish(key: string): 'saved' | 'discarded' | 'kept' {
    if (!this.drafts.has(key)) return 'kept';
    return this.settle(key, true) ? 'saved' : 'discarded';
  }

  /** "Cancel" on a draft: remove it, nothing was sent so there is nothing to undo. */
  cancel(key: string): void {
    if (this.drafts.has(key)) this.discard(key);
  }

  /** Save a draft that has content, drop an empty one. True when saved. */
  private settle(key: string, explicit: boolean): boolean {
    const leg = this.find(key);
    if (!leg) { this.drafts.delete(key); return false; }
    if (this.hasContent(leg, explicit)) { this.commit(leg); return true; }
    this.discard(key);
    return false;
  }

  private discard(key: string): void {
    const entry = this.timers.get(key);
    if (entry) { clearTimeout(entry.timer); this.timers.delete(key); }
    this.drafts.delete(key);
    this.awaiting.delete(key);
    this.drop(key);
  }

  // ---- changes ----------------------------------------------------------------------

  /** A new half-planned leg from `fromKey` to `toKey` (default: a train, no times). */
  add(fromKey: string, toKey: string): ETransit | null {
    const from = this.store.dest(fromKey);
    const to = this.store.dest(toKey);
    if (!from || !to || from === to) return null;
    const leg: ETransit = {
      id: newTempId(),
      _key: newKey('t'),
      from_key: fromKey,
      to_key: toKey,
      mode: DEFAULT_MODE,
      carrier: '',
      number: '',
      from_place: '',
      to_place: '',
      depart_at: '',
      arrive_at: '',
      reference_code: '',
      notes: '',
      price_minor: null,
      price_currency: '',
      price_amount: null,
      order_index: nextOrderIndex(this.legs),
    };
    this.legs.push(leg);
    this.drafts.add(leg._key);
    this.emit();
    return leg;
  }

  /** The first save of a draft: only now does the server hear about it. */
  private commit(leg: ETransit): void {
    if (!this.drafts.delete(leg._key)) return;
    const from = this.store.dest(leg.from_key);
    const to = this.store.dest(leg.to_key);
    this.store.queue.enqueue({
      label: tr('editor.op.addTransit', { from: from?.city_name ?? '', to: to?.city_name ?? '' }),
      run: async () => {
        const body = this.stopIds(leg);
        if (!body) throw new SkipOp('stop gone');
        const created = await this.api.createTransit(this.store.trip.id, {
          ...body,
          order_index: leg.order_index,
          ...this.bodyOf(leg, DRAFT_KEYS.filter((k) => !(k === 'price_amount' || k === 'price_currency') || leg.price_currency !== '')),
        } as Parameters<TransitApi['createTransit']>[1]);
        leg.id = String(created.id);
        keepVersion(leg, created);
        this.emit();
        // Edits typed while the create was in flight were held back: send them now that there is an id.
        const waiting = this.awaiting.get(leg._key);
        this.awaiting.delete(leg._key);
        if (waiting) this.enqueuePatch(leg._key, [...waiting] as SavedField[]);
      },
      onDrop: () => this.drop(leg._key),
    });
    this.emit();
  }

  /**
   * Apply typed values to a leg. Returns what is wrong with the leg now so the row can show it; a leg
   * with an error is kept locally and not sent until the error is fixed.
   */
  patch(key: string, fields: TransitFields): TransitCheck | null {
    const leg = this.find(key);
    if (!leg) return null;
    Object.assign(leg, fields);
    const result = this.check(leg);
    const entry = this.timers.get(key);
    if (entry) clearTimeout(entry.timer);
    const names = new Set(entry?.fields ?? []);
    for (const f of Object.keys(fields)) names.add(f);
    this.timers.set(key, { timer: setTimeout(() => this.fire(key), DEBOUNCE_MS), fields: names });
    return result;
  }

  private fire(key: string): void {
    const entry = this.timers.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.timers.delete(key);
    const leg = this.find(key);
    if (!leg) return;
    if (this.drafts.has(key)) {
      // A draft is saved once it has something in it; an empty one stays on screen, unsent.
      if (this.hasContent(leg)) this.commit(leg);
      return;
    }
    if (isTempId(leg.id)) {
      // Not created yet: the create op re-sends these once it has an id.
      const waiting = this.awaiting.get(key) ?? new Set<string>();
      for (const f of entry.fields) waiting.add(f);
      this.awaiting.set(key, waiting);
      return;
    }
    this.enqueuePatch(key, [...entry.fields] as SavedField[]);
  }

  private enqueuePatch(key: string, names: SavedField[]): void {
    const leg = this.find(key);
    if (!leg) return;
    this.store.queue.enqueue({
      label: tr('editor.op.saveTransit', { from: this.nameOf(leg.from_key), to: this.nameOf(leg.to_key) }),
      run: async () => {
        const live = this.find(key);
        if (!live) throw new SkipOp('deleted');
        if (!this.stopIds(live)) throw new SkipOp('stop gone');
        if (Object.keys(this.check(live).errors).length > 0) throw new SkipOp('invalid, not sent');
        if (isTempId(live.id)) throw new SkipOp('not created');
        const saved = await this.api.updateTransit(this.store.trip.id, live.id, this.bodyOf(live, names) as Parameters<TransitApi['updateTransit']>[2], ...versionArg(live));
        keepVersion(live, saved);
      },
    });
  }

  /** Remove a leg with the store's undo window (the DELETE is only sent when it closes). */
  remove(key: string): void {
    const i = this.legs.findIndex((t) => t._key === key);
    if (i < 0) return;
    const leg = this.legs[i]!;
    const entry = this.timers.get(key);
    if (entry) { clearTimeout(entry.timer); this.timers.delete(key); }
    this.awaiting.delete(key);
    this.legs.splice(i, 1);
    this.emit();
    if (this.drafts.delete(key)) return; // never sent: nothing to undo or delete
    const label = tr('editor.transit.legTitle', { name: describeTransitName(leg), from: this.nameOf(leg.from_key), to: this.nameOf(leg.to_key) });
    this.store.deferDelete(label, () => {
      this.legs.splice(Math.min(i, this.legs.length), 0, leg);
      this.emit();
    }, () => {
      this.store.queue.enqueue({
        label: tr('editor.op.removeTransit'),
        run: async () => {
          // Never created (removed before its create ran): nothing to delete.
          if (isTempId(leg.id)) throw new SkipOp('never saved');
          await this.api.deleteTransit(this.store.trip.id, leg.id, ...versionArg(leg));
        },
      });
    });
  }

  private drop(key: string): void {
    const i = this.legs.findIndex((t) => t._key === key);
    if (i >= 0) { this.legs.splice(i, 1); this.emit(); }
  }

  // ---- request bodies ------------------------------------------------------------------

  private nameOf(destKey: string): string {
    return this.store.dest(destKey)?.city_name ?? tr('editor.stopFallback');
  }

  /** Server ids of both stops, or null when one is gone or not created yet. */
  private stopIds(leg: ETransit): { from_destination_id: number; to_destination_id: number } | null {
    const from: EDest | undefined = this.store.dest(leg.from_key);
    const to: EDest | undefined = this.store.dest(leg.to_key);
    if (!from || !to || isTempId(from.id) || isTempId(to.id)) return null;
    return { from_destination_id: Number(from.id), to_destination_id: Number(to.id) };
  }

  private bodyOf(leg: ETransit, names: ReadonlyArray<SavedField>): Record<string, string | number | null> {
    const body: Record<string, string | number | null> = {};
    for (const name of names) {
      if (name === 'price_amount' || name === 'price_currency') continue;
      body[name] = name === 'mode' ? leg.mode : orNull(leg[name]);
    }
    // The API takes the price whole: an amount in minor units and a currency, both null to clear it.
    if (names.includes('price_amount') || names.includes('price_currency')) {
      const parsed = leg.price_currency === '' ? null : parseAmount(this.amountOf(leg), leg.price_currency, moneyLocale());
      body['price_minor'] = parsed?.ok ? parsed.value : null;
      body['price_currency'] = parsed?.ok ? leg.price_currency : null;
    }
    return body;
  }
}
