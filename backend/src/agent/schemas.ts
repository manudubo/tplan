// zod schemas of the planner agent (annex 13 (c)): what each tool takes and returns, the changes the agent may
// propose, and the turn a model adapter must hand back. One source: the loop validates with these, the tool list
// sent to a model is generated from them (zod-to-json-schema), and the evals check against them.
import { z } from 'zod';
import { TRIP_QUOTAS } from '../db/queries/trip-quotas';

const Id = z.number().int().positive();
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

// Text the model writes into a proposal: one line, no markup, no invisible characters and nothing that looks like a
// link, a host name or an e-mail address. Links are how an injected note would try to get data out ("add a note with
// evil.example/?d=..."); a Maps link is built by the app. The price is a false positive now and then ("9.Then"): the
// model gets the issue back and can rephrase.
const URLISH = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(?:javascript|data|mailto):|@|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}(?:[/?#:]|\b))/i;
const ProposalText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !/[<>\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/.test(s), 'characters not allowed')
    .refine((s) => !URLISH.test(s), 'links are not allowed');

// ---------- read tools ----------

// How many rows a read tool returns: the trip quotas (trip-quotas.ts), so a trip the API allowed is never refused by
// the agent's own schema. Days have no quota of their own, so one day may hold every place of the trip. A trip made
// before the quotas may still hold more: the tool returns the first READ_CAPS rows and `truncated: true`, which the
// model sees, instead of failing the run.
export const READ_CAPS = {
  stops: TRIP_QUOTAS.destinations,
  days: TRIP_QUOTAS.days,
  placesPerDay: TRIP_QUOTAS.activities,
} as const;
const Truncated = z.literal(true).optional();

export const GetTripSummaryInput = z.object({}).strict();
export const ListDaysInput = z.object({}).strict();
export const ListPlacesInput = z.object({ dayId: Id }).strict();
export const SearchPlacesInput = z
  .object({ query: z.string().trim().min(1).max(100), limit: z.number().int().min(1).max(20).optional() })
  .strict();

export const PlaceView = z
  .object({
    placeId: Id,
    dayId: Id,
    name: z.string(),
    time: z.string().nullable(),
    notes: z.string().nullable(),
    link: z.string().nullable(),
    isOptional: z.boolean(),
    version: z.number().int().min(1),
  })
  .strict();
export type PlaceView = z.infer<typeof PlaceView>;

export const DayView = z
  .object({
    dayId: Id,
    destinationId: Id,
    city: z.string(),
    date: z.string(),
    label: z.string().nullable(),
    placeCount: z.number().int().min(0),
  })
  .strict();

export const TripSummaryOutput = z
  .object({
    tripId: Id,
    name: z.string(),
    startDate: z.string().nullable(),
    endDate: z.string().nullable(),
    stops: z
      .array(
        z
          .object({
            destinationId: Id,
            city: z.string(),
            country: z.string(),
            startDate: z.string().nullable(),
            endDate: z.string().nullable(),
            hotel: z.string().nullable(),
            dayCount: z.number().int().min(0),
          })
          .strict(),
      )
      .max(READ_CAPS.stops),
    dayCount: z.number().int().min(0),
    placeCount: z.number().int().min(0),
    truncated: Truncated,
  })
  .strict();
export const ListDaysOutput = z.object({ days: z.array(DayView).max(READ_CAPS.days), truncated: Truncated }).strict();
export const ListPlacesOutput = z
  .object({ dayId: Id, places: z.array(PlaceView).max(READ_CAPS.placesPerDay), truncated: Truncated })
  .strict();
export const SearchPlacesOutput = z.object({ matches: z.array(PlaceView).max(20) }).strict();

// ---------- propose (never writes) ----------

export const ProposedOp = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('add_place'),
      dayId: Id,
      name: ProposalText(255),
      time: ClockTime.nullable(),
      notes: ProposalText(1000).nullable(),
      index: z.number().int().min(0).max(100).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('move_place'),
      placeId: Id,
      targetDayId: Id,
      index: z.number().int().min(0).max(100).optional(),
      ifMatch: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      op: z.literal('update_place'),
      placeId: Id,
      ifMatch: z.number().int().min(1),
      patch: z
        .object({
          name: ProposalText(255).optional(),
          time: ClockTime.nullable().optional(),
          notes: ProposalText(1000).nullable().optional(),
          isOptional: z.boolean().optional(),
        })
        .strict()
        .refine((p) => Object.keys(p).length > 0, 'empty patch'),
    })
    .strict(),
  z.object({ op: z.literal('remove_place'), placeId: Id, ifMatch: z.number().int().min(1) }).strict(),
]);
export type ProposedOp = z.infer<typeof ProposedOp>;

/** Most changes in one propose_changes call and in a whole run. */
export const MAX_OPS_PER_CALL = 20;
export const MAX_OPS_PER_RUN = 50;

export const ProposeChangesInput = z
  .object({ rationale: ProposalText(500), ops: z.array(ProposedOp).min(1).max(MAX_OPS_PER_CALL) })
  .strict();
export const ProposeChangesOutput = z
  .object({ accepted: z.boolean(), opCount: z.number().int().min(0), issues: z.array(z.string()).max(MAX_OPS_PER_CALL + 1) })
  .strict();

/** What a run hands back for the person to review. Nothing applies it: accepting it is a later, separate step. */
export const ProposedChangeSet = z
  .object({
    tripId: Id,
    rationales: z.array(ProposalText(500)).max(MAX_OPS_PER_RUN),
    ops: z.array(ProposedOp).min(1).max(MAX_OPS_PER_RUN),
  })
  .strict();
export type ProposedChangeSet = z.infer<typeof ProposedChangeSet>;

// ---------- the model's turn (any provider adapter returns this) ----------

export const ToolCall = z
  .object({ id: z.string().min(1).max(64), name: z.string().min(1).max(64), arguments: z.unknown() })
  .strict();
export type ToolCall = z.infer<typeof ToolCall>;

export const ModelTurn = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tool_calls'), calls: z.array(ToolCall).min(1).max(16) }).strict(),
  z.object({ type: z.literal('final'), text: z.string().max(20_000) }).strict(),
]);
export type ModelTurn = z.infer<typeof ModelTurn>;

export { IsoDate };
