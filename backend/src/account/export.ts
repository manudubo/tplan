import { asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db';
import {
  activities,
  bankPlaces,
  days,
  destinations,
  pendingEmailInvitations,
  tripBudgets,
  tripCalendarFeeds,
  tripCollaborators,
  tripExpenses,
  tripFxRates,
  tripInviteLinks,
  transits,
  trips,
} from '../db/schema';
import type { User } from '../db/queries/users';
import { getInvitationBlocks } from '../db/queries/invitation-blocks';
import { getCoversForExport } from '../db/queries/covers';

/**
 * The data export of one account (ACC-01, docs/design/ACCOUNT-DELETION.md section 8; owner decision 4:
 * JSON only, without the share slug).
 *
 * What is in it: the profile the person wrote or the identity provider gave us (e-mail, name, creation time,
 * preferences) and every trip with its destinations, hotel, days and activities, in the order the app
 * shows them. What is deliberately NOT in it: internal ids, the Keycloak id, the security epoch, one-time
 * codes, anything about passwords or passkeys (Keycloak does not release credentials), and the share
 * slug (a capability link: the export says only whether the trip is shared). Everything is selected by the
 * caller's own user id, so another person's rows cannot appear.
 *
 * Version 2 adds, per trip: the legs between stops (`transits`, with the stops as indexes into `destinations`
 * and their city names), the owner's budget (base currency, expenses, exchange rates), the collaborators as
 * role, status and dates only (no names or e-mail addresses: those belong to other people, who are not
 * the account holder; the app shows them to the owner) and the state of the private calendar link (`calendar_feed`:
 * whether it is on and when it was made or renewed, never its token, a capability like the share slug).
 *
 * Version 3 adds `account.collaboration`: the person's own invitation settings (`block_all_invitations`,
 * `collab_emails`) and their block list as `blocked_owners` (display name and date only, the same name the app
 * showed them on the invitation; never an e-mail address, a user id or the block's own id). The names of other
 * people are included only because this person already saw them; nothing that identifies the owner beyond that.
 *
 * Version 4 adds the budget-to-leg relationship: a leg's optional price (`price_minor` in minor units and
 * `price_currency`) and, on each budget expense, `transit`: the index of the leg it pays for in the same trip's
 * `transits` (null when none), the same convention as `from_stop`.
 *
 * Version 5 adds, per trip that has an uploaded cover picture, `cover`: its `content_type` (image/webp or image/jpeg),
 * `version` (the 16 hex digits the app uses as cache key), `size` in bytes and `data_base64` (the picture itself,
 * standard base64 on one line, at most about 160 KB of text each). A trip without an uploaded cover has no `cover` key
 * at all (not null), so a reader can tell "none" from "not exported". Only trips the person owns are listed, so a cover
 * of a trip shared with them never appears. Size: a cover is at most 120 000 bytes and the owner's covers at most
 * 20 MiB in total (COVER_QUOTA_BYTES), so the base64 of all of them is at most 20 MiB * 4/3 = 26.7 MiB; MAX_EXPORT_BYTES
 * leaves room for the text on top. The unrelated `cover_image_url` link stays as it was.
 *
 * Version 6 adds, per trip, `bank`: the ideas of the place bank (0039, docs/design/PLACE-BANK.md), the places that have
 * no day yet, in the order they were added, with the same fields as a place (name, coordinates, notes, Maps link). A trip
 * without ideas has `bank: []`.
 *
 * Version 7 adds, per trip, the invitations of docs/design/INVITATIONS.md (0040): `email_invitations`, the invitations
 * to an address without an account yet, as role, dates and when the invitation e-mail went out (`emailed_at`, null when
 * none did), never the address (it belongs to someone else); and `invite_links`, the invite links the owner made, as role,
 * `max_uses`, `uses`, dates and `revoked`, never the token (only its hash is stored, and the hash is a lookup key).
 * Version 7 also adds, on each idea of `bank`, `stop`: the index of the city it is for in the same trip's `destinations` (0043),
 * or null for an idea of the whole trip, the same convention as a leg's `from_stop`.
 *
 * Version 8 adds, on each place of a day's `activities`, `address`: the street address as the person typed it, or null
 * (0044).
 *
 * `version` is bumped on any change to this shape that a reader of old files would notice.
 */
export const EXPORT_FORMAT = 'travelmap-export';
export const EXPORT_VERSION = 8;
/**
 * Above this the export is refused (413): a safeguard against an unbounded response, not a limit anyone meets.
 * 32 MiB = the worst case of the cover pictures (20 MiB quota as base64, 26.7 MiB) plus about 5 MiB for the trip text.
 */
export const MAX_EXPORT_BYTES = 32 * 1024 * 1024;

const num = (v: string | null): number | null => (v === null ? null : Number(v));
const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());

export interface ExportedActivity {
  name: string;
  lat: number | null;
  lng: number | null;
  time: string | null;
  notes: string | null;
  is_optional: boolean;
  is_generic: boolean;
  maps_url: string | null;
  /** The street address as typed, or null (version 8). */
  address: string | null;
}
export interface ExportedBankPlace {
  name: string;
  lat: number | null;
  lng: number | null;
  notes: string | null;
  maps_url: string | null;
  /** The index of its city in the trip's `destinations`, or null for the whole trip (version 7). */
  stop: number | null;
}
export interface ExportedDay {
  date: string;
  label: string | null;
  color: string | null;
  activities: ExportedActivity[];
}
export interface ExportedDestination {
  city: string;
  country: string;
  start_date: string | null;
  end_date: string | null;
  lat: number | null;
  lng: number | null;
  zoom: number | null;
  hotel: { name: string; lat: number | null; lng: number | null; check_in_date: string | null; check_out_date: string | null; url: string | null } | null;
  days: ExportedDay[];
}
export interface ExportedTransit {
  mode: string;
  carrier: string | null;
  number: string | null;
  from_stop: number;
  to_stop: number;
  from_city: string;
  to_city: string;
  from_place: string | null;
  to_place: string | null;
  depart_at: string | null;
  arrive_at: string | null;
  reference_code: string | null;
  notes: string | null;
  price_minor: number | null;
  price_currency: string | null;
}
export interface ExportedBudget {
  base_currency: string;
  expenses: { kind: string; category: string; description: string; amount_minor: number; currency: string; paid_on: string | null; transit: number | null }[];
  exchange_rates: { currency: string; rate_e8: number; as_of: string }[];
}
export interface ExportedCollaborator {
  role: string;
  status: string;
  invited_at: string;
  accepted_at: string | null;
}
export interface ExportedCover {
  content_type: string;
  version: string;
  size: number;
  data_base64: string;
}
export interface ExportedTrip {
  name: string;
  description: string | null;
  start_date: string | null;
  end_date: string | null;
  countries: string[];
  cover_image_url: string | null;
  /** Present only when the trip has an uploaded cover picture (version 5). */
  cover?: ExportedCover;
  is_public: boolean;
  created_at: string;
  updated_at: string;
  destinations: ExportedDestination[];
  /** The ideas without a day (version 6). */
  bank: ExportedBankPlace[];
  transits: ExportedTransit[];
  budget: ExportedBudget | null;
  collaborators: ExportedCollaborator[];
  calendar_feed: { enabled: true; created_at: string; renewed_at: string } | null;
  /** Invitations to an address without an account (version 7): never the address. */
  email_invitations: { role: string; invited_at: string; expires_at: string; emailed_at: string | null }[];
  /** Invite links (version 7): never the token. */
  invite_links: { role: string; max_uses: number | null; uses: number; created_at: string; expires_at: string; revoked: boolean }[];
}
export interface ExportedCollaboration {
  block_all_invitations: boolean;
  collab_emails: boolean;
  blocked_owners: { name: string; blocked_at: string }[];
}
export interface AccountExport {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  exported_at: string;
  account: { email: string; name: string; created_at: string; preferences: Record<string, unknown>; collaboration: ExportedCollaboration };
  trips: ExportedTrip[];
}

/** Position of the leg `id` in the trip's legs, or null when it is not one of them. */
function legIndex(legs: { id: number }[], id: number): number | null {
  const i = legs.findIndex((l) => l.id === id);
  return i === -1 ? null : i;
}

export async function buildAccountExport(db: Db, user: Pick<User, 'id' | 'email' | 'name' | 'created_at' | 'preferences'>, now: Date = new Date()): Promise<AccountExport> {
  const rows = await db.query.trips.findMany({
    where: eq(trips.user_id, user.id),
    orderBy: [asc(trips.created_at), asc(trips.id)],
    with: {
      transits: { orderBy: [asc(transits.order_index), asc(transits.id)] },
      bank: { orderBy: [asc(bankPlaces.created_at), asc(bankPlaces.id)] },
      collaborators: { orderBy: [asc(tripCollaborators.created_at), asc(tripCollaborators.id)] },
      destinations: {
        orderBy: [asc(destinations.order_index), asc(destinations.id)],
        with: {
          hotel: true,
          days: {
            orderBy: [asc(days.order_index), asc(days.id)],
            with: { activities: { orderBy: [asc(activities.order_index), asc(activities.id)] } },
          },
        },
      },
    },
  });

  // Only the caller's own trips are in `rows`, so a cover of a trip shared with them cannot be selected here.
  const coverRows = await getCoversForExport(db, rows.map((t) => t.id));

  const blocks = await getInvitationBlocks(db, user.id);

  const tripIds = rows.map((t) => t.id);
  const [budgetRows, expenseRows, rateRows, feedRows, addressRows, linkRows] = tripIds.length
    ? await Promise.all([
        db.select().from(tripBudgets).where(inArray(tripBudgets.trip_id, tripIds)),
        db.select().from(tripExpenses).where(inArray(tripExpenses.trip_id, tripIds)).orderBy(asc(tripExpenses.id)),
        db.select().from(tripFxRates).where(inArray(tripFxRates.trip_id, tripIds)).orderBy(asc(tripFxRates.currency)),
        db.select({ trip_id: tripCalendarFeeds.trip_id, created_at: tripCalendarFeeds.created_at, rotated_at: tripCalendarFeeds.rotated_at })
          .from(tripCalendarFeeds)
          .where(inArray(tripCalendarFeeds.trip_id, tripIds)),
        db.select({
          trip_id: pendingEmailInvitations.trip_id,
          role: pendingEmailInvitations.role,
          created_at: pendingEmailInvitations.created_at,
          expires_at: pendingEmailInvitations.expires_at,
          notified_at: pendingEmailInvitations.notified_at,
        })
          .from(pendingEmailInvitations)
          .where(inArray(pendingEmailInvitations.trip_id, tripIds))
          .orderBy(asc(pendingEmailInvitations.created_at), asc(pendingEmailInvitations.id)),
        db.select({
          trip_id: tripInviteLinks.trip_id,
          role: tripInviteLinks.role,
          max_uses: tripInviteLinks.max_uses,
          uses: tripInviteLinks.uses,
          created_at: tripInviteLinks.created_at,
          expires_at: tripInviteLinks.expires_at,
          revoked_at: tripInviteLinks.revoked_at,
        })
          .from(tripInviteLinks)
          .where(inArray(tripInviteLinks.trip_id, tripIds))
          .orderBy(asc(tripInviteLinks.created_at), asc(tripInviteLinks.id)),
      ])
    : [[], [], [], [], [], []];

  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: now.toISOString(),
    account: {
      email: user.email,
      name: user.name,
      created_at: iso(user.created_at) as string,
      preferences: user.preferences ?? {},
      collaboration: {
        block_all_invitations: blocks.block_all,
        collab_emails: blocks.email_notifications,
        blocked_owners: blocks.owners.map((o) => ({ name: o.name, blocked_at: iso(o.created_at) as string })),
      },
    },
    trips: rows.map((t) => ({
      name: t.name,
      description: t.description,
      start_date: t.start_date,
      end_date: t.end_date,
      countries: t.countries,
      cover_image_url: t.cover_image_url,
      ...((c) => (c ? { cover: { content_type: c.content_type, version: c.version, size: c.size, data_base64: c.data_base64 } } : {}))(
        coverRows.find((r) => r.trip_id === t.id),
      ),
      is_public: t.is_public,
      created_at: iso(t.created_at) as string,
      updated_at: iso(t.updated_at) as string,
      bank: t.bank.map((b) => {
        const stop = b.destination_id === null ? -1 : t.destinations.findIndex((d) => d.id === b.destination_id);
        return { name: b.name, lat: num(b.lat), lng: num(b.lng), notes: b.notes, maps_url: b.maps_url, stop: stop === -1 ? null : stop };
      }),
      transits: t.transits.map((leg) => {
        const from = t.destinations.findIndex((d) => d.id === leg.from_destination_id);
        const to = t.destinations.findIndex((d) => d.id === leg.to_destination_id);
        return {
          mode: leg.mode,
          carrier: leg.carrier,
          number: leg.number,
          from_stop: from,
          to_stop: to,
          from_city: t.destinations[from]?.city_name ?? '',
          to_city: t.destinations[to]?.city_name ?? '',
          from_place: leg.from_place,
          to_place: leg.to_place,
          depart_at: leg.depart_at,
          arrive_at: leg.arrive_at,
          reference_code: leg.reference_code,
          notes: leg.notes,
          price_minor: leg.price_minor,
          price_currency: leg.price_currency,
        };
      }),
      budget: (() => {
        const b = budgetRows.find((r) => r.trip_id === t.id);
        if (!b) return null;
        return {
          base_currency: b.base_currency,
          expenses: expenseRows
            .filter((e) => e.trip_id === t.id)
            .map((e) => ({
              kind: e.kind,
              category: e.category,
              description: e.description,
              amount_minor: e.amount_minor,
              currency: e.currency,
              paid_on: e.paid_on,
              // Index into this trip's `transits` (the same convention as from_stop), null when none.
              transit: e.transit_id === null ? null : legIndex(t.transits, e.transit_id),
            })),
          exchange_rates: rateRows.filter((r) => r.trip_id === t.id).map((r) => ({ currency: r.currency, rate_e8: r.rate_e8, as_of: r.as_of })),
        };
      })(),
      collaborators: t.collaborators.map((c) => ({
        role: c.role,
        status: c.status,
        invited_at: iso(c.created_at) as string,
        accepted_at: iso(c.accepted_at),
      })),
      calendar_feed: (() => {
        const f = feedRows.find((r) => r.trip_id === t.id);
        return f ? { enabled: true as const, created_at: iso(f.created_at) as string, renewed_at: iso(f.rotated_at) as string } : null;
      })(),
      email_invitations: addressRows
        .filter((r) => r.trip_id === t.id)
        .map((r) => ({ role: r.role, invited_at: iso(r.created_at) as string, expires_at: iso(r.expires_at) as string, emailed_at: iso(r.notified_at) })),
      invite_links: linkRows
        .filter((r) => r.trip_id === t.id)
        .map((r) => ({
          role: r.role,
          max_uses: r.max_uses,
          uses: r.uses,
          created_at: iso(r.created_at) as string,
          expires_at: iso(r.expires_at) as string,
          revoked: r.revoked_at !== null,
        })),
      destinations: t.destinations.map((d) => ({
        city: d.city_name,
        country: d.country,
        start_date: d.start_date,
        end_date: d.end_date,
        lat: num(d.lat),
        lng: num(d.lng),
        zoom: d.zoom_level,
        hotel: d.hotel
          ? {
              name: d.hotel.name,
              lat: num(d.hotel.lat),
              lng: num(d.hotel.lng),
              check_in_date: d.hotel.check_in_date,
              check_out_date: d.hotel.check_out_date,
              url: d.hotel.url,
            }
          : null,
        days: d.days.map((day) => ({
          date: day.date,
          label: day.label,
          color: day.color_hex,
          activities: day.activities.map((a) => ({
            name: a.name,
            lat: num(a.lat),
            lng: num(a.lng),
            time: a.time,
            notes: a.notes,
            is_optional: a.is_optional,
            is_generic: a.is_generic,
            maps_url: a.maps_url,
            address: a.address,
          })),
        })),
      })),
    })),
  };
}
