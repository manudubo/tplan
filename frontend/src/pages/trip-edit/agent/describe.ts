/**
 * What the "Ask AI" sheet says (round 3 item 2): each proposed change in words a traveller reads, and every answer of
 * the agent's API as one sentence. Pure: the sheet (panel.ts) renders these strings with textContent only, because the
 * names and notes come from the model and from place notes (untrusted text, never markup).
 *
 * Ids in a proposal are the server's numbers; the editor holds them as strings (`ApiActivity.id`), so they are compared
 * as strings. A place or day the trip no longer has is named as such, and the change still shows: accepting it will be
 * refused as stale by the server, which is the source of truth.
 */

import { plural, t } from '@/i18n';
import { formatIsoDate } from '@/modules/dates';
import { ApiError, type AgentProposedOp } from '@/api/client';
import { isStaleTrip } from '@/api/statusCompat';
import type { EActivity, EDay, EDest, ETrip } from '../model';

export interface OpView {
  /** One line: what changes, with the place and the day by their names. */
  text: string;
  /** Further lines (an update's fields, a new place's note). */
  details: string[];
  /** False when the change names a place or day this trip no longer has (the proposal is out of date). */
  known: boolean;
}

interface Found<T> { item: T; dest: EDest; day: EDay }

function findDay(trip: ETrip, id: number): Found<EDay> | null {
  for (const dest of trip.destinations) for (const day of dest.days) if (String(day.id) === String(id)) return { item: day, dest, day };
  return null;
}

function findPlace(trip: ETrip, id: number): Found<EActivity> | null {
  for (const dest of trip.destinations) {
    for (const day of dest.days) {
      const item = day.activities.find((a) => String(a.id) === String(id));
      if (item) return { item, dest, day };
    }
  }
  return null;
}

/** "Sun 1 Mar in Kyoto": the day by its date and stop. */
export function dayLabel(dest: EDest, day: EDay): string {
  const date = formatIsoDate(day.date, { weekday: 'short', day: 'numeric', month: 'short' });
  return date ? t('editor.agent.day', { city: dest.city_name, date }) : dest.city_name;
}

export function describeOp(op: AgentProposedOp, trip: ETrip): OpView {
  const unknownPlace = t('editor.agent.unknownPlace');
  const unknownDay = t('editor.agent.unknownDay');
  switch (op.op) {
    case 'add_place': {
      const day = findDay(trip, op.dayId);
      const dayName = day ? dayLabel(day.dest, day.day) : unknownDay;
      const text = op.time
        ? t('editor.agent.op.addAt', { name: op.name, day: dayName, time: op.time })
        : t('editor.agent.op.add', { name: op.name, day: dayName });
      return { text, details: op.notes ? [t('editor.agent.op.notes', { value: op.notes })] : [], known: day !== null };
    }
    case 'remove_place': {
      const place = findPlace(trip, op.placeId);
      return {
        text: t('editor.agent.op.remove', { name: place?.item.name ?? unknownPlace, day: place ? dayLabel(place.dest, place.day) : unknownDay }),
        details: [],
        known: place !== null,
      };
    }
    case 'move_place': {
      const place = findPlace(trip, op.placeId);
      const target = findDay(trip, op.targetDayId);
      return {
        text: t('editor.agent.op.move', {
          name: place?.item.name ?? unknownPlace,
          from: place ? dayLabel(place.dest, place.day) : unknownDay,
          to: target ? dayLabel(target.dest, target.day) : unknownDay,
        }),
        details: [],
        known: place !== null && target !== null,
      };
    }
    case 'update_place': {
      const place = findPlace(trip, op.placeId);
      const details: string[] = [];
      const p = op.patch;
      if (p.name !== undefined) details.push(t('editor.agent.op.rename', { value: p.name }));
      if (p.time !== undefined) details.push(p.time ? t('editor.agent.op.time', { value: p.time }) : t('editor.agent.op.timeCleared'));
      if (p.notes !== undefined) details.push(p.notes ? t('editor.agent.op.notes', { value: p.notes }) : t('editor.agent.op.notesCleared'));
      if (p.isOptional !== undefined) details.push(t(p.isOptional ? 'editor.agent.op.optional' : 'editor.agent.op.required'));
      return { text: t('editor.agent.op.update', { name: place?.item.name ?? unknownPlace }), details, known: place !== null };
    }
  }
}

export function proposalTitle(count: number): string {
  return plural('editor.agent.proposalTitle', count, { n: count });
}

/** The longest request the server takes (backend agent/loop.ts MAX_REQUEST_CHARS); the status answer may say otherwise. */
export const DEFAULT_MAX_REQUEST_CHARS = 1_500;
/** The server's key rule (backend agent/providers/index.ts API_KEY): one header value, printable ASCII, no spaces. */
const KEY_SHAPE = /^[\x21-\x7e]{8,512}$/;

export interface AskInput { key: string; request: string }
export interface AskProblems { key?: string; request?: string }

/** Checked before anything is sent, so a bad key never leaves the device. */
export function checkAsk(input: AskInput, maxChars = DEFAULT_MAX_REQUEST_CHARS): AskProblems {
  const out: AskProblems = {};
  const key = input.key.trim();
  if (key === '') out.key = t('editor.agent.errKeyMissing');
  else if (!KEY_SHAPE.test(key)) out.key = t('editor.agent.errKeyFormat');
  const request = input.request.trim();
  if (request === '') out.request = t('editor.agent.errRequestMissing');
  else if (request.length > maxChars) out.request = t('editor.agent.errRequestLong', { max: maxChars });
  return out;
}

/** What a run that did not answer 201 means, in one sentence. `off` is true when the agent is gone (404). */
export function runFailure(err: unknown, providerLabel: string): { text: string; off: boolean } {
  if (err instanceof ApiError) {
    if (err.status === 404) return { text: t('editor.agent.errOff'), off: true };
    if (err.status === 429) return { text: t(err.code === 'agent_daily_limit' ? 'editor.agent.errDaily' : 'editor.agent.errRate'), off: false };
    if (err.status === 504 || err.code === 'ai_provider_timeout') return { text: t('editor.agent.errTimeout'), off: false };
    if (err.code === 'ai_provider_error') {
      if (err.reason === 'auth') return { text: t('editor.agent.errProviderAuth', { provider: providerLabel }), off: false };
      if (err.reason === 'rate_limit') return { text: t('editor.agent.errProviderLimit'), off: false };
      if (err.reason === 'timeout') return { text: t('editor.agent.errTimeout'), off: false };
      return { text: t('editor.agent.errProvider'), off: false };
    }
    if (err.code === 'ai_key_required' || err.code === 'ai_key_in_model') return { text: t('editor.agent.errKeyFormat'), off: false };
    if (err.status === 422) return { text: t('editor.agent.errRequestLong', { max: DEFAULT_MAX_REQUEST_CHARS }), off: false };
    return { text: t('editor.agent.errGeneric'), off: false };
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { text: t('editor.agent.errOffline'), off: false };
  if (err instanceof TypeError) return { text: t('editor.agent.errOffline'), off: false };
  return { text: t('editor.agent.errGeneric'), off: false };
}

/** A run that answered but brought no proposal: why, in one sentence. */
export function noProposalText(status: string): string {
  return status === 'done' ? t('editor.agent.noChanges') : t('editor.agent.errNoFinish');
}

export type ProposalState = 'pending' | 'applying' | 'accepted' | 'rejected' | 'closed';

/**
 * What a refused accept means: the sentence, the proposal's state after it (closed when it can never be applied, pending
 * when trying again may work) and whether the editor should load the trip again (it may have changed under it).
 */
export function acceptFailure(err: unknown): { text: string; state: ProposalState; reload: boolean } {
  if (isStaleTrip(err)) return { text: t('editor.agent.stale'), state: 'closed', reload: true };
  if (err instanceof ApiError) {
    if (err.code === 'proposal_expired') return { text: t('editor.agent.expired'), state: 'closed', reload: false };
    if (err.code === 'proposal_not_pending') return { text: t('editor.agent.notPending'), state: 'closed', reload: true };
    if (err.status === 403) return { text: t('editor.agent.forbidden'), state: 'closed', reload: true };
    if (err.status === 404) return { text: t('editor.agent.notPending'), state: 'closed', reload: false };
    if (err.code === 'trip_quota_exceeded') return { text: t('editor.agent.quota'), state: 'pending', reload: false };
    if (err.code === 'agent_accept_unavailable') return { text: t('editor.agent.acceptUnavailable'), state: 'pending', reload: false };
    if (err.status === 429) return { text: t('editor.agent.errRate'), state: 'pending', reload: false };
    return { text: t('editor.agent.errAccept'), state: 'pending', reload: false };
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { text: t('editor.agent.errOffline'), state: 'pending', reload: false };
  return { text: t('editor.agent.errAccept'), state: 'pending', reload: false };
}
