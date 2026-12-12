/**
 * Where an existing trip opens in the editor when the address names no place (UX-03, 2026-12-12 audit): a link from the
 * dashboard, the trip page or the planner is `trip-edit.html?tripId=N` with no hash. Before, it always opened on the Route,
 * with the map at the whole world until it fitted the stops, and a trip of one city went through a list of one.
 *
 * The rule, first match wins:
 *   1. The address names a place (`#route`, `#city/<id>/<date>`...): that place. Never overridden.
 *   2. The day last edited in this trip on this device (WP-13, lastDay.ts) is a day of one of its stops: that stop, that day.
 *      The next place lands where the person was working.
 *   3. The trip has exactly one stop: that stop (its own day rule: first day with places, else the first day).
 *   4. Otherwise the Route: no stop yet ("Where to first?") or several stops and nothing says which one; the Route is the
 *      trip's own overview, its map framed on all the stops.
 *
 * A date shared by two stops (the day a person moves on) picks the stop that has places on that day, else the later one:
 * on a changeover day the person is arriving at the next city.
 *
 * Not "today's city while the trip is under way": during the trip the trip page has the Today card, and a rule that hangs on the
 * calendar would make the editor (and every fixture with dates) open somewhere else on the days a trip covers.
 *
 * Pure: the caller reads the hash and the remembered day.
 */
import { dayChips, type ETrip } from './model';

export type OpeningView = { step: 'route' } | { step: 'city'; destKey: string; date: string | null };

/** The stop of `trip` whose days include `date`, by the changeover rule above; null when no stop has that day. */
export function stopForDate(trip: Pick<ETrip, 'destinations'>, date: string | null): { destKey: string; date: string } | null {
  if (!date) return null;
  let found: { key: string; busy: boolean } | null = null;
  for (const dest of trip.destinations) {
    const chip = dayChips(dest).find((c) => c.date === date && !c.outOfRange);
    if (!chip) continue;
    const busy = chip.activityCount > 0;
    // Later stops win a tie, unless the earlier one has places that day and the later one does not.
    if (!found || busy || !found.busy) found = { key: dest._key, busy };
  }
  return found ? { destKey: found.key, date } : null;
}

export function openingView(
  trip: Pick<ETrip, 'destinations'>,
  signals: { lastDay: string | null },
): OpeningView {
  const remembered = stopForDate(trip, signals.lastDay);
  if (remembered) return { step: 'city', ...remembered };
  if (trip.destinations.length === 1) return { step: 'city', destKey: trip.destinations[0]!._key, date: null };
  return { step: 'route' };
}
