// Accepting a planner agent proposal (item 15): the stored, validated change set applied through the same writes the
// routes use, inside the trip's write lock, all or nothing.
//
//  - Every op that touches an existing place carries the version the agent read (ifMatch): the write compares it in its
//    own WHERE, so a place someone edited since is never overwritten. One such op fails the whole proposal (stale).
//  - Every write re-checks that the person may still edit the trip (the lock and the write guard), so access taken away
//    after the run, or after the route's role check, writes nothing.
//  - A new place counts against the trip's quota under the same lock.
//  - The proposal is claimed (pending -> accepted) inside the same transaction: two accepts cannot both apply, and a
//    failed apply leaves it as it was.
import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import { createActivity, deleteActivity, moveActivityToDay, updateActivity, type UpdateActivityData } from '../db/queries/activities';
import { TripQuotaExceeded, withinTripQuota } from '../db/queries/trip-quotas';
import type { ProposedChangeSet, ProposedOp } from './schemas';

/** An op no longer fits the trip (a version moved, a place or day is gone): nothing of the proposal is applied. */
export class StaleProposalError extends Error {
  constructor(
    readonly opIndex: number,
    readonly reason: 'version' | 'missing_place' | 'missing_day' | 'same_day',
  ) {
    super(`proposal op ${opIndex} is stale (${reason})`);
    this.name = 'StaleProposalError';
  }
}

/** A new place would pass the trip's quota: nothing of the proposal is applied. */
export class ProposalQuotaError extends Error {
  constructor(readonly quota: TripQuotaExceeded) {
    super('proposal passes a trip quota');
    this.name = 'ProposalQuotaError';
  }
}

export interface AppliedOp {
  op: ProposedOp['op'];
  placeId: number;
}

function rowsOf<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? (Array.isArray(result) ? (result as T[]) : [])) as T[];
}

/** The day of a place of this trip, or null when the place is not (any more) in this trip. */
async function dayOfPlace(tx: Db, tripId: number, placeId: number): Promise<number | null> {
  const rows = rowsOf<{ day_id: number }>(
    await tx.execute(sql`
      SELECT a.day_id FROM activities a
        JOIN days d ON d.id = a.day_id
        JOIN destinations de ON de.id = d.destination_id
       WHERE a.id = ${placeId} AND de.trip_id = ${tripId}`),
  );
  return rows[0] ? Number(rows[0].day_id) : null;
}

async function dayInTrip(tx: Db, tripId: number, dayId: number): Promise<boolean> {
  const rows = rowsOf(
    await tx.execute(sql`
      SELECT 1 FROM days d JOIN destinations de ON de.id = d.destination_id WHERE d.id = ${dayId} AND de.trip_id = ${tripId}`),
  );
  return rows.length > 0;
}

/** The position a new place takes: `index` (the places from there move down one), or the end of the day. */
async function slotFor(tx: Db, dayId: number, index: number | undefined): Promise<number> {
  if (index === undefined) {
    const rows = rowsOf<{ next: number }>(
      await tx.execute(sql`SELECT coalesce(max(order_index) + 1, 0)::int AS next FROM activities WHERE day_id = ${dayId}`),
    );
    return Number(rows[0]?.next ?? 0);
  }
  await tx.execute(sql`UPDATE activities SET order_index = order_index + 1 WHERE day_id = ${dayId} AND order_index >= ${index}`);
  return index;
}

function patchOf(op: Extract<ProposedOp, { op: 'update_place' }>): UpdateActivityData {
  const p = op.patch;
  return {
    ...(p.name !== undefined ? { name: p.name } : {}),
    ...(p.time !== undefined ? { time: p.time } : {}),
    ...(p.notes !== undefined ? { notes: p.notes } : {}),
    ...(p.isOptional !== undefined ? { is_optional: p.isOptional } : {}),
  };
}

/**
 * Apply every op of `changeSet` to `tripId` as `userId`, through `tx` (the transaction of withTripWriteLock). Throws
 * StaleProposalError or ProposalQuotaError, which must roll the transaction back; returns what was written otherwise.
 */
export async function applyChangeSet(tx: Db, tripId: number, userId: number, changeSet: ProposedChangeSet): Promise<AppliedOp[]> {
  if (changeSet.tripId !== tripId) throw new StaleProposalError(0, 'missing_day');
  const writer = { tripId, userId };
  const applied: AppliedOp[] = [];
  for (const [i, op] of changeSet.ops.entries()) {
    if (op.op === 'add_place') {
      if (!(await dayInTrip(tx, tripId, op.dayId))) throw new StaleProposalError(i, 'missing_day');
      const created = await withinTripQuota(tx, tripId, 'activities', async () =>
        createActivity(tx, op.dayId, { name: op.name, time: op.time, notes: op.notes, order_index: await slotFor(tx, op.dayId, op.index) }, userId),
      );
      if (created instanceof TripQuotaExceeded) throw new ProposalQuotaError(created);
      applied.push({ op: op.op, placeId: created.id });
      continue;
    }
    const dayId = await dayOfPlace(tx, tripId, op.placeId);
    if (dayId === null) throw new StaleProposalError(i, 'missing_place');
    if (op.op === 'update_place') {
      const updated = await updateActivity(tx, op.placeId, patchOf(op), op.ifMatch, writer);
      if (!updated) throw new StaleProposalError(i, 'version');
    } else if (op.op === 'remove_place') {
      if (!(await deleteActivity(tx, op.placeId, { expectedVersion: op.ifMatch, writer }))) throw new StaleProposalError(i, 'version');
    } else {
      if (dayId === op.targetDayId) throw new StaleProposalError(i, 'same_day');
      if (!(await dayInTrip(tx, tripId, op.targetDayId))) throw new StaleProposalError(i, 'missing_day');
      const moved = await moveActivityToDay(
        tx,
        { tripId, actId: op.placeId, fromDayId: dayId, targetDayId: op.targetDayId, index: op.index },
        { expectedVersion: op.ifMatch, writer },
      );
      if (!moved) throw new StaleProposalError(i, 'version');
    }
    applied.push({ op: op.op, placeId: op.placeId });
  }
  return applied;
}
