/**
 * "Duplicate" a trip (WP-16): the plan is read in full and written again as a new private trip through the one
 * all-or-nothing call that already exists, POST /api/trips/import (the AI planner's), so no new backend route is needed
 * and a failure leaves nothing half-made.
 *
 * What the copy carries, and what it does not, is the import's own rule (backend/src/validation/import.ts): dates,
 * countries, destinations (with their zoom), hotels (with their dates), days and places with notes, times, coordinates,
 * the address and the optional flag. It does NOT carry transport legs, the budget, saved links (a place's Maps link, a hotel's
 * link), the cover image, the "general area" flag, or any sharing: the copy is private and has no collaborators. The
 * words of the result say so (collab area: `dup.copied`, `dup.notCopied`). Pure data in, data out; the sheet shows it.
 */

import { getTrip, importTrip, type ImportedTrip } from '@/api/client';
import { t } from '@/i18n';
import type { ApiCoordinate, ApiTrip } from '@/types';
import type { DraftActivity, DraftDay, DraftDestination, TripDraft } from '@/types/aiDraft';

/** The limits of POST /trips/import (backend IMPORT_LIMITS): checked here first so the answer can say "too big" in words. */
export const COPY_LIMITS = { destinations: 20, daysPerDestination: 31, activitiesPerDay: 12, totalDays: 120, totalActivities: 600 } as const;

export type CopyProblem = 'empty' | 'tooBig';

const NAME_MAX = 255;

const num = (v: ApiCoordinate | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** "Japan 2027 (copy)", cut so the whole name still fits the 255 characters the server accepts. */
export function copyName(name: string): string {
  const full = t('dup.name', { name });
  if (full.length <= NAME_MAX) return full;
  const overflow = full.length - NAME_MAX;
  return t('dup.name', { name: name.slice(0, Math.max(1, name.length - overflow - 1)).trimEnd() });
}

/** The import body for a copy of `trip` (the full tree from GET /trips/:id), or the reason it cannot be copied. */
export function draftFromTrip(trip: ApiTrip): { draft: TripDraft } | { problem: CopyProblem } {
  const stops = trip.destinations ?? [];
  if (stops.length === 0) return { problem: 'empty' };
  if (stops.length > COPY_LIMITS.destinations) return { problem: 'tooBig' };

  let totalDays = 0;
  let totalPlaces = 0;
  const destinations: DraftDestination[] = [];
  for (const stop of stops) {
    const days: DraftDay[] = [];
    if (stop.days.length > COPY_LIMITS.daysPerDestination) return { problem: 'tooBig' };
    for (const day of stop.days) {
      if (day.activities.length > COPY_LIMITS.activitiesPerDay) return { problem: 'tooBig' };
      totalDays += 1;
      totalPlaces += day.activities.length;
      const activities: DraftActivity[] = day.activities.map((a) => ({
        name: a.name,
        time: a.time ?? null,
        notes: a.notes ?? null,
        is_optional: a.is_optional,
        lat: num(a.lat),
        lng: num(a.lng),
        ...(a.address ? { address: a.address } : {}),
      }));
      days.push({ date: day.date, label: day.label ?? null, activities });
    }
    destinations.push({
      city_name: stop.city_name,
      country: stop.country,
      start_date: stop.start_date ?? null,
      end_date: stop.end_date ?? null,
      lat: num(stop.lat),
      lng: num(stop.lng),
      zoom_level: stop.zoom_level ?? null,
      hotel: stop.hotel
        ? {
            name: stop.hotel.name,
            lat: num(stop.hotel.lat),
            lng: num(stop.hotel.lng),
            check_in_date: stop.hotel.check_in_date ?? null,
            check_out_date: stop.hotel.check_out_date ?? null,
          }
        : null,
      days,
    });
  }
  if (totalDays > COPY_LIMITS.totalDays || totalPlaces > COPY_LIMITS.totalActivities) return { problem: 'tooBig' };

  return {
    draft: {
      name: copyName(trip.name),
      description: trip.description ?? null,
      start_date: trip.start_date ?? null,
      end_date: trip.end_date ?? null,
      countries: [...(trip.countries ?? [])],
      destinations,
    },
  };
}

export class CopyRefused extends Error {
  constructor(public readonly problem: CopyProblem) {
    super(`copy refused: ${problem}`);
    this.name = 'CopyRefused';
  }
}

export interface CopyDeps {
  read?: (tripId: string) => Promise<ApiTrip>;
  write?: (draft: TripDraft) => Promise<ImportedTrip>;
}

/**
 * Read the trip, build the body and create the copy. Throws `CopyRefused` when the trip has nothing to copy or is over
 * the limits; any other error is the API's (the caller says it with modules/failure.ts). `stage` says which of the two
 * requests is running, for the progress line.
 */
export async function duplicateTrip(tripId: string, stage: (s: 'reading' | 'writing') => void = () => {}, deps: CopyDeps = {}): Promise<ImportedTrip> {
  stage('reading');
  const full = await (deps.read ?? getTrip)(tripId);
  const built = draftFromTrip(full);
  if ('problem' in built) throw new CopyRefused(built.problem);
  stage('writing');
  return (deps.write ?? importTrip)(built.draft);
}
