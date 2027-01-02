/**
 * Local copy of the editor's unsaved work, so a login in the middle of editing does not lose it (F2).
 *
 * Sign in is a full-page trip to Keycloak: the page, its in-memory trip and the queued API calls are
 * gone when it comes back. Before the page goes away (and as soon as a save is refused with 401) the
 * editor writes a snapshot of the trip it shows into `sessionStorage`; after the reload the editor
 * compares that snapshot with the server's copy and offers to restore the difference.
 *
 * Rules (docs/design/SESSION-MANAGEMENT.md: tokens never touch storage):
 *  - the snapshot is built from an allowlist of editable fields: no token, no user id, no `is_public`
 *    (publishing is never restored silently);
 *  - one key per trip, versioned, limited to MAX_DRAFT_BYTES (over the limit nothing is stored);
 *  - `sessionStorage`: it dies with the tab, and logout removes it too (auth/clientState.ts);
 *  - cleared after a confirmed save, after Restore, and on an explicit Discard;
 *  - deletions are not restored: a draft only adds and changes, never removes server data.
 *
 * Pure apart from the storage handed in, so it is unit-tested (tests/trip-edit-draft.test.ts).
 */

import { t } from '@/i18n';
import type { ETrip, EDest, EDay, EActivity } from './model';
import type { EditorStore } from './store';
import { DRAFT_KEY_PREFIX } from '@/auth/clientState';

export const DRAFT_VERSION = 1;
/** UTF-16 units of the serialized snapshot; sessionStorage allows about 5 M, one trip must not take it all. */
export const MAX_DRAFT_BYTES = 200_000;
/** A draft older than this is not offered (the server copy has likely moved on). */
export const MAX_DRAFT_AGE_MS = 24 * 60 * 60 * 1000;

export interface DraftActivity {
  id: string; name: string; lat: unknown; lng: unknown; notes: string | null; time: string | null;
  maps_url: string | null; is_optional: boolean; is_generic: boolean;
  /** 0044; absent from drafts written before the address field. */
  address?: string | null;
}
export interface DraftDay { id: string; date: string; label: string | null; color_hex: string | null; activities: DraftActivity[] }
export interface DraftHotel { name: string; lat: unknown; lng: unknown; url: string | null }
export interface DraftDest {
  id: string; city_name: string; country: string; start_date: string | null; end_date: string | null;
  lat: unknown; lng: unknown; zoom_level: number | null; hotel: DraftHotel | null; days: DraftDay[];
}
export interface DraftTrip {
  name: string; description: string | null; start_date: string | null; end_date: string | null;
  cover_image_url: string | null; countries: string[]; destinations: DraftDest[];
}
export interface TripDraft { v: number; tripId: string; savedAt: number; trip: DraftTrip }

export type SaveDraftResult = 'saved' | 'too_large' | 'unavailable';

export function draftKey(tripId: string): string {
  return `${DRAFT_KEY_PREFIX}v${DRAFT_VERSION}.${tripId}`;
}

// ---- snapshot ---------------------------------------------------------------------------

export function snapshotTrip(t: ETrip): DraftTrip {
  return {
    name: t.name,
    description: t.description ?? null,
    start_date: t.start_date ?? null,
    end_date: t.end_date ?? null,
    cover_image_url: t.cover_image_url ?? null,
    countries: [...(t.countries ?? [])],
    destinations: t.destinations.map((d) => ({
      id: d.id, city_name: d.city_name, country: d.country, start_date: d.start_date ?? null, end_date: d.end_date ?? null,
      lat: d.lat ?? null, lng: d.lng ?? null, zoom_level: d.zoom_level ?? null,
      hotel: d.hotel ? { name: d.hotel.name, lat: d.hotel.lat ?? null, lng: d.hotel.lng ?? null, url: d.hotel.url ?? null } : null,
      days: d.days.map((day) => ({
        id: day.id, date: day.date, label: day.label ?? null, color_hex: day.color_hex ?? null,
        activities: day.activities.map((a) => ({
          id: a.id, name: a.name, lat: a.lat ?? null, lng: a.lng ?? null, notes: a.notes ?? null, time: a.time ?? null,
          maps_url: a.maps_url ?? null, is_optional: !!a.is_optional, is_generic: !!a.is_generic,
          ...(a.address ? { address: a.address } : {}),
        })),
      })),
    })),
  };
}

// ---- storage ------------------------------------------------------------------------------

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): DraftStorage | null {
  try { return window.sessionStorage; } catch { return null; }
}

export function saveDraft(tripId: string, trip: ETrip, now: number = Date.now(), storage: DraftStorage | null = defaultStorage()): SaveDraftResult {
  if (!storage || !tripId) return 'unavailable';
  const draft: TripDraft = { v: DRAFT_VERSION, tripId, savedAt: now, trip: snapshotTrip(trip) };
  const text = JSON.stringify(draft);
  if (text.length > MAX_DRAFT_BYTES) {
    // A stale smaller draft would now be older than the work on screen: drop it rather than offer it.
    clearDraft(tripId, storage);
    return 'too_large';
  }
  try {
    storage.setItem(draftKey(tripId), text);
    return 'saved';
  } catch {
    return 'unavailable'; // quota or blocked storage
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The stored draft for this trip, or null when absent, malformed, from another version or too old. */
export function loadDraft(tripId: string, now: number = Date.now(), storage: DraftStorage | null = defaultStorage()): TripDraft | null {
  if (!storage || !tripId) return null;
  try {
    const raw = storage.getItem(draftKey(tripId));
    if (raw === null || raw.length > MAX_DRAFT_BYTES) return null;
    const d: unknown = JSON.parse(raw);
    if (!isRecord(d) || d['v'] !== DRAFT_VERSION || d['tripId'] !== tripId || typeof d['savedAt'] !== 'number') return null;
    if (now - d['savedAt'] > MAX_DRAFT_AGE_MS) return null;
    const trip = d['trip'];
    if (!isRecord(trip) || typeof trip['name'] !== 'string' || !Array.isArray(trip['destinations'])) return null;
    return d as unknown as TripDraft;
  } catch {
    return null;
  }
}

export function clearDraft(tripId: string, storage: DraftStorage | null = defaultStorage()): void {
  if (!storage || !tripId) return;
  try { storage.removeItem(draftKey(tripId)); } catch { /* blocked storage: nothing to clear */ }
}

// ---- restore ----------------------------------------------------------------------------------

export interface RestoreStep {
  label: string;
  apply: () => void;
}

const norm = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const same = (a: unknown, b: unknown): boolean => norm(a) === norm(b);

function changed(draft: object, live: object, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const d = (draft as Record<string, unknown>)[k];
    if (!same(d, (live as Record<string, unknown>)[k])) out[k] = d ?? null;
  }
  return out;
}

const ACT_KEYS = ['name', 'time', 'notes', 'maps_url', 'address', 'is_optional', 'is_generic', 'lat', 'lng'];
const DEST_KEYS = ['city_name', 'country', 'start_date', 'end_date', 'zoom_level', 'lat', 'lng'];
const TRIP_KEYS = ['name', 'description', 'start_date', 'end_date', 'cover_image_url'];
const DAY_KEYS = ['label', 'color_hex'];
const isTemp = (id: string): boolean => id.startsWith('tmp-');

type ActivityInput = Parameters<EditorStore['addActivity']>[2];

function activityData(a: DraftActivity): ActivityInput {
  return {
    name: a.name, time: a.time, notes: a.notes, maps_url: a.maps_url, is_optional: a.is_optional, is_generic: a.is_generic,
    lat: a.lat as EActivity['lat'], lng: a.lng as EActivity['lng'],
    ...(a.address ? { address: a.address } : {}),
  };
}

/**
 * What differs between the draft and the trip the store holds now (the server's copy, freshly loaded):
 * changed fields of rows that exist on both sides and rows the draft added that the server does not have.
 * Rows only the server has are left alone.
 */
export function planRestore(draft: TripDraft, store: EditorStore): RestoreStep[] {
  const steps: RestoreStep[] = [];
  const trip = store.trip;
  const dt = draft.trip;

  const tripFields = changed(dt, trip, TRIP_KEYS);
  if (dt.countries.join(',') !== (trip.countries ?? []).join(',')) tripFields['countries'] = [...dt.countries];
  if (Object.keys(tripFields).length > 0) {
    steps.push({ label: t('editor.draft.step.trip'), apply: () => store.patchTrip(tripFields as Parameters<EditorStore['patchTrip']>[0], true) });
  }

  for (const dd of dt.destinations) {
    const live: EDest | undefined = isTemp(dd.id)
      ? trip.destinations.find((d) => d.city_name === dd.city_name && same(d.start_date, dd.start_date))
      : trip.destinations.find((d) => d.id === dd.id);
    if (!live) {
      if (!isTemp(dd.id)) continue; // deleted on the server meanwhile: not resurrected
      steps.push({ label: dd.city_name, apply: () => {
        const created = store.addDestination(
          { name: dd.city_name, country: dd.country, lat: dd.lat as number | null, lng: dd.lng as number | null },
          { start_date: dd.start_date, end_date: dd.end_date },
        );
        if (dd.hotel) store.setHotel(created._key, { name: dd.hotel.name, lat: dd.hotel.lat as number | null, lng: dd.hotel.lng as number | null, url: dd.hotel.url });
        for (const day of dd.days) {
          store.ensureDay(created._key, day.date);
          for (const a of day.activities) store.addActivity(created._key, day.date, activityData(a));
        }
      } });
      continue;
    }
    const liveKey = live._key;
    const destFields = changed(dd, live, DEST_KEYS);
    if (Object.keys(destFields).length > 0) {
      steps.push({ label: dd.city_name, apply: () => store.patchDestination(liveKey, destFields as Parameters<EditorStore['patchDestination']>[1], true) });
    }
    const hotel = dd.hotel;
    if (hotel && (!live.hotel || !same(hotel.name, live.hotel.name) || !same(hotel.url, live.hotel.url)
        || !same(hotel.lat, live.hotel.lat) || !same(hotel.lng, live.hotel.lng))) {
      steps.push({ label: t('editor.draft.step.hotel', { city: dd.city_name }), apply: () => store.setHotel(liveKey, { name: hotel.name, lat: hotel.lat as number | null, lng: hotel.lng as number | null, url: hotel.url }) });
    }
    for (const day of dd.days) planDay(steps, store, liveKey, live, day);
  }
  return steps;
}

function planDay(steps: RestoreStep[], store: EditorStore, destKey: string, liveDest: EDest, day: DraftDay): void {
  const liveDay: EDay | undefined = isTemp(day.id)
    ? liveDest.days.find((d) => d.date === day.date)
    : liveDest.days.find((d) => d.id === day.id);
  if (!liveDay) {
    if (!isTemp(day.id)) return; // deleted on the server meanwhile
    steps.push({ label: t('editor.draft.step.day', { date: day.date }), apply: () => {
      const created = store.ensureDay(destKey, day.date);
      if (created && (day.label !== null || day.color_hex !== null)) store.patchDay(created._key, { label: day.label, color_hex: day.color_hex });
      for (const a of day.activities) store.addActivity(destKey, day.date, activityData(a));
    } });
    return;
  }
  const dayKey = liveDay._key;
  const dayFields = changed(day, liveDay, DAY_KEYS);
  if (Object.keys(dayFields).length > 0) {
    steps.push({ label: t('editor.draft.step.day', { date: day.date }), apply: () => store.patchDay(dayKey, dayFields as Parameters<EditorStore['patchDay']>[1]) });
  }
  for (const a of day.activities) {
    const liveAct: EActivity | undefined = isTemp(a.id)
      ? liveDay.activities.find((x) => x.name === a.name)
      : liveDay.activities.find((x) => x.id === a.id);
    if (!liveAct) {
      if (!isTemp(a.id)) continue;
      steps.push({ label: a.name, apply: () => { store.addActivity(destKey, day.date, activityData(a)); } });
      continue;
    }
    const fields = changed(a, liveAct, ACT_KEYS);
    if (Object.keys(fields).length > 0) {
      const actKey = liveAct._key;
      steps.push({ label: a.name, apply: () => store.patchActivity(actKey, fields as Parameters<EditorStore['patchActivity']>[1], true) });
    }
  }
}

export function applyRestore(steps: RestoreStep[]): void {
  for (const s of steps) s.apply();
}
