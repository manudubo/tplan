/**
 * The success bodies of the public API, as zod schemas (BE-08, roadmap ficha 08, docs/api/README.md).
 *
 * One source for two uses:
 *  - the OpenAPI document: backend/src/openapi/registry.ts names one of these per route and document.ts converts it
 *    with zod-to-json-schema, as it already does for the request bodies. Nothing here is written twice as JSON Schema;
 *  - the route tests: test-utils/app.ts (`call`) and the adversarial harness check every 2xx body they receive against
 *    the schema of its route and status, deep and strict (test-utils/response-contract.ts). A route that answers a
 *    field the schema does not name, or misses one it names, fails the test that reaches it.
 *
 * These describe JSON as it leaves the server: a Postgres timestamp is an ISO string, a `numeric` coordinate is a
 * decimal string, a `date` is YYYY-MM-DD. The type checks at the end of this file fail `tsc` when a table gains or
 * loses a column that its row schema does not follow, and when a route's own result type stops matching.
 */
import type { InferSelectModel } from 'drizzle-orm';
import { z, type ZodTypeAny } from 'zod';
import type { AccountExport as AccountExportType } from '../account/export';
import type { AppliedOp } from '../agent/accept';
import { ProposedOp } from '../agent/schemas';
import { ACTIONS, COLLABORATOR_ROLES } from '../db/queries/access';
import {
  AGENT_PROPOSAL_STATUSES,
  AGENT_RUN_PROVIDERS,
  EXPENSE_CATEGORIES,
  EXPENSE_KINDS,
  TRANSIT_MODES,
  activities,
  bankPlaces,
  days,
  destinations,
  hotels,
  transits,
  tripExpenses,
  trips,
  users,
} from '../db/schema';
import type { FeedItem } from '../routes/city-feed';
import type { GeocodeResult as GeocodeResultType } from '../routes/geocode';
import type { ReverseResult as ReverseResultType } from '../routes/geocode';
import type { NearbyPlace as NearbyPlaceType } from '../db/queries/nearby';
import type { InviteLinkJson as InviteLinkJsonType } from '../routes/invite-links';
import type { Suggestion as SuggestionType } from '../routes/suggestions';

// ---------------------------------------------------------------------------
// Field shapes of the JSON the server writes
// ---------------------------------------------------------------------------

const Id = z.number().int().positive();
const Version = z.number().int().min(1).describe('Row version for If-Match (SV-04).');
/** A `timestamptz` serialised by JSON.stringify: ISO 8601 in UTC. */
const Timestamp = z.string().datetime();
/** A `timestamptz` read with raw SQL: Postgres' own text form ("2026-12-31 14:43:12.902063+00"). */
const PgTimestampText = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}(:?\d{2})?|Z)$/)
  .describe('A point in time as Postgres writes it (space or T, offset).');
/** A `timestamp` without zone: the local time of the place (transit legs). */
const LocalDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/)
  .describe('Local time at the place, without a zone.');
const DateOnly = z.string().date();
/** A Postgres `numeric` coordinate: a decimal string, so no precision is lost. */
const Coordinate = z.string().regex(/^-?\d+(\.\d+)?$/).describe('Decimal degrees as a string.');
const Currency = z.string().regex(/^[A-Z]{3}$/);
const Role = z.enum(['owner', ...COLLABORATOR_ROLES]);

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

/** `{ success: true, data }`: what every JSON success has carried since phase 0. */
export function envelope<T extends ZodTypeAny>(data: T) {
  return z.object({ success: z.literal(true), data });
}

/** A success with nothing to hand back but a sentence (deletes, declines). */
export const MessageResponse = z.object({ success: z.literal(true), message: z.string() });

/** A success with no data at all (a mailed code, a confirmed code). */
export const AckResponse = z.object({ success: z.literal(true) });

/**
 * A list that BE-08 point 8 can page: `next_cursor` is there only when the backend runs with API_STATUS_V2 and the
 * request sent `limit` or `cursor` (null on the last page). Its description in the document names no side of the flag,
 * so the phase C document (phase: 'c') needs no change here.
 */
export function pagedEnvelope<T extends ZodTypeAny>(item: T) {
  return z.object({
    success: z.literal(true),
    data: z.array(item),
    next_cursor: z.string().nullable().optional().describe('Only on a paged request (see the operation for when it pages): the next page, or null.'),
  });
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export const TripRow = z.object({
  id: Id,
  user_id: Id,
  name: z.string(),
  description: z.string().nullable(),
  start_date: DateOnly.nullable(),
  end_date: DateOnly.nullable(),
  cover_image_url: z.string().nullable(),
  cover_version: z.string().nullable(),
  is_public: z.boolean(),
  countries: z.array(z.string()),
  public_slug: z.string().uuid().nullable(),
  version: Version,
  created_at: Timestamp,
  updated_at: Timestamp,
});

export const DestinationRow = z.object({
  id: Id,
  version: Version,
  trip_id: Id,
  city_name: z.string(),
  country: z.string(),
  start_date: DateOnly.nullable(),
  end_date: DateOnly.nullable(),
  lat: Coordinate.nullable(),
  lng: Coordinate.nullable(),
  zoom_level: z.number().int().nullable(),
  order_index: z.number().int(),
  created_at: Timestamp,
});

export const HotelRow = z.object({
  id: Id,
  version: Version,
  destination_id: Id,
  name: z.string(),
  lat: Coordinate.nullable(),
  lng: Coordinate.nullable(),
  check_in_date: DateOnly.nullable(),
  check_out_date: DateOnly.nullable(),
  url: z.string().nullable(),
});

export const DayRow = z.object({
  id: Id,
  version: Version,
  destination_id: Id,
  date: DateOnly,
  label: z.string().nullable(),
  color_hex: z.string().nullable(),
  order_index: z.number().int(),
  order_version: z.number().int().min(1).describe('Version of the order of the day (reorder If-Match).'),
});

export const ActivityRow = z.object({
  id: Id,
  version: Version,
  day_id: Id,
  name: z.string(),
  lat: Coordinate.nullable(),
  lng: Coordinate.nullable(),
  notes: z.string().nullable(),
  is_optional: z.boolean(),
  is_generic: z.boolean(),
  maps_url: z.string().nullable(),
  order_index: z.number().int(),
  time: z.string().nullable(),
  /** 0044: the street address as the person typed it, or null. */
  address: z.string().nullable(),
});

export const BankPlaceRow = z.object({
  id: Id,
  version: Version,
  trip_id: Id,
  name: z.string(),
  lat: Coordinate.nullable(),
  lng: Coordinate.nullable(),
  notes: z.string().nullable(),
  maps_url: z.string().nullable(),
  created_at: Timestamp,
  /** 0043: the city of the trip the idea is for, or null for an idea of the whole trip. */
  destination_id: Id.nullable(),
});

/** Booking reference and price: only the owner reads them (SV-05, db/queries/transits.ts OWNER_ONLY_TRANSIT_FIELDS). */
const ownerOnly = <T extends ZodTypeAny>(s: T) => s.optional().describe('Only in the answers the owner gets.');

export const TransitRow = z.object({
  id: Id,
  version: Version,
  trip_id: Id,
  from_destination_id: Id,
  to_destination_id: Id,
  mode: z.enum(TRANSIT_MODES),
  carrier: z.string().nullable(),
  number: z.string().nullable(),
  from_place: z.string().nullable(),
  to_place: z.string().nullable(),
  depart_at: LocalDateTime.nullable(),
  arrive_at: LocalDateTime.nullable(),
  reference_code: ownerOnly(z.string().nullable()),
  notes: z.string().nullable(),
  price_minor: ownerOnly(z.number().int().nullable()),
  price_currency: ownerOnly(Currency.nullable()),
  order_index: z.number().int(),
  created_at: Timestamp,
});

export const ExpenseRow = z.object({
  id: Id,
  trip_id: Id,
  kind: z.enum(EXPENSE_KINDS),
  category: z.enum(EXPENSE_CATEGORIES),
  description: z.string(),
  amount_minor: z.number().int().min(0),
  currency: Currency,
  paid_on: DateOnly.nullable(),
  transit_id: Id.nullable(),
  version: Version,
  created_at: Timestamp,
  updated_at: Timestamp,
});

export const RateRow = z.object({ currency: Currency, rate_e8: z.number().int().positive(), as_of: DateOnly });

export const Budget = z.object({
  base_currency: Currency.nullable(),
  rates: z.array(RateRow),
  version: z.number().int().min(1).nullable().describe('Null until the main currency is set.'),
});

// ---------------------------------------------------------------------------
// Trips
// ---------------------------------------------------------------------------

const RouteStop = z.object({
  city_name: z.string(),
  lat: Coordinate.nullable(),
  lng: Coordinate.nullable(),
  order_index: z.number().int(),
  start_date: DateOnly.nullable(),
  end_date: DateOnly.nullable(),
});

/** A trip in a list: the row plus the counts and the route the dashboard draws. */
export const TripListItem = TripRow.extend({
  destination_count: z.number().int().min(0),
  day_count: z.number().int().min(0),
  activity_count: z.number().int().min(0),
  route: z.array(RouteStop),
});

export const SharedTripListItem = TripListItem.extend({ role: z.enum(COLLABORATOR_ROLES), owner_name: z.string() });

/** A place in the full trip: who added it, when the owner shows names on a shared trip (collab notices). */
export const TripActivity = ActivityRow.extend({
  added_by_name: z.string().optional().describe('On a shared trip with names on: who added it.'),
  added_by_you: z.boolean().optional(),
});

export const TripDetail = TripRow.extend({
  destinations: z.array(
    DestinationRow.extend({
      hotel: HotelRow.nullable(),
      days: z.array(DayRow.extend({ activities: z.array(TripActivity) })),
    }),
  ),
  transits: z.array(TransitRow),
  bank: z.array(BankPlaceRow),
  role: Role,
  shared_with_others: z.boolean().optional().describe('Owner only: whether anyone else is on the trip.'),
  permissions: z.array(z.enum(ACTIONS)),
  owner_name: z.string().optional().describe('Everyone but the owner: the name of the owner.'),
});

/** The public page: no versions, no owner, no booking data, no bank. */
export const PublicTrip = TripRow.omit({ user_id: true, version: true }).extend({
  destinations: z.array(
    DestinationRow.omit({ version: true }).extend({
      hotel: HotelRow.omit({ version: true }).nullable(),
      days: z.array(DayRow.omit({ version: true, order_version: true }).extend({ activities: z.array(ActivityRow.omit({ version: true })) })),
    }),
  ),
  transits: z.array(TransitRow.omit({ version: true, reference_code: true, price_minor: true, price_currency: true })),
});

export const ImportedTrip = TripRow.extend({
  counts: z.object({ destinations: z.number().int().min(0), days: z.number().int().min(0), activities: z.number().int().min(0) }),
});

export const MoveResult = z.object({
  activity: ActivityRow,
  target: z.array(ActivityRow).describe('The places of the day it moved to, in order.'),
  source: z.array(ActivityRow).describe('The places of the day it left, in order.'),
});

export const CoverSaved = z.object({ cover_version: z.string(), cover_image_url: z.null(), bytes: z.number().int().positive() });

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

export const UserProfile = z.object({
  id: Id,
  keycloak_id: z.string(),
  email: z.string(),
  name: z.string(),
  avatar_url: z.string().nullable(),
  preferences: z.record(z.unknown()),
  email_verified_at: Timestamp.nullable(),
  block_all_invitations: z.boolean(),
  collab_emails: z.boolean(),
  created_at: Timestamp,
  updated_at: Timestamp,
  email_verified: z.boolean(),
});

export const Me = UserProfile.extend({ onboarding: z.object({ is_new: z.boolean() }) });

export const Passkey = z.object({
  id: z.string(),
  type: z.string(),
  userLabel: z.string().nullable(),
  createdDate: z.number().nullable().describe('Milliseconds since the epoch, as Keycloak gives it.'),
});

const ExportedPlace = { name: z.string(), lat: z.number().nullable(), lng: z.number().nullable(), notes: z.string().nullable(), maps_url: z.string().nullable() };

/** The account export file (account/export.ts, EXPORT_FORMAT version 8). */
export const AccountExport = z.object({
  format: z.literal('travelmap-export'),
  version: z.literal(8),
  exported_at: Timestamp,
  account: z.object({
    email: z.string(),
    name: z.string(),
    created_at: Timestamp,
    preferences: z.record(z.unknown()),
    collaboration: z.object({
      block_all_invitations: z.boolean(),
      collab_emails: z.boolean(),
      blocked_owners: z.array(z.object({ name: z.string(), blocked_at: Timestamp })),
    }),
  }),
  trips: z.array(
    z.object({
      name: z.string(),
      description: z.string().nullable(),
      start_date: DateOnly.nullable(),
      end_date: DateOnly.nullable(),
      countries: z.array(z.string()),
      cover_image_url: z.string().nullable(),
      cover: z.object({ content_type: z.string(), version: z.string(), size: z.number().int(), data_base64: z.string() }).optional(),
      is_public: z.boolean(),
      created_at: Timestamp,
      updated_at: Timestamp,
      destinations: z.array(
        z.object({
          city: z.string(),
          country: z.string(),
          start_date: DateOnly.nullable(),
          end_date: DateOnly.nullable(),
          lat: z.number().nullable(),
          lng: z.number().nullable(),
          zoom: z.number().int().nullable(),
          hotel: z
            .object({
              name: z.string(),
              lat: z.number().nullable(),
              lng: z.number().nullable(),
              check_in_date: DateOnly.nullable(),
              check_out_date: DateOnly.nullable(),
              url: z.string().nullable(),
            })
            .nullable(),
          days: z.array(
            z.object({
              date: DateOnly,
              label: z.string().nullable(),
              color: z.string().nullable(),
              activities: z.array(z.object({ ...ExportedPlace, time: z.string().nullable(), is_optional: z.boolean(), is_generic: z.boolean(), address: z.string().nullable() })),
            }),
          ),
        }),
      ),
      bank: z.array(z.object({ ...ExportedPlace, stop: z.number().int().nullable() })),
      email_invitations: z.array(z.object({ role: z.string(), invited_at: Timestamp, expires_at: Timestamp, emailed_at: Timestamp.nullable() })),
      invite_links: z.array(
        z.object({ role: z.string(), max_uses: z.number().int().nullable(), uses: z.number().int(), created_at: Timestamp, expires_at: Timestamp, revoked: z.boolean() }),
      ),
      transits: z.array(
        z.object({
          mode: z.string(),
          carrier: z.string().nullable(),
          number: z.string().nullable(),
          from_stop: z.number().int(),
          to_stop: z.number().int(),
          from_city: z.string(),
          to_city: z.string(),
          from_place: z.string().nullable(),
          to_place: z.string().nullable(),
          depart_at: LocalDateTime.nullable(),
          arrive_at: LocalDateTime.nullable(),
          reference_code: z.string().nullable(),
          notes: z.string().nullable(),
          price_minor: z.number().int().nullable(),
          price_currency: z.string().nullable(),
        }),
      ),
      budget: z
        .object({
          base_currency: z.string(),
          expenses: z.array(
            z.object({
              kind: z.string(),
              category: z.string(),
              description: z.string(),
              amount_minor: z.number().int(),
              currency: z.string(),
              paid_on: DateOnly.nullable(),
              transit: z.number().int().nullable(),
            }),
          ),
          exchange_rates: z.array(z.object({ currency: z.string(), rate_e8: z.number().int(), as_of: DateOnly })),
        })
        .nullable(),
      collaborators: z.array(z.object({ role: z.string(), status: z.string(), invited_at: Timestamp, accepted_at: Timestamp.nullable() })),
      calendar_feed: z.object({ enabled: z.literal(true), created_at: Timestamp, renewed_at: Timestamp }).nullable(),
    }),
  ),
});

// ---------------------------------------------------------------------------
// Sharing
// ---------------------------------------------------------------------------

export const Collaborators = z.object({
  role: Role,
  owner_name: z.string(),
  collaborators: z
    .array(
      z.union([
        z.object({
          id: Id,
          name: z.string(),
          email: z.string(),
          role: z.enum(COLLABORATOR_ROLES),
          status: z.enum(['pending', 'accepted']),
          created_at: Timestamp,
          accepted_at: Timestamp.nullable(),
          expires_at: Timestamp.nullable(),
          expired: z.boolean(),
        }),
        z.object({ name: z.string(), role: z.enum(COLLABORATOR_ROLES) }),
      ]),
    )
    .describe('The owner gets every invitation with its address and state; a member gets the accepted members by name and role.'),
  transfer: z
    .object({ to_name: z.string(), collaborator_id: Id.nullable(), expires_at: PgTimestampText, expired: z.boolean() })
    .nullable()
    .optional()
    .describe('Owner only: the pending ownership offer.'),
});

export const Invitation = z.object({
  id: Id,
  trip_id: Id,
  trip_name: z.string(),
  role: z.enum(COLLABORATOR_ROLES),
  invited_by_name: z.string(),
  created_at: Timestamp,
  expires_at: Timestamp.nullable(),
});

export const InvitationSettings = z.object({
  block_all: z.boolean(),
  email_notifications: z.boolean(),
  owners: z.array(z.object({ id: Id, name: z.string(), created_at: Timestamp })),
});

export const TransferOffer = z.object({ trip_id: Id, trip_name: z.string(), from_name: z.string(), expires_at: PgTimestampText });

// ---------------------------------------------------------------------------
// Feeds, places and the planner agent
// ---------------------------------------------------------------------------

export const CalendarLink = z.object({
  enabled: z.boolean(),
  path: z.string().optional().describe('When on: the feed path, whose token is the credential.'),
  created_at: Timestamp.optional(),
  rotated_at: Timestamp.optional(),
});

export const GeocodeResult = z.object({ lat: z.string(), lon: z.string(), display_name: z.string(), category: z.string().optional(), type: z.string().optional() });

export const Suggestion = z.object({
  name: z.string(),
  description: z.string(),
  lat: z.number(),
  lng: z.number(),
  imageUrl: z.string().nullable(),
  wikiUrl: z.string().nullable(),
});

export const CityFeed = z.object({
  kind: z.enum(['news', 'events']),
  items: z.array(z.object({ title: z.string(), url: z.string(), source: z.string(), publishedAt: z.string().nullable() })),
});

export const AgentStatus = z.object({ available: z.literal(true), providers: z.array(z.string()), max_request_chars: z.number().int().positive() });

const ProposalView = z.object({
  id: Id,
  trip_id: Id,
  status: z.enum(AGENT_PROPOSAL_STATUSES),
  created_at: Timestamp,
  expires_at: Timestamp,
  decided_at: Timestamp.nullable(),
  rationales: z.array(z.string()),
  ops: z.array(ProposedOp),
});

export const AgentRunCreated = z.object({
  run: z.object({
    id: Id,
    trip_id: Id,
    provider: z.enum(AGENT_RUN_PROVIDERS),
    model: z.string(),
    status: z.string().describe('done, step_cap, size_cap, trip_not_found or model_error (agent/loop.ts RunStatus).'),
    steps: z.number().int().min(0),
    final: z.string().nullable(),
    calls: z.array(z.object({ name: z.string(), kind: z.string(), outcome: z.string() })),
  }),
  proposal: ProposalView.nullable(),
});

export const AgentRun = z.object({
  run: z.object({
    id: Id,
    trip_id: Id.nullable(),
    provider: z.enum(AGENT_RUN_PROVIDERS),
    model: z.string(),
    status: z.string(),
    error_kind: z.string().nullable(),
    steps: z.number().int().min(0),
    created_at: Timestamp,
  }),
  proposal: ProposalView.nullable(),
});

export const AgentAccepted = z.object({
  proposal: z.object({ id: Id, status: z.literal('accepted') }),
  applied: z.array(z.object({ op: z.string(), placeId: Id })),
});

// ---------------------------------------------------------------------------
// Small answers
// ---------------------------------------------------------------------------

export const AccountDeleted = z.object({ state: z.enum(['deleted', 'deleting']) });
export const PasskeyRemoved = z.object({ remaining: z.number().int().min(0), credentialId: z.string().optional() });
export const EmailVerified = z.object({ email_verified: z.literal(true) });
export const CodeSentTo = z.object({ sent_to: z.string().describe('The address the code went to, partly hidden.') });
/** A recovery that re-enrols a passkey (IDP-01): the password typed was not used, a Keycloak mail was sent instead. */
export const RecoveryConfirmed = z.union([AckResponse, envelope(z.object({ next: z.literal('passkey_email') }))]);
export const CollaboratorChanged = z.object({
  id: Id,
  role: z.enum(COLLABORATOR_ROLES),
  status: z.enum(['pending', 'accepted']),
});
export const InvitationAccepted = z.object({ trip_id: Id, role: z.enum(COLLABORATOR_ROLES) });
export const InvitationRenewed = z.object({ expires_at: Timestamp });
export const TransferProposed = z.object({ expires_at: PgTimestampText });
export const TransferAccepted = z.object({ trip_id: Id });


// Round 5 routes (roadmap 2026-12-17)
/** GET /api/users/me/passkeys/ids (roadmap 02): the ids the WebAuthn Signal API needs. */
export const PasskeyIds = z.object({ userId: z.string(), credentialIds: z.array(z.string()), complete: z.boolean() });
/** An invite link of a trip (0040, docs/design/INVITATIONS.md); the token is only in the answer that creates it. */
export const InviteLink = z.object({
  id: Id,
  role: z.enum(['viewer', 'editor']),
  max_uses: z.number().int().nullable(),
  uses: z.number().int(),
  created_at: Timestamp,
  expires_at: Timestamp,
});
export const InviteLinkCreated = InviteLink.extend({ token: z.string() });
export const InviteLinkJoined = z.object({ trip_id: Id, role: z.enum(['owner', 'viewer', 'editor']), joined: z.boolean() });

/** POST collaborators (202): the invitation was recorded; `notice` says whether an e-mail goes out (0040). */
export const InviteAnswer = z.object({ success: z.literal(true), message: z.string(), data: z.object({ notice: z.enum(['email', 'none']) }) });
/** GET /api/geocode/reverse: the name of a point, or null where there is no address. */
export const ReverseGeocode = z.object({ name: z.string(), display_name: z.string() }).nullable();
/** GET /api/nearby/... (roadmap 07): the places of the trip near a stop's hotel, nearest first. */
export const NearbyPlaces = z.object({
  hotel: z.object({ id: Id, name: z.string(), lat: z.number(), lng: z.number() }),
  radius_m: z.number().int(),
  places: z.array(z.object({ id: Id, name: z.string(), day_id: Id, lat: z.number(), lng: z.number(), distance_m: z.number().int() })),
});

// ---------------------------------------------------------------------------
// Type ties: `tsc` fails when a table or a route's result type moves without its schema
// ---------------------------------------------------------------------------

/** True only when A and B have exactly the same keys. */
type SameKeys<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [never, never] ? true : false;
/** True only when A and B are assignable both ways and have the same keys. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? SameKeys<A, B> : false) : false;
const tie = <T extends true>(_proof: T): void => undefined;

// A column added to (or dropped from) a table must be added to (or dropped from) its row schema.
tie<SameKeys<z.infer<typeof TripRow>, InferSelectModel<typeof trips>>>(true);
tie<SameKeys<z.infer<typeof DestinationRow>, InferSelectModel<typeof destinations>>>(true);
tie<SameKeys<z.infer<typeof HotelRow>, InferSelectModel<typeof hotels>>>(true);
tie<SameKeys<z.infer<typeof DayRow>, InferSelectModel<typeof days>>>(true);
tie<SameKeys<z.infer<typeof ActivityRow>, InferSelectModel<typeof activities>>>(true);
tie<SameKeys<z.infer<typeof BankPlaceRow>, InferSelectModel<typeof bankPlaces>>>(true);
tie<SameKeys<z.infer<typeof TransitRow>, InferSelectModel<typeof transits>>>(true);
tie<SameKeys<z.infer<typeof ExpenseRow>, InferSelectModel<typeof tripExpenses>>>(true);
/** The user row minus what publicUser (routes/users.ts) leaves out. */
type PublicUserKeys = Exclude<keyof InferSelectModel<typeof users>, 'tokens_valid_after' | 'claims_issued_at' | 'deletion_state' | 'deletion_requested_at' | 'deletion_attempts'>;
tie<SameKeys<Omit<z.infer<typeof UserProfile>, 'email_verified'>, Record<PublicUserKeys, unknown>>>(true);

// The routes that build their answer from their own interface: the interface and the schema are the same type.
tie<Same<z.infer<typeof GeocodeResult>, GeocodeResultType>>(true);
tie<Same<NonNullable<z.infer<typeof ReverseGeocode>>, ReverseResultType>>(true);
tie<Same<z.infer<typeof NearbyPlaces>['places'][number], NearbyPlaceType>>(true);
tie<Same<z.infer<typeof InviteLink>, InviteLinkJsonType>>(true);
tie<Same<z.infer<typeof Suggestion>, SuggestionType>>(true);
tie<Same<z.infer<typeof CityFeed>['items'][number], FeedItem>>(true);
tie<Same<z.infer<typeof AgentAccepted>['applied'][number]['placeId'], AppliedOp['placeId']>>(true);
tie<SameKeys<z.infer<typeof AccountExport>, AccountExportType>>(true);
tie<SameKeys<z.infer<typeof AccountExport>['trips'][number], AccountExportType['trips'][number]>>(true);
tie<SameKeys<z.infer<typeof AccountExport>['trips'][number]['transits'][number], AccountExportType['trips'][number]['transits'][number]>>(true);
tie<SameKeys<z.infer<typeof AccountExport>['trips'][number]['destinations'][number], AccountExportType['trips'][number]['destinations'][number]>>(true);
