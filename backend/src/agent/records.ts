// The planner agent's rows (0038): the proposals a person may accept and the audit row of each run. What is kept and
// for how long is decided here, in one place (docs/design/agente-planner.md, "Auditoria y retencion").
import { and, eq, gte, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../db';
import { detectAtomicity } from '../db/queries/import';
import { agentProposals, agentRuns, type AgentProposalStatus } from '../db/schema';
import type { AgentRunResult } from './loop';
import type { AgentProviderId, ProviderUsage } from './providers';
import { ProposedChangeSet } from './schemas';

/** Runs and proposals are deleted this many days after they were made. Long enough to look into a complaint or an abuse report, short enough to keep little. */
export const AGENT_RECORD_RETENTION_DAYS = 30;
/** A proposal can be accepted for this long; after that the trip has likely moved on and the person runs the agent again. */
export const AGENT_PROPOSAL_TTL_HOURS = 24;
/** Most runs one person may start in 24 hours, counted from the audit table (the per-instance rate limit is the other bound). */
export const AGENT_DAILY_RUN_LIMIT = 50;
/**
 * First key of the per-user pg_advisory_xact_lock(namespace, user_id) taken before the daily runs are counted. 7001 is
 * the OTP issue lock (otp.ts), 7002 the trip date lock (migration 0008), 7003 the owner's invitation lock
 * (collaborators.ts).
 */
export const AGENT_RUN_LOCK_NAMESPACE = 7004;
/** Rows one prune deletes per table, so a cleanup never holds a long lock. */
export const PRUNE_BATCH = 500;

export interface StoredProposal {
  id: number;
  tripId: number;
  userId: number;
  changeSet: ProposedChangeSet;
  status: AgentProposalStatus;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
}

type ProposalRow = typeof agentProposals.$inferSelect;

function toStored(row: ProposalRow): StoredProposal {
  return {
    id: row.id,
    tripId: row.trip_id,
    userId: row.user_id,
    // Checked again when read: a row is data, and only a valid change set may ever be applied.
    changeSet: ProposedChangeSet.parse(row.change_set),
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
  };
}

export async function insertProposal(db: Db, userId: number, changeSet: ProposedChangeSet): Promise<StoredProposal> {
  const valid = ProposedChangeSet.parse(changeSet);
  const [row] = await db
    .insert(agentProposals)
    .values({
      trip_id: valid.tripId,
      user_id: userId,
      change_set: valid,
      op_count: valid.ops.length,
      expires_at: sql`now() + make_interval(hours => ${AGENT_PROPOSAL_TTL_HOURS})`,
    })
    .returning();
  if (!row) throw new Error('insertProposal: insert returned no rows');
  return toStored(row);
}

export interface RunRecordInput {
  userId: number;
  tripId: number;
  provider: AgentProviderId;
  model: string;
  requestChars: number;
  result: AgentRunResult;
  usage: ProviderUsage | undefined;
  proposalId: number | null;
}

/** What the audit row keeps of the calls: step, name (as the model asked, capped), kind, outcome, argument summary. */
export function auditCalls(result: AgentRunResult): unknown[] {
  return result.calls.slice(0, 200).map((c) => ({
    step: c.step,
    name: c.name.slice(0, 64),
    kind: c.kind,
    outcome: c.outcome,
    ...(c.args ? { args: c.args } : {}),
  }));
}

const clamp = (n: number, max: number) => Math.max(0, Math.min(Math.round(n), max));
const INT_MAX = 2_147_483_647;

/** The columns of a finished run's audit row. */
function finishedValues(input: RunRecordInput) {
  const { result, usage } = input;
  return {
    status: result.status,
    error_kind: result.error,
    steps: clamp(result.steps, 32_767),
    request_chars: clamp(input.requestChars, INT_MAX),
    context_chars: clamp(result.contextChars, INT_MAX),
    model_requests: clamp(usage?.requests ?? 0, 32_767),
    input_tokens: clamp(usage?.inputTokens ?? 0, INT_MAX),
    output_tokens: clamp(usage?.outputTokens ?? 0, INT_MAX),
    sent_chars: clamp(usage?.requestChars ?? 0, INT_MAX),
    received_chars: clamp(usage?.responseChars ?? 0, INT_MAX),
    tool_calls: auditCalls(result),
    op_count: clamp(result.proposal?.ops.length ?? 0, 32_767),
    proposal_id: input.proposalId,
  };
}

export type RunReservation = Pick<RunRecordInput, 'userId' | 'tripId' | 'provider' | 'model' | 'requestChars'>;

/**
 * Takes one of the person's daily runs before the model is called: under a per-user advisory lock, counts the runs of
 * the last 24 hours and, below AGENT_DAILY_RUN_LIMIT, writes the run's audit row at once. Answers its id, or null at
 * the limit. Counting and inserting under one lock is what keeps parallel requests from all passing the count; the
 * lock is held only for these two statements, never for the run itself (a run can take a minute and would hold a
 * pool connection). On the Neon HTTP driver (no interactive transactions) the lock is released by its own statement:
 * the documented window of that driver, as for the invitation ceiling.
 *
 * Until finishRun writes the outcome the row reads as `provider_error` / `timeout`: the status set of 0038 has no
 * "running", and a run whose process died before it reported back is, for the audit and for the limit, one whose
 * provider never answered in time. It keeps counting toward the limit either way.
 */
export async function reserveRun(db: Db, input: RunReservation): Promise<number | null> {
  const reserve = async (h: Db): Promise<number | null> => {
    await h.execute(sql`SELECT pg_advisory_xact_lock(${AGENT_RUN_LOCK_NAMESPACE}::int, ${input.userId}::int)`);
    if ((await runsInLastDay(h, input.userId)) >= AGENT_DAILY_RUN_LIMIT) return null;
    const [row] = await asPgDatabase(h)
      .insert(agentRuns)
      .values({
        user_id: input.userId,
        trip_id: input.tripId,
        provider: input.provider,
        model: input.model,
        status: 'provider_error',
        error_kind: 'timeout',
        steps: 0,
        request_chars: clamp(input.requestChars, INT_MAX),
        context_chars: 0,
      })
      .returning({ id: agentRuns.id });
    if (!row) throw new Error('reserveRun: insert returned no rows');
    return row.id;
  };
  if (detectAtomicity(db) === 'transaction') return asPgDatabase(db).transaction((tx) => reserve(tx as unknown as Db));
  return reserve(db);
}

/** Writes the outcome of a run reserved with reserveRun. */
export async function finishRun(db: Db, runId: number, input: RunRecordInput): Promise<void> {
  await asPgDatabase(db).update(agentRuns).set(finishedValues(input)).where(eq(agentRuns.id, runId));
}

/** Runs the person started in the last 24 hours. */
export async function runsInLastDay(db: Db, userId: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(agentRuns)
    .where(and(eq(agentRuns.user_id, userId), gte(agentRuns.created_at, sql`now() - interval '24 hours'`)));
  return row?.n ?? 0;
}

export interface RunView {
  id: number;
  tripId: number | null;
  provider: string;
  model: string;
  status: string;
  errorKind: string | null;
  steps: number;
  createdAt: Date;
  proposal: StoredProposal | null;
}

/** One run of the person, with its proposal. Someone else's run reads as missing. */
export async function getRunForUser(db: Db, runId: number, userId: number): Promise<RunView | null> {
  const [row] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.user_id, userId)));
  if (!row) return null;
  const proposal = row.proposal_id === null ? null : await getProposalForUser(db, row.proposal_id, userId);
  return {
    id: row.id,
    tripId: row.trip_id,
    provider: row.provider,
    model: row.model,
    status: row.status,
    errorKind: row.error_kind,
    steps: row.steps,
    createdAt: row.created_at,
    proposal,
  };
}

/** One proposal of the person. Someone else's proposal reads as missing (only the person who ran the agent accepts). */
export async function getProposalForUser(db: Db, proposalId: number, userId: number): Promise<StoredProposal | null> {
  const [row] = await db
    .select()
    .from(agentProposals)
    .where(and(eq(agentProposals.id, proposalId), eq(agentProposals.user_id, userId)));
  return row ? toStored(row) : null;
}

/** pending -> accepted, once, while not expired. Run inside the accept's transaction: a failed apply rolls it back. */
export async function claimProposal(db: Db, proposalId: number, userId: number): Promise<boolean> {
  const rows = await asPgDatabase(db)
    .update(agentProposals)
    .set({ status: 'accepted', decided_at: sql`now()` })
    .where(
      and(
        eq(agentProposals.id, proposalId),
        eq(agentProposals.user_id, userId),
        eq(agentProposals.status, 'pending'),
        sql`${agentProposals.expires_at} > now()`,
      ),
    )
    .returning({ id: agentProposals.id });
  return rows.length > 0;
}

/** A proposal whose versions no longer match can never apply (versions only go up): it is closed as stale. */
export async function markProposalStale(db: Db, proposalId: number): Promise<void> {
  await db
    .update(agentProposals)
    .set({ status: 'stale', decided_at: sql`now()` })
    .where(and(eq(agentProposals.id, proposalId), eq(agentProposals.status, 'pending')));
}

/**
 * Deletes runs and proposals older than AGENT_RECORD_RETENTION_DAYS, at most PRUNE_BATCH of each per call. Called on
 * every new run (the table only grows through runs, so cleaning there keeps it bounded without a timer). `now` is for
 * tests.
 */
export async function pruneAgentRecords(db: Db, now: Date = new Date()): Promise<{ runs: number; proposals: number }> {
  const cutoff = new Date(now.getTime() - AGENT_RECORD_RETENTION_DAYS * 24 * 3_600_000).toISOString();
  const runs = await db.execute(sql`
    DELETE FROM agent_runs WHERE id IN (
      SELECT id FROM agent_runs WHERE created_at < ${cutoff}::timestamptz ORDER BY created_at LIMIT ${PRUNE_BATCH})
    RETURNING id`);
  const proposals = await db.execute(sql`
    DELETE FROM agent_proposals WHERE id IN (
      SELECT id FROM agent_proposals WHERE created_at < ${cutoff}::timestamptz ORDER BY created_at LIMIT ${PRUNE_BATCH})
    RETURNING id`);
  const n = (r: unknown) => ((r as { rows?: unknown[] }).rows ?? (Array.isArray(r) ? r : [])).length;
  return { runs: n(runs), proposals: n(proposals) };
}
