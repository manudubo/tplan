import { z } from 'zod';
import { COLLABORATOR_ROLES } from '../db/queries/access';
import { currencyCode, MAX_AMOUNT_MINOR } from './budget';
import { rule } from './issues';

// ---------------------------------------------------------------------------
// Shared field helpers
// ---------------------------------------------------------------------------

/**
 * Free text that Postgres can store. TEXT/VARCHAR/JSONB reject U+0000, so
 * a NUL used to reach the INSERT and come back as a 500.
 */
const text = () => z.string().regex(/^[^\u0000]*$/, 'must not contain NUL characters');

/** Single-line form values: trim boundaries before length/shape validation. */
const field = () => text().trim();

/**
 * SV-03 / BE-02: upper bounds for free text and URLs. The database enforces the same numbers with
 * CHECK (char_length(...) <= N) (migration 0036), so a write that skips this layer still stops there.
 * zod counts UTF-16 units and Postgres counts code points, so zod is the stricter of the two.
 */
export const TEXT_LIMITS = { description: 5000, notes: 5000, url: 2048, address: 500 } as const;

/** True if any string or key anywhere inside `value` contains U+0000. */
function containsNul(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
      if (v.includes('\u0000')) return true;
    } else if (v !== null && typeof v === 'object') {
      for (const [k, child] of Object.entries(v)) {
        if (k.includes('\u0000')) return true;
        stack.push(child);
      }
    }
  }
  return false;
}

/**
 * ISO calendar date (YYYY-MM-DD) that Postgres can store. zod's .date()
 * accepts year 0000 (e.g. "0000-02-29"), which Postgres rejects with a 500.
 */
const isoDate = () =>
  z
    .string()
    .trim()
    .date()
    .refine((d) => !d.startsWith('0000-'), { message: 'year must be 0001 or later', params: rule('year_min') });

/** order_index column is int4: larger values failed at INSERT with a 500. */
const orderIndex = () => z.number().int().min(0).max(2_147_483_647);

/**
 * preferences is free-form JSON stored in JSONB. Unbounded nesting blew the
 * stack in JSON.stringify (500), and size was bounded only by the body cap.
 */
const PREFERENCES_MAX_DEPTH = 64;
const PREFERENCES_MAX_CHARS = 16 * 1024;

/** Nesting depth of a parsed JSON value, computed without recursion. */
function jsonDepth(value: unknown): number {
  let max = 0;
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop()!;
    if (v === null || typeof v !== 'object') continue;
    max = Math.max(max, depth);
    if (max > PREFERENCES_MAX_DEPTH) return max;
    for (const child of Object.values(v)) stack.push([child, depth + 1]);
  }
  return max;
}

/**
 * Why `preferences` cannot be stored, or null. Checks run in order and stop
 * at the first failure: depth first, so JSON.stringify never sees a value
 * deep enough to overflow the stack.
 */
function preferencesProblem(p: unknown): string | null {
  if (jsonDepth(p) > PREFERENCES_MAX_DEPTH) return `must be nested at most ${PREFERENCES_MAX_DEPTH} levels`;
  if (JSON.stringify(p).length > PREFERENCES_MAX_CHARS) return `must serialise to at most ${PREFERENCES_MAX_CHARS} characters`;
  if (containsNul(p)) return 'must not contain NUL characters';
  return null;
}

/** Plain decimal notation only: no hex, exponent, "NaN", "Infinity" or blanks. */
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * A latitude/longitude value. Accepts a JSON number or a decimal string (the
 * DB `numeric` columns round-trip as strings), rejects non-finite / non-decimal
 * input such as "null", "NaN" or "", and enforces the geographic range.
 * Output is a string because Drizzle expects strings for `numeric` columns.
 */
function coordinate(axis: 'lat' | 'lng') {
  const limit = axis === 'lat' ? 90 : 180;
  return z.union([z.number(), z.string()]).transform((raw, ctx) => {
    const str = typeof raw === 'string' ? raw.trim() : String(raw);
    const value = typeof raw === 'number' ? raw : DECIMAL_RE.test(str) ? Number(str) : NaN;
    if (!Number.isFinite(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${axis} must be a decimal number`, params: rule('coordinate_format', { axis }) });
      return z.NEVER;
    }
    if (value < -limit || value > limit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${axis} must be between -${limit} and ${limit}`,
        params: rule('coordinate_range', { axis, minimum: -limit, maximum: limit }),
      });
      return z.NEVER;
    }
    return str;
  });
}

/**
 * An absolute http(s) URL. z.string().url() alone also accepts `javascript:`,
 * `data:`, `vbscript:` and `file:` URLs, which become stored XSS once a view
 * renders the value as a link or image (public trips are shared). Built on
 * text() so a NUL cannot reach Postgres either.
 */
const httpUrl = field()
  .max(TEXT_LIMITS.url)
  .url()
  .refine(
    (value) => {
      try {
        return /^https?:$/i.test(new URL(value).protocol);
      } catch {
        return true; // not a URL at all — already reported by .url()
      }
    },
    { message: 'URL must start with http:// or https://', params: rule('url_scheme') },
  );

/** 24-hour clock time as produced by <input type="time">: HH:MM or HH:MM:SS. */
const clockTime = z
  .string()
  .trim()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/, 'time must be HH:MM (24-hour)');

/**
 * PATCH bodies must change something (BIZ-09). Unknown keys are already
 * stripped by z.object, so `{}` and `{ unknown: 1 }` both fail here instead of
 * returning 200 having only bumped `updated_at`.
 */
function atLeastOneField(data: Record<string, unknown>, ctx: z.RefinementCtx): void {
  if (!Object.values(data).some((value) => value !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Request body must include at least one field to update',
      params: rule('empty_patch'),
    });
  }
}

/**
 * Null-safe date-range check (BIZ-06): only compares when both ends are
 * present, so partial-date records stay valid. Dates are already validated
 * as YYYY-MM-DD, so string comparison is calendar order (no Date/timezone
 * parsing involved). Equal dates are allowed (single-day ranges).
 */
export function dateOrder<K extends string>(startKey: K, endKey: K) {
  return (data: Partial<Record<K, string | null | undefined>>, ctx: z.RefinementCtx): void => {
    const start = data[startKey];
    const end = data[endKey];
    if (typeof start === 'string' && typeof end === 'string' && start > end) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [endKey],
        message: `${endKey} must be on or after ${startKey}`,
        params: rule('date_order', { start: startKey, end: endKey }),
      });
    }
  };
}

// ---------------------------------------------------------------------------
// Trip schemas
// ---------------------------------------------------------------------------

/** Most countries a trip may list (a rail pass across Europe is well under this). */
export const MAX_TRIP_COUNTRIES = 30;

/**
 * The countries the owner picked for a trip: ISO 3166-1 alpha-2 codes. Input is trimmed and
 * upper-cased ("jp" -> "JP"), each must be exactly two ASCII letters, duplicates collapse (order of
 * first appearance is kept) and at most MAX_TRIP_COUNTRIES are accepted. The code list itself is
 * not enforced here: a code the server does not know is harmless text, and the client picks from
 * the ISO list.
 */
export const tripCountries = z
  .array(
    z
      .string()
      .transform((c) => c.trim().toUpperCase())
      .pipe(z.string().regex(/^[A-Z]{2}$/, 'must be an ISO 3166-1 alpha-2 country code (two letters)')),
  )
  .max(MAX_TRIP_COUNTRIES, `at most ${MAX_TRIP_COUNTRIES} countries`)
  .transform((codes) => [...new Set(codes)]);

export const TripFields = z.object({
  name: field().min(1).max(255),
  description: text().max(TEXT_LIMITS.description).nullable().optional(),
  start_date: isoDate().nullable().optional(),
  end_date: isoDate().nullable().optional(),
  cover_image_url: httpUrl.nullable().optional(),
  is_public: z.boolean().optional().default(false),
  countries: tripCountries.optional(),
});

const tripDateOrder = dateOrder('start_date', 'end_date');

export const CreateTripSchema = TripFields.superRefine(tripDateOrder);

export const UpdateTripSchema = TripFields.partial()
  .superRefine(atLeastOneField)
  .superRefine(tripDateOrder);

// ---------------------------------------------------------------------------
// Destination schemas
// ---------------------------------------------------------------------------

export const DestinationFields = z.object({
  city_name: field().min(1).max(255),
  country: field().min(1).max(100),
  start_date: isoDate().nullable().optional(),
  end_date: isoDate().nullable().optional(),
  lat: coordinate('lat').nullable().optional(),
  lng: coordinate('lng').nullable().optional(),
  zoom_level: z.number().int().min(1).max(20).nullable().optional(),
  order_index: orderIndex().optional(),
});

const destinationDateOrder = dateOrder('start_date', 'end_date');

export const CreateDestinationSchema = DestinationFields.superRefine(destinationDateOrder);

export const UpdateDestinationSchema = DestinationFields.partial()
  .superRefine(atLeastOneField)
  .superRefine(destinationDateOrder);

// ---------------------------------------------------------------------------
// Day schemas
// ---------------------------------------------------------------------------

export const CreateDaySchema = z.object({
  date: isoDate(),
  label: field().max(255).nullable().optional(),
  color_hex: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'color_hex must be a valid 6-digit hex color')
    .nullable()
    .optional(),
  order_index: orderIndex().optional(),
});

export const UpdateDaySchema = CreateDaySchema.partial().superRefine(atLeastOneField);

// ---------------------------------------------------------------------------
// Activity schemas
// ---------------------------------------------------------------------------

export const CreateActivitySchema = z.object({
  name: field().min(1).max(255),
  lat: coordinate('lat').nullable().optional(),
  lng: coordinate('lng').nullable().optional(),
  notes: text().max(TEXT_LIMITS.notes).nullable().optional(),
  is_optional: z.boolean().optional(),
  is_generic: z.boolean().optional(),
  maps_url: httpUrl.nullable().optional(),
  order_index: orderIndex().optional(),
  time: clockTime.nullable().optional(),
  /** 0044: the place's street address as typed (plain text, one or more lines; printed under the name). */
  address: text().trim().max(TEXT_LIMITS.address).nullable().optional(),
});

export const UpdateActivitySchema = CreateActivitySchema.partial().superRefine(atLeastOneField);

export const ReorderActivitiesSchema = z.object({
  ordered_ids: z.array(z.number().int().positive()),
});

export const MoveActivitySchema = z.object({
  /** Day (of the same trip) the activity moves to. */
  target_day_id: z.number().int().positive(),
  /** 0-based slot in the target day; omitted = last. */
  index: z.number().int().min(0).optional(),
});

// ---------------------------------------------------------------------------
// Place bank (0039, docs/design/PLACE-BANK.md): ideas without a day
// ---------------------------------------------------------------------------

/** An idea: the fields of a place that make sense before it has a day (no time, no order, no optional or general flag). */
export const CreateBankPlaceSchema = z.object({
  name: field().min(1).max(255),
  lat: coordinate('lat').nullable().optional(),
  lng: coordinate('lng').nullable().optional(),
  notes: text().max(TEXT_LIMITS.notes).nullable().optional(),
  maps_url: httpUrl.nullable().optional(),
  /** 0043: the city of the trip the idea is for; null or omitted = the whole trip (shown in every city). */
  destination_id: z.number().int().positive().nullable().optional(),
});

/** Edit an idea (name, notes, its city, its place): any of the fields of an idea, at least one. */
export const UpdateBankPlaceSchema = CreateBankPlaceSchema.partial().superRefine(atLeastOneField);

export const ScheduleBankPlaceSchema = z.object({
  /** Day (of the same trip) the idea becomes a place of. */
  day_id: z.number().int().positive(),
  /** 0-based slot in that day; omitted = last. Bounded by the activities quota of a trip. */
  index: z.number().int().min(0).max(1999).optional(),
});

// ---------------------------------------------------------------------------
// Hotel schema
// ---------------------------------------------------------------------------

export const HotelFields = z.object({
  name: field().min(1).max(255),
  lat: coordinate('lat').nullable().optional(),
  lng: coordinate('lng').nullable().optional(),
  check_in_date: isoDate().nullable().optional(),
  check_out_date: isoDate().nullable().optional(),
  url: httpUrl.nullable().optional(),
});

const hotelDateOrder = dateOrder('check_in_date', 'check_out_date');

export const UpsertHotelSchema = HotelFields.superRefine(hotelDateOrder);

// ---------------------------------------------------------------------------
// Transit schemas (TRANSIT-01)
// ---------------------------------------------------------------------------

/** Kinds of leg between two stops; mirrors the transits_mode_check constraint. */
export const TRANSIT_MODE_VALUES = ['flight', 'train', 'bus', 'car', 'ferry', 'other'] as const;

/**
 * Local date and time of a leg: `YYYY-MM-DDTHH:MM` (what <input type="datetime-local"> produces),
 * optionally with seconds, `T` or a space between date and time. It is a wall-clock reading at the
 * place it refers to, with no zone or offset (a trailing `Z` or `+09:00` is rejected rather than
 * silently shifted). The output is normalised to `YYYY-MM-DDTHH:MM:SS`, so two values compare
 * correctly as plain strings.
 */
export const localDateTime = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/,
    'must be a local date and time like 2026-03-01T09:30',
  )
  .refine((v) => isoDate().safeParse(v.slice(0, 10)).success, { message: 'must be a real calendar date', params: rule('invalid_date') })
  .transform((v) => {
    const time = v.slice(11);
    return `${v.slice(0, 10)}T${time.length === 5 ? `${time}:00` : time}`;
  });

/** arrive_at must not be before depart_at; only compared when both are present. */
export function transitTimesOrder(
  data: { depart_at?: string | null | undefined; arrive_at?: string | null | undefined },
  ctx: z.RefinementCtx,
): void {
  if (typeof data.depart_at === 'string' && typeof data.arrive_at === 'string' && data.arrive_at < data.depart_at) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['arrive_at'],
      message: 'arrive_at must be on or after depart_at',
      params: rule('date_order', { start: 'depart_at', end: 'arrive_at' }),
    });
  }
}

const optionalText = (max: number) => field().max(max).nullable().optional();

const TransitFields = z.object({
  from_destination_id: z.number().int().positive().max(2_147_483_647),
  to_destination_id: z.number().int().positive().max(2_147_483_647),
  mode: z.enum(TRANSIT_MODE_VALUES),
  carrier: optionalText(100),
  number: optionalText(40),
  from_place: optionalText(255),
  to_place: optionalText(255),
  depart_at: localDateTime.nullable().optional(),
  arrive_at: localDateTime.nullable().optional(),
  // User data (booking reference / PNR): bounded, never logged.
  reference_code: optionalText(64),
  notes: text().max(2000).nullable().optional(),
  // Owner's private price of the leg (0030), validated like a budget expense: integer minor units + ISO 4217.
  price_minor: z.number().int().min(0).max(MAX_AMOUNT_MINOR).nullable().optional(),
  price_currency: currencyCode.nullable().optional(),
  order_index: orderIndex().optional(),
});

/** A price is an amount and a currency together; both null clears it. */
function priceTogether(
  data: { price_minor?: number | null | undefined; price_currency?: string | null | undefined },
  ctx: z.RefinementCtx,
): void {
  const { price_minor: amount, price_currency: currency } = data;
  if (amount === undefined && currency === undefined) return;
  const hasAmount = amount !== undefined && amount !== null;
  const hasCurrency = currency !== undefined && currency !== null;
  if (hasAmount !== hasCurrency) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [hasAmount ? 'price_currency' : 'price_minor'],
      message: 'price_minor and price_currency must be sent together (both null clears the price)',
      params: rule('price_pair'),
    });
  }
}

function distinctStops(
  data: { from_destination_id?: number | undefined; to_destination_id?: number | undefined },
  ctx: z.RefinementCtx,
): void {
  if (data.from_destination_id !== undefined && data.from_destination_id === data.to_destination_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['to_destination_id'],
      message: 'a leg must connect two different stops',
      params: rule('same_stop'),
    });
  }
}

export const CreateTransitSchema = TransitFields.superRefine(distinctStops)
  .superRefine(transitTimesOrder)
  .superRefine(priceTogether);

export const UpdateTransitSchema = TransitFields.partial()
  .superRefine(atLeastOneField)
  .superRefine(priceTogether)
  .superRefine(distinctStops)
  .superRefine(transitTimesOrder);

// ---------------------------------------------------------------------------
// User schemas
// ---------------------------------------------------------------------------

export const UpdateUserSchema = z
  .object({
    name: field().min(1).max(255).optional(),
    avatar_url: httpUrl.nullable().optional(),
    preferences: z
      .record(z.unknown())
      .superRefine((p, ctx) => {
        const problem = preferencesProblem(p);
        if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, params: rule('preferences') });
      })
      .optional(),
  })
  .superRefine(atLeastOneField);

// ---------------------------------------------------------------------------
// OTP schemas
// ---------------------------------------------------------------------------

export const OtpVerifySchema = z.object({
  code: z.string().trim().length(6).regex(/^\d{6}$/, 'code must be 6 digits'),
});

// ---------------------------------------------------------------------------
// Account recovery (unauthenticated)
// ---------------------------------------------------------------------------

/**
 * Normalised so that "A@B.com " and "a@b.com" are the same account AND the
 * same rate-limit bucket. Shape only: whether an account exists is never
 * revealed by validation.
 */
const RecoveryEmail = z
  .string()
  .max(320)
  .transform((v) => v.trim().toLowerCase())
  .pipe(
    z
      .string()
      .min(3)
      .max(255)
      .regex(/^[^\s@\u0000]+@[^\s@\u0000]+\.[^\s@\u0000]+$/, 'must be an email address'),
  );

export const RecoveryRequestSchema = z.object({ email: RecoveryEmail });

// Signed-in password change (PWD-OTP-01): the account comes from the token, so the body has
// no e-mail. Same code shape and size-only bound for the password as recovery.
export const PasswordChangeConfirmSchema = z.object({
  code: z.string().trim().length(6).regex(/^\d{6}$/, 'code must be 6 digits'),
  new_password: z.string().max(2048),
});

// Account deletion (ACC-01): the typed e-mail guards against a mis-click, not against an attacker (the
// fresh sign-in does that). Optional on the wire because a deletion that was already accepted is resumed
// without asking again; the route decides when it is required.
export const AccountDeleteSchema = z.object({
  confirm: z.string().max(320).optional(),
});

export const RecoveryConfirmSchema = z.object({
  email: RecoveryEmail,
  code: z.string().trim().length(6).regex(/^\d{6}$/, 'code must be 6 digits'),
  // Length/charset policy is auth/password-policy.ts (specific error codes).
  // Only a type and a size bound here, so a huge body never reaches it.
  new_password: z.string().max(2048),
});

// ---------------------------------------------------------------------------
// Collaborators (COLLAB-01)
// ---------------------------------------------------------------------------

/** Invite by e-mail. Only the SHAPE is validated here; whether an account exists is never revealed. */
export const InviteCollaboratorSchema = z.object({
  email: RecoveryEmail,
  role: z.enum(COLLABORATOR_ROLES),
});

export const UpdateCollaboratorSchema = z.object({
  role: z.enum(COLLABORATOR_ROLES),
});

/** Offer the trip to one member, by the id of their collaborator row (the owner's list already has it). */
export const ProposeTransferSchema = z.object({
  collaborator_id: z.number().int().positive(),
});

/** The invitee's own switches (COLLAB-02). Strict: an unknown key is a 422, not silently ignored. */
export const InvitationSettingsSchema = z
  .object({
    block_all: z.boolean().optional(),
    email_notifications: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change', params: rule('empty_patch') });

/**
 * A new invite link of a trip (docs/design/INVITATIONS.md, 0040). `max_uses`: 1 to 50, or null for no limit; left out, the
 * role's default (1 for an editor link, no limit for a viewer link). `expires_in_days`: 1 to 30, 14 when left out. Strict.
 * The numbers are the 0040 CHECKs and INVITE_LINK_LIMITS (db/queries/invite-links.ts).
 */
export const CreateInviteLinkSchema = z
  .object({
    role: z.enum(COLLABORATOR_ROLES),
    max_uses: z.number().int().min(1).max(50).nullable().optional(),
    expires_in_days: z.number().int().min(1).max(30).optional(),
  })
  .strict();

/** Join a trip with an invite link: the token as the app read it from the link (43 URL-safe characters). Strict. */
export const JoinInviteLinkSchema = z
  .object({
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
