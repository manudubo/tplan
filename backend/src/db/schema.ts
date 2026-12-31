import {
  pgTable,
  serial,
  bigserial,
  text,
  varchar,
  boolean,
  integer,
  smallint,
  numeric,
  jsonb,
  timestamp,
  date,
  uniqueIndex,
  unique,
  index,
  check,
  foreignKey,
  uuid,
  char,
  bigint,
  primaryKey,
  customType,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

// DATA-03: last line of defence for coordinates. NULL passes (no pin);
// NaN fails (Postgres orders NaN above every number).
function latLngRange(name: string, lat: AnyPgColumn, lng: AnyPgColumn) {
  return check(name, sql`${lat} BETWEEN -90 AND 90 AND ${lng} BETWEEN -180 AND 180`);
}

/** SV-03 / BE-02 (0036): an upper bound on free text or a URL; the API checks the same numbers (TEXT_LIMITS). */
function textLength(name: string, column: AnyPgColumn, max: number) {
  return check(name, sql`${column} IS NULL OR char_length(${column}) <= ${sql.raw(String(max))}`);
}

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    keycloak_id: varchar('keycloak_id', { length: 255 }).notNull(),
    email: varchar('email', { length: 255 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    avatar_url: text('avatar_url'),
    preferences: jsonb('preferences').$type<Record<string, unknown>>().notNull().default({}),
    // Set once the user proves they own `email` (sign-up OTP / recovery).
    // NULL = not proven here; the Keycloak token may still say verified.
    email_verified_at: timestamp('email_verified_at', { withTimezone: true }),
    // Security epoch (RI-01): tokens issued before this instant are refused. NULL = none. Set on recovery.
    tokens_valid_after: timestamp('tokens_valid_after', { withTimezone: true }),
    // F5 / ID-D01 (0024): `iat` of the token whose claims wrote email/name last; an older token cannot overwrite them. NULL = none recorded.
    claims_issued_at: timestamp('claims_issued_at', { withTimezone: true }),
    // ACC-01 (0017), the marker between the steps of an account deletion: NULL = a normal account,
    // 'deleting' = accepted and fenced (the data may still exist), 'erased' = the data and the personal
    // fields are gone and only the Keycloak user is left, 'deleted' = done (a placeholder row kept for an
    // hour as a fence against stale tokens, then purged). See account/deletion.ts.
    deletion_state: text('deletion_state').$type<'deleting' | 'erased' | 'deleted'>(),
    deletion_requested_at: timestamp('deletion_requested_at', { withTimezone: true }),
    deletion_attempts: integer('deletion_attempts').notNull().default(0),
    // COLLAB-02 (0026): true = nobody can invite this person to a trip. Per-owner blocks are in invitation_blocks.
    block_all_invitations: boolean('block_all_invitations').notNull().default(false),
    // COLLAB-02 (0029): false = no invitation e-mail to this person, either direction.
    collab_emails: boolean('collab_emails').notNull().default(true),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    keycloakIdIdx: uniqueIndex('users_keycloak_id_idx').on(table.keycloak_id),
    avatarUrlLength: textLength('users_avatar_url_length_check', table.avatar_url, 2048),
    deletionStateCheck: check(
      'users_deletion_state_check',
      sql`${table.deletion_state} IS NULL OR ${table.deletion_state} IN ('deleting', 'erased', 'deleted')`,
    ),
    deletionIdx: index('users_deletion_state_idx')
      .on(table.deletion_requested_at)
      .where(sql`${table.deletion_state} IS NOT NULL`),
    // DATA-02: one account per email (case-insensitive), enforced by the DB
    // and not only upstream by Keycloak. '' (token without an email claim)
    // is exempt so several such users can coexist.
    emailUniqueIdx: uniqueIndex('users_email_unique_idx')
      .on(sql`lower(${table.email})`)
      .where(sql`${table.email} <> ''`),
  }),
);

export const usersRelations = relations(users, ({ many }) => ({
  trips: many(trips),
}));

// ---------------------------------------------------------------------------
// trips
// ---------------------------------------------------------------------------
export const trips = pgTable(
  'trips',
  {
    id: serial('id').primaryKey(),
    user_id: integer('user_id').notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    start_date: date('start_date'),
    end_date: date('end_date'),
    cover_image_url: text('cover_image_url'),
    // Version (SHA-256 prefix) of the picture the owner uploaded, NULL = none; the bytes are in trip_covers (0033).
    cover_version: text('cover_version'),
    is_public: boolean('is_public').notNull().default(false),
    // ISO 3166-1 alpha-2 codes chosen by the owner (0014); empty = derive from the destinations.
    countries: text('countries').array().notNull().default(sql`'{}'::text[]`),
    public_slug: uuid('public_slug')
      .default(sql`gen_random_uuid()`)
      .$defaultFn(() => crypto.randomUUID()),
    // 0037 (SV-04): bumped by every PATCH of the trip's own facts and by revoking the share link; If-Match on PATCH and DELETE.
    version: integer('version').notNull().default(1),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    publicSlugIdx: uniqueIndex('trips_public_slug_idx').on(table.public_slug),
    descriptionLength: textLength('trips_description_length_check', table.description, 5000),
    coverImageUrlLength: textLength('trips_cover_image_url_length_check', table.cover_image_url, 2048),
    userIdFk: foreignKey({ name: 'trips_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
    userIdx: index('trips_user_id_idx').on(table.user_id),
  }),
);

export const tripsRelations = relations(trips, ({ one, many }) => ({
  user: one(users, {
    fields: [trips.user_id],
    references: [users.id],
  }),
  destinations: many(destinations),
  transits: many(transits),
  collaborators: many(tripCollaborators),
  bank: many(bankPlaces),
}));

// ---------------------------------------------------------------------------
// trip_covers (0033) — the uploaded cover picture of a trip: one small re-encoded WebP/JPEG per trip
// ---------------------------------------------------------------------------
// Its own table so no whole-row `trips` select ever carries the bytes. Read and written ONLY by
// db/queries/covers.ts with raw SQL (base64 in and out, so the pg and the Neon HTTP drivers behave the same);
// the type below exists so drizzle-kit knows the table, not for selects.
const bytea = customType<{ data: Uint8Array; driverData: string }>({ dataType: () => 'bytea' });

export const tripCovers = pgTable(
  'trip_covers',
  {
    trip_id: integer('trip_id').primaryKey(),
    content_type: text('content_type').notNull(),
    data: bytea('data').notNull(),
    width: smallint('width').notNull(),
    height: smallint('height').notNull(),
    version: text('version').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    typeCheck: check('trip_covers_content_type_check', sql`${table.content_type} IN ('image/webp', 'image/jpeg')`),
    sizeCheck: check('trip_covers_data_check', sql`octet_length(${table.data}) BETWEEN 1 AND 131072`),
    tripIdFk: foreignKey({ name: 'trip_covers_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    widthCheck: check('trip_covers_width_check', sql`${table.width} BETWEEN 1 AND 4096`),
    heightCheck: check('trip_covers_height_check', sql`${table.height} BETWEEN 1 AND 4096`),
    versionCheck: check('trip_covers_version_check', sql`${table.version} ~ '^[0-9a-f]{16}$'`),
  }),
);

// ---------------------------------------------------------------------------
// trip_collaborators (0020) — people other than the owner who work on a trip
// ---------------------------------------------------------------------------
// The owner stays `trips.user_id` and has no row here. `role` is text + CHECK so a new role is a
// migration plus one entry in db/queries/access.ts; `status` 'pending' = invited, 'accepted' = member
// (a decline deletes the row).
export const tripCollaborators = pgTable(
  'trip_collaborators',
  {
    id: serial('id').primaryKey(),
    trip_id: integer('trip_id').notNull(),
    user_id: integer('user_id').notNull(),
    role: text('role').$type<'viewer' | 'editor'>().notNull(),
    invited_by: integer('invited_by').notNull(),
    status: text('status').$type<'pending' | 'accepted'>().notNull().default('pending'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    accepted_at: timestamp('accepted_at', { withTimezone: true }),
    // 0025: a pending invitation is live until this instant (NULL on an accepted row). Read lazily in SQL.
    expires_at: timestamp('expires_at', { withTimezone: true }),
    // 0029: when each notification e-mail was claimed (the caps are counted from invite_notified_at).
    invite_notified_at: timestamp('invite_notified_at', { withTimezone: true }),
    accepted_notified_at: timestamp('accepted_notified_at', { withTimezone: true }),
  },
  (table) => ({
    roleCheck: check('trip_collaborators_role_check', sql`${table.role} IN ('viewer', 'editor')`),
    statusCheck: check('trip_collaborators_status_check', sql`${table.status} IN ('pending', 'accepted')`),
    tripUserUnique: unique('trip_collaborators_trip_user_unique').on(table.trip_id, table.user_id),
    userStatusIdx: index('trip_collaborators_user_status_idx').on(table.user_id, table.status),
    invitedByIdx: index('trip_collaborators_invited_by_idx').on(table.invited_by, table.created_at),
    tripIdFk: foreignKey({ name: 'trip_collaborators_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    userIdFk: foreignKey({ name: 'trip_collaborators_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
    invitedByFk: foreignKey({ name: 'trip_collaborators_invited_by_fkey', columns: [table.invited_by], foreignColumns: [users.id] }).onDelete('cascade'),
    // 0029: the invitations a user has not been told about yet.
    notifiedUserIdx: index('trip_collaborators_notified_user_idx').on(table.user_id, table.invite_notified_at),
  }),
);

export const tripCollaboratorsRelations = relations(tripCollaborators, ({ one }) => ({
  trip: one(trips, { fields: [tripCollaborators.trip_id], references: [trips.id] }),
  user: one(users, { fields: [tripCollaborators.user_id], references: [users.id] }),
}));

// ---------------------------------------------------------------------------
// invitation_blocks (0026) — "stop inviting me", per owner
// ---------------------------------------------------------------------------
// `user_id` (the invitee) refuses invitations from `blocked_user_id` (an owner). Read inside the statement that
// creates an invitation, so a blocked invitation is never created and the owner's answer is unchanged.
export const invitationBlocks = pgTable(
  'invitation_blocks',
  {
    id: serial('id').primaryKey(),
    user_id: integer('user_id').notNull(),
    blocked_user_id: integer('blocked_user_id').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pairUnique: unique('invitation_blocks_pair_unique').on(table.user_id, table.blocked_user_id),
    notSelf: check('invitation_blocks_not_self', sql`${table.user_id} <> ${table.blocked_user_id}`),
    blockedIdx: index('invitation_blocks_blocked_idx').on(table.blocked_user_id),
    userIdFk: foreignKey({ name: 'invitation_blocks_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
    blockedUserIdFk: foreignKey({ name: 'invitation_blocks_blocked_user_id_fkey', columns: [table.blocked_user_id], foreignColumns: [users.id] }).onDelete('cascade'),
  }),
);

// ---------------------------------------------------------------------------
// pending_email_invitations (0034) — an invitation to an address with no verified account yet
// ---------------------------------------------------------------------------
// Becomes a normal pending trip_collaborators row when that address is first verified (queries/collaborators.ts,
// materializeEmailInvitations). Never mailed: the app does not write to an address it has not verified.
export const pendingEmailInvitations = pgTable(
  'pending_email_invitations',
  {
    id: serial('id').primaryKey(),
    trip_id: integer('trip_id').notNull(),
    invited_by: integer('invited_by').notNull(),
    email: text('email').notNull(),
    role: text('role').$type<'viewer' | 'editor'>().notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    // 0040: when the invitation e-mail to this address was last claimed (INVITE_EMAIL_ENABLED, docs/design/INVITATIONS.md).
    // NULL = never e-mailed. The per-owner and per-address caps and the 24-hour resend gap are counted from it.
    notified_at: timestamp('notified_at', { withTimezone: true }),
  },
  (table) => ({
    tripEmailUnique: unique('pending_email_invitations_trip_email_unique').on(table.trip_id, table.email),
    notifiedOwnerIdx: index('pending_email_invitations_notified_owner_idx').on(table.invited_by, table.notified_at),
    emailIdx: index('pending_email_invitations_email_idx').on(table.email),
    ownerIdx: index('pending_email_invitations_owner_idx').on(table.invited_by, table.expires_at),
    tripIdFk: foreignKey({ name: 'pending_email_invitations_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    invitedByFk: foreignKey({ name: 'pending_email_invitations_invited_by_fkey', columns: [table.invited_by], foreignColumns: [users.id] }).onDelete('cascade'),
    emailCheck: check(
      'pending_email_invitations_email_check',
      sql`${table.email} = lower(btrim(${table.email})) AND ${table.email} <> '' AND length(${table.email}) <= 320`,
    ),
    roleCheck: check('pending_email_invitations_role_check', sql`${table.role} IN ('viewer', 'editor')`),
  }),
);

// ---------------------------------------------------------------------------
// trip_transfers (0027) — an open offer to hand a trip to one of its members
// ---------------------------------------------------------------------------
// At most one per trip (the trip id is the key). Valid only while `from_user_id` still owns the trip and the
// recipient is still an accepted member; accepting moves trips.user_id in ONE statement (queries/transfers.ts).
export const tripTransfers = pgTable(
  'trip_transfers',
  {
    trip_id: integer('trip_id').primaryKey(),
    from_user_id: integer('from_user_id').notNull(),
    to_user_id: integer('to_user_id').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    distinctCheck: check('trip_transfers_distinct_check', sql`${table.from_user_id} <> ${table.to_user_id}`),
    toIdx: index('trip_transfers_to_idx').on(table.to_user_id),
    fromIdx: index('trip_transfers_from_idx').on(table.from_user_id),
    tripIdFk: foreignKey({ name: 'trip_transfers_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    fromUserIdFk: foreignKey({ name: 'trip_transfers_from_user_id_fkey', columns: [table.from_user_id], foreignColumns: [users.id] }).onDelete('cascade'),
    toUserIdFk: foreignKey({ name: 'trip_transfers_to_user_id_fkey', columns: [table.to_user_id], foreignColumns: [users.id] }).onDelete('cascade'),
  }),
);

// ---------------------------------------------------------------------------
// trip_calendar_feeds (0021) — the private calendar subscription link of a trip
// ---------------------------------------------------------------------------
// A row exists exactly while the owner has the feed ON; `token` is 256 random bits, never logged. Its own
// table so the credential is not part of any whole-row `trips` select (see the migration).
export const tripCalendarFeeds = pgTable(
  'trip_calendar_feeds',
  {
    trip_id: integer('trip_id').primaryKey(),
    token: varchar('token', { length: 64 }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    rotated_at: timestamp('rotated_at', { withTimezone: true }).notNull().defaultNow(),
    content_hash: varchar('content_hash', { length: 64 }),
    modified_at: timestamp('modified_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tokenIdx: uniqueIndex('trip_calendar_feeds_token_idx').on(table.token),
    tokenCheck: check('trip_calendar_feeds_token_check', sql`${table.token} ~ '^[A-Za-z0-9_-]{43}$'`),
    tripIdFk: foreignKey({ name: 'trip_calendar_feeds_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
  }),
);

// ---------------------------------------------------------------------------
// credential_leases (0022) — one short lease per user for the calls that change the account's credentials
// ---------------------------------------------------------------------------
export const credentialLeases = pgTable(
  'credential_leases',
  {
    user_id: integer('user_id').primaryKey(),
    held_until: timestamp('held_until', { withTimezone: true }).notNull(),
  },
  (table) => ({
    userIdFk: foreignKey({ name: 'credential_leases_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
  }),
);

// ---------------------------------------------------------------------------
// destinations
// ---------------------------------------------------------------------------
export const destinations = pgTable(
  'destinations',
  {
    id: serial('id').primaryKey(),
    // 0028: bumped by every PATCH/PUT of the row; the client sends it back as If-Match (queries/versioning.ts).
    version: integer('version').notNull().default(1),
    trip_id: integer('trip_id').notNull(),
    city_name: varchar('city_name', { length: 255 }).notNull(),
    country: varchar('country', { length: 100 }).notNull(),
    start_date: date('start_date'),
    end_date: date('end_date'),
    lat: numeric('lat', { precision: 10, scale: 7 }),
    lng: numeric('lng', { precision: 10, scale: 7 }),
    zoom_level: integer('zoom_level').default(12),
    order_index: integer('order_index').notNull().default(0),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    latLngRange: latLngRange('destinations_lat_lng_range', table.lat, table.lng),
    // Target of transits' composite foreign keys (0018).
    tripIdIdIdx: uniqueIndex('destinations_trip_id_id_idx').on(table.trip_id, table.id),
    tripIdFk: foreignKey({ name: 'destinations_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    tripIdx: index('destinations_trip_id_idx').on(table.trip_id),
  }),
);

export const destinationsRelations = relations(destinations, ({ one, many }) => ({
  trip: one(trips, {
    fields: [destinations.trip_id],
    references: [trips.id],
  }),
  hotel: one(hotels, {
    fields: [destinations.id],
    references: [hotels.destination_id],
  }),
  days: many(days),
}));

// ---------------------------------------------------------------------------
// hotels
// ---------------------------------------------------------------------------
export const hotels = pgTable(
  'hotels',
  {
    id: serial('id').primaryKey(),
    // 0028: bumped by every PATCH/PUT of the row; the client sends it back as If-Match (queries/versioning.ts).
    version: integer('version').notNull().default(1),
    destination_id: integer('destination_id').notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    lat: numeric('lat', { precision: 10, scale: 7 }),
    lng: numeric('lng', { precision: 10, scale: 7 }),
    check_in_date: date('check_in_date'),
    check_out_date: date('check_out_date'),
    url: text('url'),
  },
  (table) => ({
    latLngRange: latLngRange('hotels_lat_lng_range', table.lat, table.lng),
    urlLength: textLength('hotels_url_length_check', table.url, 2048),
    // One hotel per destination, enforced by the DB so concurrent PUTs cannot
    // leave duplicates (the relation is declared one-to-one).
    destinationIdx: uniqueIndex('hotels_destination_id_idx').on(table.destination_id),
    destinationIdFk: foreignKey({ name: 'hotels_destination_id_fkey', columns: [table.destination_id], foreignColumns: [destinations.id] }).onDelete('cascade'),
  }),
);

export const hotelsRelations = relations(hotels, ({ one }) => ({
  destination: one(destinations, {
    fields: [hotels.destination_id],
    references: [destinations.id],
  }),
}));

// ---------------------------------------------------------------------------
// days
// ---------------------------------------------------------------------------
export const days = pgTable(
  'days',
  {
    id: serial('id').primaryKey(),
    // 0028: bumped by every PATCH of the row; the client sends it back as If-Match (queries/versioning.ts).
    version: integer('version').notNull().default(1),
    destination_id: integer('destination_id').notNull(),
    date: date('date').notNull(),
    label: varchar('label', { length: 255 }),
    color_hex: varchar('color_hex', { length: 7 }),
    order_index: integer('order_index').notNull().default(0),
    // 0037 (SV-04): the version of the ORDER of the day's places, bumped by every reorder; If-Match on reorder. Its own
    // counter, not `version` (a label edit and a drag are independent) nor the trip's (one drag would stale the trip).
    order_version: integer('order_version').notNull().default(1),
  },
  (table) => ({
    destinationIdFk: foreignKey({ name: 'days_destination_id_fkey', columns: [table.destination_id], foreignColumns: [destinations.id] }).onDelete('cascade'),
    destinationIdx: index('days_destination_id_idx').on(table.destination_id),
  }),
);

export const daysRelations = relations(days, ({ one, many }) => ({
  destination: one(destinations, {
    fields: [days.destination_id],
    references: [destinations.id],
  }),
  activities: many(activities),
}));

// ---------------------------------------------------------------------------
// activities
// ---------------------------------------------------------------------------
export const activities = pgTable(
  'activities',
  {
    id: serial('id').primaryKey(),
    // 0028: bumped by every PATCH/PUT of the row; the client sends it back as If-Match (queries/versioning.ts).
    version: integer('version').notNull().default(1),
    day_id: integer('day_id').notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    lat: numeric('lat', { precision: 10, scale: 7 }),
    lng: numeric('lng', { precision: 10, scale: 7 }),
    notes: text('notes'),
    is_optional: boolean('is_optional').notNull().default(false),
    is_generic: boolean('is_generic').notNull().default(false),
    maps_url: text('maps_url'),
    order_index: integer('order_index').notNull().default(0),
    time: text('time'),
    // 0044: the street address of the place, as the person writes it (plain text, not geocoded, not a link). Printed
    // under the place's name (modules/printDoc.ts); null for every place made before it.
    address: text('address'),
  },
  (table) => ({
    latLngRange: latLngRange('activities_lat_lng_range', table.lat, table.lng),
    notesLength: textLength('activities_notes_length_check', table.notes, 5000),
    mapsUrlLength: textLength('activities_maps_url_length_check', table.maps_url, 2048),
    addressLength: textLength('activities_address_length_check', table.address, 500),
    dayIdFk: foreignKey({ name: 'activities_day_id_fkey', columns: [table.day_id], foreignColumns: [days.id] }).onDelete('cascade'),
    dayIdx: index('activities_day_id_idx').on(table.day_id),
  }),
);

export const activitiesRelations = relations(activities, ({ one }) => ({
  day: one(days, {
    fields: [activities.day_id],
    references: [days.id],
  }),
  // WP-16: who created the place (the inverse side is activityAuthorsRelations). Read only by getTripById.
  author: one(activityAuthors),
}));

// ---------------------------------------------------------------------------
// bank_places (0039): the place bank of a trip, ideas without a day (docs/design/PLACE-BANK.md)
// ---------------------------------------------------------------------------
// Its own table, not activities with a null day: nothing that reads days and places (the public page, the calendar feed,
// print, the dashboard counts) ever sees an idea. Scheduling one (POST .../bank/:id/schedule) deletes the row and creates
// an activity in the same transaction. At most TRIP_QUOTAS.bank_places rows per trip (trip-quotas.ts).
export const bankPlaces = pgTable(
  'bank_places',
  {
    id: serial('id').primaryKey(),
    // Bumped by a change of the row; If-Match on delete and on schedule (queries/versioning.ts).
    version: integer('version').notNull().default(1),
    trip_id: integer('trip_id').notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    lat: numeric('lat', { precision: 10, scale: 7 }),
    lng: numeric('lng', { precision: 10, scale: 7 }),
    notes: text('notes'),
    maps_url: text('maps_url'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // 0043: the city the idea is for, or null for an idea of the whole trip (shown in every city). A city that goes away
    // leaves its ideas in the bank for the whole trip (SET NULL), never deletes them.
    destination_id: integer('destination_id'),
  },
  (table) => ({
    latLngRange: latLngRange('bank_places_lat_lng_range', table.lat, table.lng),
    notesLength: textLength('bank_places_notes_length_check', table.notes, 5000),
    mapsUrlLength: textLength('bank_places_maps_url_length_check', table.maps_url, 2048),
    tripIdFk: foreignKey({ name: 'bank_places_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    tripIdx: index('bank_places_trip_id_idx').on(table.trip_id),
    destinationIdFk: foreignKey({ name: 'bank_places_destination_id_fkey', columns: [table.destination_id], foreignColumns: [destinations.id] }).onDelete('set null'),
    destinationIdx: index('bank_places_destination_id_idx').on(table.destination_id),
  }),
);

// ---------------------------------------------------------------------------
// trip_invite_links (0040): a shareable invitation link of a trip (docs/design/INVITATIONS.md)
// ---------------------------------------------------------------------------
// The link carries 256 random bits; only their SHA-256 is stored (token_hash), so a database read cannot rebuild a link.
// Opening it signed in joins the trip with `role`. Live while not revoked, not expired and under max_uses (NULL = no
// limit). Goes with the trip (cascade) and with the person who made it (account deletion erases it explicitly too).
export const tripInviteLinks = pgTable(
  'trip_invite_links',
  {
    id: serial('id').primaryKey(),
    trip_id: integer('trip_id').notNull(),
    created_by: integer('created_by').notNull(),
    token_hash: text('token_hash').notNull(),
    role: text('role').$type<'viewer' | 'editor'>().notNull(),
    max_uses: integer('max_uses'),
    uses: integer('uses').notNull().default(0),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => ({
    tokenHashUnique: unique('trip_invite_links_token_hash_unique').on(table.token_hash),
    tokenHashCheck: check('trip_invite_links_token_hash_check', sql`${table.token_hash} ~ '^[0-9a-f]{64}$'`),
    roleCheck: check('trip_invite_links_role_check', sql`${table.role} IN ('viewer', 'editor')`),
    maxUsesCheck: check('trip_invite_links_max_uses_check', sql`${table.max_uses} IS NULL OR ${table.max_uses} BETWEEN 1 AND 50`),
    usesCheck: check(
      'trip_invite_links_uses_check',
      sql`${table.uses} >= 0 AND (${table.max_uses} IS NULL OR ${table.uses} <= ${table.max_uses})`,
    ),
    expiryCheck: check('trip_invite_links_expiry_check', sql`${table.expires_at} > ${table.created_at}`),
    tripIdFk: foreignKey({ name: 'trip_invite_links_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    createdByFk: foreignKey({ name: 'trip_invite_links_created_by_fkey', columns: [table.created_by], foreignColumns: [users.id] }).onDelete('cascade'),
    tripIdx: index('trip_invite_links_trip_id_idx').on(table.trip_id, table.created_at),
  }),
);

export const bankPlacesRelations = relations(bankPlaces, ({ one }) => ({
  trip: one(trips, {
    fields: [bankPlaces.trip_id],
    references: [trips.id],
  }),
}));

// ---------------------------------------------------------------------------
// transits (0018): a leg between two stops of one trip
// ---------------------------------------------------------------------------
export const TRANSIT_MODES = ['flight', 'train', 'bus', 'car', 'ferry', 'other'] as const;
export type TransitMode = (typeof TRANSIT_MODES)[number];

export const transits = pgTable(
  'transits',
  {
    id: serial('id').primaryKey(),
    // 0028: bumped by every PATCH/PUT of the row; the client sends it back as If-Match (queries/versioning.ts).
    version: integer('version').notNull().default(1),
    trip_id: integer('trip_id').notNull(),
    from_destination_id: integer('from_destination_id').notNull(),
    to_destination_id: integer('to_destination_id').notNull(),
    mode: text('mode').$type<TransitMode>().notNull(),
    carrier: varchar('carrier', { length: 100 }),
    number: varchar('number', { length: 40 }),
    from_place: varchar('from_place', { length: 255 }),
    to_place: varchar('to_place', { length: 255 }),
    // Wall-clock time at the place (no time zone), 'YYYY-MM-DD HH:MM:SS' when read.
    depart_at: timestamp('depart_at', { mode: 'string' }),
    arrive_at: timestamp('arrive_at', { mode: 'string' }),
    // User data (booking reference): never logged, not in the public payload.
    reference_code: varchar('reference_code', { length: 64 }),
    notes: text('notes'),
    // 0030: optional price of the leg, the owner's private data (same units and limits as a budget expense).
    price_minor: bigint('price_minor', { mode: 'number' }),
    price_currency: char('price_currency', { length: 3 }),
    order_index: integer('order_index').notNull().default(0),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // The stops must belong to the leg's own trip (the target is destinations_trip_id_id_idx).
    fromStop: foreignKey({
      name: 'transits_from_stop_fk',
      columns: [table.trip_id, table.from_destination_id],
      foreignColumns: [destinations.trip_id, destinations.id],
    }).onDelete('cascade'),
    toStop: foreignKey({
      name: 'transits_to_stop_fk',
      columns: [table.trip_id, table.to_destination_id],
      foreignColumns: [destinations.trip_id, destinations.id],
    }).onDelete('cascade'),
    tripIdx: index('transits_trip_id_idx').on(table.trip_id, table.order_index, table.id),
    modeCheck: check('transits_mode_check', sql`${table.mode} IN ('flight', 'train', 'bus', 'car', 'ferry', 'other')`),
    distinctStops: check('transits_distinct_stops_check', sql`${table.from_destination_id} <> ${table.to_destination_id}`),
    timesOrder: check(
      'transits_times_order_check',
      sql`${table.depart_at} IS NULL OR ${table.arrive_at} IS NULL OR ${table.arrive_at} >= ${table.depart_at}`,
    ),
    notesLength: check('transits_notes_length_check', sql`${table.notes} IS NULL OR char_length(${table.notes}) <= 2000`),
    priceCheck: check(
      'transits_price_check',
      sql`(${table.price_minor} IS NULL AND ${table.price_currency} IS NULL)
        OR (${table.price_minor} IS NOT NULL AND ${table.price_currency} IS NOT NULL
            AND ${table.price_minor} >= 0 AND ${table.price_minor} <= 1000000000000
            AND ${table.price_currency} ~ '^[A-Z]{3}$')`,
    ),
    tripIdFk: foreignKey({ name: 'transits_trip_id_trips_id_fk', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
  }),
);

export const transitsRelations = relations(transits, ({ one }) => ({
  trip: one(trips, { fields: [transits.trip_id], references: [trips.id] }),
}));

// ---------------------------------------------------------------------------
// email_otp_codes
// ---------------------------------------------------------------------------
export const pendingRecovery = pgTable('pending_recovery', {
  email: text('email').primaryKey(),
  keycloak_id: text('keycloak_id').notNull(),
  code_hash: text('code_hash').notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
  used_at: timestamp('used_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  window_started_at: timestamp('window_started_at', { withTimezone: true }).notNull().defaultNow(),
  issued_count: integer('issued_count').notNull().default(1),
});

/** AU-02 (0035): failed one-time-code guesses per account subject and purpose, in a rolling 24-hour window. */
export const otpFailures = pgTable(
  'otp_failures',
  {
    subject: text('subject').notNull(),
    purpose: text('purpose').$type<'login' | 'email_verify' | 'recovery' | 'password_change'>().notNull(),
    window_started_at: timestamp('window_started_at', { withTimezone: true }).notNull().defaultNow(),
    failures: integer('failures').notNull().default(0),
  },
  (table) => ({
    pk: primaryKey({ name: 'otp_failures_pkey', columns: [table.subject, table.purpose] }),
    subjectCheck: check('otp_failures_subject_check', sql`length(${table.subject}) BETWEEN 1 AND 255`),
    purposeCheck: check(
      'otp_failures_purpose_check',
      sql`${table.purpose} IN ('login', 'email_verify', 'recovery', 'password_change')`,
    ),
    failuresCheck: check('otp_failures_failures_check', sql`${table.failures} >= 0`),
  }),
);

export const emailOtpCodes = pgTable(
  'email_otp_codes',
  {
    id: serial('id').primaryKey(),
    user_id: integer('user_id').notNull(),
    code_hash: text('code_hash').notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    used_at: timestamp('used_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    // What the code may be used for: a code issued for one flow never
    // verifies another (CHECK in migration 0011).
    purpose: text('purpose').$type<'login' | 'email_verify' | 'recovery' | 'password_change'>().notNull().default('login'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // DATA-01: every OTP lookup filters by user_id + expires_at (was a full scan).
    userExpiresIdx: index('email_otp_codes_user_id_expires_at_idx').on(
      table.user_id,
      table.expires_at,
    ),
    userIdFk: foreignKey({ name: 'email_otp_codes_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
    purposeCheck: check(
      'email_otp_codes_purpose_check',
      sql`${table.purpose} IN ('login', 'email_verify', 'recovery', 'password_change')`,
    ),
  }),
);

// ---------------------------------------------------------------------------
// Trip budget (0019): owner-only, never part of the public share payload.
// Money is an integer in the currency's minor unit (see migration 0019).
// ---------------------------------------------------------------------------
export const EXPENSE_KINDS = ['planned', 'actual'] as const;
export const EXPENSE_CATEGORIES = ['lodging', 'transport', 'food', 'leisure', 'other'] as const;

export const tripBudgets = pgTable(
  'trip_budgets',
  {
    trip_id: integer('trip_id').primaryKey(),
    base_currency: char('base_currency', { length: 3 }).notNull(),
    // 0037 (SV-04): one version for the base currency and the exchange rates, bumped by every write of either.
    version: integer('version').notNull().default(1),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tripIdFk: foreignKey({ name: 'trip_budgets_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    baseCurrencyCheck: check('trip_budgets_base_currency_check', sql`${table.base_currency} ~ '^[A-Z]{3}$'`),
  }),
);

export const tripExpenses = pgTable(
  'trip_expenses',
  {
    id: serial('id').primaryKey(),
    trip_id: integer('trip_id').notNull(),
    kind: text('kind').$type<(typeof EXPENSE_KINDS)[number]>().notNull(),
    category: text('category').$type<(typeof EXPENSE_CATEGORIES)[number]>().notNull(),
    description: varchar('description', { length: 255 }).notNull(),
    // Below 1e12 (CHECK), so it is an exact JS number.
    amount_minor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    paid_on: date('paid_on'),
    // 0030: the leg this expense pays for. The leg is deleted, the expense stays (SET NULL); that it is a leg
    // of the same trip is checked by the route.
    transit_id: integer('transit_id'),
    // 0037 (SV-04): bumped by every PATCH of the expense; If-Match on PATCH and DELETE.
    version: integer('version').notNull().default(1),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tripIdx: index('trip_expenses_trip_idx').on(table.trip_id),
    transitIdx: index('trip_expenses_transit_idx').on(table.transit_id).where(sql`${table.transit_id} IS NOT NULL`),
    tripIdFk: foreignKey({ name: 'trip_expenses_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    transitIdFk: foreignKey({ name: 'trip_expenses_transit_id_fkey', columns: [table.transit_id], foreignColumns: [transits.id] }).onDelete('set null'),
    kindCheck: check('trip_expenses_kind_check', sql`${table.kind} IN ('planned', 'actual')`),
    categoryCheck: check(
      'trip_expenses_category_check',
      sql`${table.category} IN ('lodging', 'transport', 'food', 'leisure', 'other')`,
    ),
    amountCheck: check(
      'trip_expenses_amount_minor_check',
      sql`${table.amount_minor} >= 0 AND ${table.amount_minor} <= 1000000000000`,
    ),
    currencyCheck: check('trip_expenses_currency_check', sql`${table.currency} ~ '^[A-Z]{3}$'`),
  }),
);

export const tripFxRates = pgTable(
  'trip_fx_rates',
  {
    trip_id: integer('trip_id').notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    // Base-currency units per one major unit of `currency`, times 1e8.
    rate_e8: bigint('rate_e8', { mode: 'number' }).notNull(),
    as_of: date('as_of').notNull(),
  },
  (table) => ({
    pk: primaryKey({ name: 'trip_fx_rates_pkey', columns: [table.trip_id, table.currency] }),
    tripIdFk: foreignKey({ name: 'trip_fx_rates_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    currencyCheck: check('trip_fx_rates_currency_check', sql`${table.currency} ~ '^[A-Z]{3}$'`),
    rateCheck: check(
      'trip_fx_rates_rate_e8_check',
      sql`${table.rate_e8} > 0 AND ${table.rate_e8} <= 1000000000000000`,
    ),
  }),
);

// ---------------------------------------------------------------------------
// idempotency_keys (0031, WP-11): the stored answer of a create sent with an `Idempotency-Key`, for 7 days.
// See routes/idempotency.ts and db/queries/idempotency.ts.
// ---------------------------------------------------------------------------
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    user_id: integer('user_id').notNull(),
    key: varchar('key', { length: 128 }).notNull(),
    request_hash: char('request_hash', { length: 64 }).notNull(),
    status: smallint('status'),
    response: jsonb('response'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '7 days'`),
  },
  (table) => ({
    pk: primaryKey({ name: 'idempotency_keys_pkey', columns: [table.user_id, table.key] }),
    expiresIdx: index('idempotency_keys_expires_idx').on(table.expires_at),
    userIdFk: foreignKey({ name: 'idempotency_keys_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
  }),
);

// ---------------------------------------------------------------------------
// activity_authors (0032, WP-16): who created each place, for "Added by X" on a shared trip.
// Written by createActivity; read only by getTripById, for the owner and the accepted collaborators of the trip.
// ---------------------------------------------------------------------------
export const activityAuthors = pgTable(
  'activity_authors',
  {
    activity_id: integer('activity_id').primaryKey(),
    user_id: integer('user_id').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userIdx: index('activity_authors_user_idx').on(table.user_id),
    activityIdFk: foreignKey({ name: 'activity_authors_activity_id_fkey', columns: [table.activity_id], foreignColumns: [activities.id] }).onDelete('cascade'),
    userIdFk: foreignKey({ name: 'activity_authors_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
  }),
);

export const activityAuthorsRelations = relations(activityAuthors, ({ one }) => ({
  activity: one(activities, { fields: [activityAuthors.activity_id], references: [activities.id] }),
  user: one(users, { fields: [activityAuthors.user_id], references: [users.id] }),
}));

// ---------------------------------------------------------------------------
// app_events (0015, APPEV-01): privacy-first product events
//
// A closed set of event types, a timestamp and, at most, a pseudonymous actor
// (HMAC-SHA256 of the Keycloak subject under a server secret, never the id
// itself). Deliberately NOT stored: IP, e-mail, user agent, trip ids, names or
// any free text. The DB enforces both closed shapes (CHECK constraints), so a
// bug in the app cannot widen what is kept. Rows are purged after 90 days.
// ---------------------------------------------------------------------------
export const APP_EVENT_TYPES = [
  'signup_verified',
  'trip_created',
  'trip_shared',
  'trip_deleted',
  'otp_failed',
  'ratelimit',
] as const;
export type AppEventType = (typeof APP_EVENT_TYPES)[number];

export const appEvents = pgTable(
  'app_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    event_type: text('event_type', { enum: APP_EVENT_TYPES }).notNull(),
    // 64 lower-case hex chars (HMAC-SHA256) or NULL (no secret configured, or an unauthenticated flow).
    actor: varchar('actor', { length: 64 }),
  },
  (table) => ({
    createdIdx: index('app_events_created_idx').on(table.created_at),
    typeCreatedIdx: index('app_events_type_created_idx').on(table.event_type, table.created_at),
    typeCheck: check(
      'app_events_event_type_check',
      sql`${table.event_type} IN ('signup_verified', 'trip_created', 'trip_shared', 'trip_deleted', 'otp_failed', 'ratelimit')`,
    ),
    actorCheck: check('app_events_actor_check', sql`${table.actor} IS NULL OR ${table.actor} ~ '^[0-9a-f]{64}$'`),
  }),
);

// ---------------------------------------------------------------------------
// client_errors (0016, CLIENTERR-01): uncaught browser errors
//
// The one table that holds text written by a browser, so it is separate from app_events and as narrow as it
// can be: a kind, a short message, a truncated stack and the page PATH (the DB refuses '?' and '#'). Nothing
// that identifies a person or a device (no actor, IP, user agent, cookie, token), and the text is scrubbed of
// e-mail addresses, JWTs and one-time codes before it is stored. Purged after 90 days with app_events.
// ---------------------------------------------------------------------------
export const CLIENT_ERROR_KINDS = ['error', 'unhandledrejection'] as const;
export type ClientErrorKind = (typeof CLIENT_ERROR_KINDS)[number];

export const clientErrors = pgTable(
  'client_errors',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    kind: text('kind', { enum: CLIENT_ERROR_KINDS }).notNull(),
    message: varchar('message', { length: 300 }).notNull(),
    stack: varchar('stack', { length: 2000 }),
    path: varchar('path', { length: 200 }).notNull(),
  },
  (table) => ({
    createdIdx: index('client_errors_created_idx').on(table.created_at),
    kindCheck: check('client_errors_kind_check', sql`${table.kind} IN ('error', 'unhandledrejection')`),
    pathCheck: check(
      'client_errors_path_check',
      sql`${table.path} LIKE '/%' AND position('?' in ${table.path}) = 0 AND position('#' in ${table.path}) = 0`,
    ),
  }),
);

// ---------------------------------------------------------------------------
// agent_proposals and agent_runs (0038, audit 2026-12-12 item 15): the planner agent behind AI_AGENT_ENABLED.
//
// agent_proposals: what a run proposed, validated (agent/schemas.ts ProposedChangeSet), for the person who ran it to
// accept within 24 hours (expires_at). Holds the model's proposed names and notes, which accepting writes, and nothing
// else: no prompt, no key. Accepting applies it through the normal writes under the trip's write lock (routes/agent.ts).
//
// agent_runs: the audit row of each run. Counters, the tool calls by name with a summary of their checked arguments
// (ids, numbers, lengths, op kinds; never their text), the outcome and the proposal. No API key, no prompt, no request
// text, no answer text.
//
// Retention: both are deleted 30 days after created_at (agent/records.ts pruneAgentRecords, run on every new run), and
// with the account (account/deletion.ts). A trip's proposals go with the trip; its runs keep their counters, unlinked.
// ---------------------------------------------------------------------------
export const AGENT_PROPOSAL_STATUSES = ['pending', 'accepted', 'stale'] as const;
export type AgentProposalStatus = (typeof AGENT_PROPOSAL_STATUSES)[number];

export const agentProposals = pgTable(
  'agent_proposals',
  {
    id: serial('id').primaryKey(),
    trip_id: integer('trip_id').notNull(),
    user_id: integer('user_id').notNull(),
    change_set: jsonb('change_set').notNull(),
    op_count: smallint('op_count').notNull(),
    status: text('status', { enum: AGENT_PROPOSAL_STATUSES }).notNull().default('pending'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '24 hours'`),
    decided_at: timestamp('decided_at', { withTimezone: true }),
  },
  (table) => ({
    tripIdx: index('agent_proposals_trip_id_idx').on(table.trip_id),
    userCreatedIdx: index('agent_proposals_user_created_idx').on(table.user_id, table.created_at),
    createdIdx: index('agent_proposals_created_idx').on(table.created_at),
    tripFk: foreignKey({ name: 'agent_proposals_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('cascade'),
    userFk: foreignKey({ name: 'agent_proposals_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
    statusCheck: check('agent_proposals_status_check', sql`${table.status} IN ('pending', 'accepted', 'stale')`),
    opCountCheck: check('agent_proposals_op_count_check', sql`${table.op_count} BETWEEN 1 AND 50`),
    changeSetCheck: check('agent_proposals_change_set_check', sql`jsonb_typeof(${table.change_set}) = 'object'`),
  }),
);

export const AGENT_RUN_PROVIDERS = ['gemini', 'openai', 'openrouter'] as const;

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: serial('id').primaryKey(),
    user_id: integer('user_id').notNull(),
    trip_id: integer('trip_id'),
    provider: text('provider', { enum: AGENT_RUN_PROVIDERS }).notNull(),
    model: varchar('model', { length: 100 }).notNull(),
    status: text('status').notNull(),
    error_kind: text('error_kind'),
    steps: smallint('steps').notNull(),
    request_chars: integer('request_chars').notNull(),
    context_chars: integer('context_chars').notNull(),
    model_requests: smallint('model_requests').notNull().default(0),
    input_tokens: integer('input_tokens').notNull().default(0),
    output_tokens: integer('output_tokens').notNull().default(0),
    sent_chars: integer('sent_chars').notNull().default(0),
    received_chars: integer('received_chars').notNull().default(0),
    tool_calls: jsonb('tool_calls').notNull().default(sql`'[]'::jsonb`),
    op_count: smallint('op_count').notNull().default(0),
    proposal_id: integer('proposal_id'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userCreatedIdx: index('agent_runs_user_created_idx').on(table.user_id, table.created_at),
    createdIdx: index('agent_runs_created_idx').on(table.created_at),
    tripIdx: index('agent_runs_trip_id_idx').on(table.trip_id),
    proposalIdx: index('agent_runs_proposal_id_idx').on(table.proposal_id),
    userFk: foreignKey({ name: 'agent_runs_user_id_fkey', columns: [table.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
    tripFk: foreignKey({ name: 'agent_runs_trip_id_fkey', columns: [table.trip_id], foreignColumns: [trips.id] }).onDelete('set null'),
    proposalFk: foreignKey({ name: 'agent_runs_proposal_id_fkey', columns: [table.proposal_id], foreignColumns: [agentProposals.id] }).onDelete('set null'),
    providerCheck: check('agent_runs_provider_check', sql`${table.provider} IN ('gemini', 'openai', 'openrouter')`),
    statusCheck: check(
      'agent_runs_status_check',
      sql`${table.status} IN ('done', 'step_cap', 'size_cap', 'trip_not_found', 'model_error', 'provider_error')`,
    ),
    errorKindCheck: check(
      'agent_runs_error_kind_check',
      sql`${table.error_kind} IS NULL OR ${table.error_kind} IN ('auth', 'rate_limit', 'server', 'network', 'timeout', 'model_unavailable', 'blocked', 'truncated', 'too_large', 'bad_request', 'bad_response')`,
    ),
    toolCallsCheck: check('agent_runs_tool_calls_check', sql`jsonb_typeof(${table.tool_calls}) = 'array'`),
  }),
);
