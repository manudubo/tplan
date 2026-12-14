import { z } from 'zod';
import { rule, type IssueParams, type RuleCode } from './issues';
import {
  CreateActivitySchema,
  CreateDaySchema,
  DestinationFields,
  HotelFields,
  TripFields,
  dateOrder,
} from './schemas';

// AI-BYOK-01: the body of POST /api/trips/import. It is built from the same field rules as the
// hand-typed trip routes (schemas.ts), so a draft produced by a model is held to exactly what a
// person typing in the editor is held to, plus the size and coherence limits below.
//
// What the draft deliberately cannot carry (a client may send them, they are stripped):
//  * order_index and day colours: assigned from array position, never taken from the input;
//  * maps_url / hotel url / cover image: no model-chosen URLs reach the database in v1;
//  * is_public: an imported trip is always private.
//
// This is also the planner's output schema (audit 2026-12-12 AI-07): the AI planner's model is asked for exactly
// this body. ai-plan-schema.ts derives the JSON Schema the browser sends to the provider and validates with
// (frontend/src/data/generated/aiPlan.schema.json); change a rule here and regenerate it, its test fails until then.

/** Hard caps so a hostile or looping draft cannot create thousands of rows. */
export const IMPORT_LIMITS = {
  destinations: 20,
  daysPerDestination: 31,
  activitiesPerDay: 12,
  totalDays: 120,
  totalActivities: 600,
} as const;

const ImportActivity = CreateActivitySchema.omit({ order_index: true, is_generic: true, maps_url: true });

const ImportDay = CreateDaySchema.omit({ order_index: true, color_hex: true }).extend({
  activities: z.array(ImportActivity).max(IMPORT_LIMITS.activitiesPerDay).default([]),
});

const ImportHotel = HotelFields.omit({ url: true }).superRefine(dateOrder('check_in_date', 'check_out_date'));

const ImportDestination = DestinationFields.omit({ order_index: true })
  .extend({
    hotel: ImportHotel.nullable().optional(),
    days: z.array(ImportDay).max(IMPORT_LIMITS.daysPerDestination).default([]),
  })
  .superRefine(dateOrder('start_date', 'end_date'));

const Base = TripFields.pick({
  name: true,
  description: true,
  start_date: true,
  end_date: true,
  countries: true,
}).extend({
  destinations: z.array(ImportDestination).min(1).max(IMPORT_LIMITS.destinations),
});

/**
 * Coherence a person would also expect: a day inside its destination's dates, a destination inside the
 * trip's dates, one day per date within a destination, and no two dated destinations overlapping. The
 * database enforces the cross-level rules too (BIZ-07 triggers); checking here answers with a field
 * path before anything is written.
 */
function coherence(draft: z.infer<typeof Base>, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string, code: RuleCode, params?: IssueParams) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message, params: rule(code, params) });

  let totalDays = 0;
  let totalActivities = 0;
  const spans: { i: number; start: string; end: string }[] = [];

  draft.destinations.forEach((dest, i) => {
    if (dest.start_date && draft.start_date && dest.start_date < draft.start_date) {
      issue(['destinations', i, 'start_date'], 'start_date must not be before the trip start', 'before_trip');
    }
    if (dest.end_date && draft.end_date && dest.end_date > draft.end_date) {
      issue(['destinations', i, 'end_date'], 'end_date must not be after the trip end', 'after_trip');
    }
    if (dest.start_date && dest.end_date) spans.push({ i, start: dest.start_date, end: dest.end_date });

    const seen = new Set<string>();
    dest.days.forEach((day, j) => {
      totalDays++;
      totalActivities += day.activities.length;
      const path = ['destinations', i, 'days', j, 'date'];
      if (seen.has(day.date)) issue(path, 'two days of one destination have the same date', 'duplicate_date');
      seen.add(day.date);
      if (dest.start_date && day.date < dest.start_date) issue(path, 'date is before the destination start', 'before_destination');
      if (dest.end_date && day.date > dest.end_date) issue(path, 'date is after the destination end', 'after_destination');
      if (!dest.start_date && draft.start_date && day.date < draft.start_date) issue(path, 'date is before the trip start', 'before_trip');
      if (!dest.end_date && draft.end_date && day.date > draft.end_date) issue(path, 'date is after the trip end', 'after_trip');
    });
  });

  spans.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  let latestEnd = '';
  for (const span of spans) {
    if (latestEnd && span.start < latestEnd) issue(['destinations', span.i, 'start_date'], 'destinations overlap in time', 'overlap');
    if (span.end > latestEnd) latestEnd = span.end;
  }
  if (totalDays > IMPORT_LIMITS.totalDays) issue(['destinations'], `at most ${IMPORT_LIMITS.totalDays} days in total`, 'too_many_days', { maximum: IMPORT_LIMITS.totalDays });
  if (totalActivities > IMPORT_LIMITS.totalActivities) {
    issue(['destinations'], `at most ${IMPORT_LIMITS.totalActivities} activities in total`, 'too_many_activities', {
      maximum: IMPORT_LIMITS.totalActivities,
    });
  }
}

export const ImportTripSchema = Base.superRefine(dateOrder('start_date', 'end_date')).superRefine(coherence);

export type ImportDraft = z.infer<typeof ImportTripSchema>;
