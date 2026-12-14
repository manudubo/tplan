// What the planner agent may see of a trip (annex 13 (d), LLM02). A whitelist: ids, dates, names, labels, place
// notes and links, and row versions for If-Match. Never booking references or prices (transits), the budget, the
// public slug, collaborators, e-mails, authors or user ids: the agent cannot leak what it never reads.
import type { Db } from '../db';
import { getTripById } from '../db/queries/trips';
import type { PlaceView } from './schemas';

/** The fields the mapper reads. getTripById's result fits it; so does a plain JSON fixture in the evals. */
export interface RawTripForAgent {
  id: number;
  name: string;
  start_date: string | null;
  end_date: string | null;
  destinations: {
    id: number;
    city_name: string;
    country: string;
    start_date: string | null;
    end_date: string | null;
    hotel?: { name: string } | null;
    days: {
      id: number;
      date: string;
      label: string | null;
      activities: {
        id: number;
        name: string;
        time: string | null;
        notes: string | null;
        maps_url: string | null;
        is_optional: boolean;
        version: number;
      }[];
    }[];
  }[];
}

export interface AgentDay {
  dayId: number;
  destinationId: number;
  city: string;
  date: string;
  label: string | null;
  places: PlaceView[];
}

export interface AgentTripView {
  tripId: number;
  name: string;
  startDate: string | null;
  endDate: string | null;
  stops: { destinationId: number; city: string; country: string; startDate: string | null; endDate: string | null; hotel: string | null }[];
  days: AgentDay[];
}

/** Copies only the whitelisted fields, so a field added to the query later stays out until someone adds it here. */
export function toAgentTripView(t: RawTripForAgent): AgentTripView {
  const days: AgentDay[] = [];
  for (const d of t.destinations) {
    for (const day of d.days) {
      days.push({
        dayId: day.id,
        destinationId: d.id,
        city: d.city_name,
        date: day.date,
        label: day.label,
        places: day.activities.map((a) => ({
          placeId: a.id,
          dayId: day.id,
          name: a.name,
          time: a.time,
          notes: a.notes,
          link: a.maps_url,
          isOptional: a.is_optional,
          version: a.version,
        })),
      });
    }
  }
  return {
    tripId: t.id,
    name: t.name,
    startDate: t.start_date,
    endDate: t.end_date,
    stops: t.destinations.map((d) => ({
      destinationId: d.id,
      city: d.city_name,
      country: d.country,
      startDate: d.start_date,
      endDate: d.end_date,
      hotel: d.hotel?.name ?? null,
    })),
    days,
  };
}

/** Where the agent's read tools get the trip from. */
export interface TripReader {
  /** The trip as the agent may see it, or null when the caller has no access (or it does not exist). */
  readTrip(tripId: number): Promise<AgentTripView | null>;
}

/** The database reader: the same access rule as GET /api/trips/:id (owner or accepted collaborator), read only. */
export function dbTripReader(db: Db, userId: number): TripReader {
  return {
    async readTrip(tripId) {
      const trip = await getTripById(db, tripId, userId);
      return trip ? toAgentTripView(trip) : null;
    },
  };
}

/** A reader over one trip held in memory (tests, offline evals). Any other id reads as no access. */
export function staticTripReader(trip: RawTripForAgent): TripReader {
  return {
    async readTrip(tripId) {
      return tripId === trip.id ? toAgentTripView(trip) : null;
    },
  };
}
