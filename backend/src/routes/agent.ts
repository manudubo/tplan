// The planner agent's API (item 15 of the 2026-12-12 audit follow-up), off unless AI_AGENT_ENABLED is "true" or "1".
//
//   GET  /api/agent/status                       200 while on: lets the editor show its entry point (off: the 404 below)
//   POST /api/agent/trips/:tripId/runs           run the agent on a trip the caller can read, with their own model key
//   GET  /api/agent/runs/:runId                  one of the caller's runs and its proposal
//   POST /api/agent/proposals/:proposalId/accept apply one of the caller's proposals, if they can still edit the trip
//
// Off, every path here answers the same 404 as a route that does not exist, before authentication: nothing tells a
// caller the agent is there. The key (X-AI-Key) is the person's own for the provider they pick; it is used for this one
// request and never stored, logged or echoed (agent/providers/http.ts). See docs/design/agente-planner.md.
import { Hono, type Context } from 'hono';
import { AI_KEY_HEADER, agentEnabled } from '../agent/flag';
import { applyChangeSet, ProposalQuotaError, StaleProposalError, type AppliedOp } from '../agent/accept';
import { AgentRunRequestSchema } from '../agent/http-schemas';
import { MAX_REQUEST_CHARS, runPlannerAgent } from '../agent/loop';
import { AGENT_PROVIDER_IDS, API_KEY, createProvider, DEFAULT_MODELS, modelHoldsKey } from '../agent/providers';
import {
  claimProposal,
  finishRun,
  getProposalForUser,
  getRunForUser,
  insertProposal,
  markProposalStale,
  pruneAgentRecords,
  reserveRun,
  type StoredProposal,
} from '../agent/records';
import { dbTripReader } from '../agent/trip-view';
import { assertDelegationAllows, DelegationDeniedError, delegatedTripReader, delegationMode } from '../agent/delegation';
import { exchangeForAgent, TokenExchangeError, type DelegatedToken } from '../auth/token-exchange';
import { detectAtomicity } from '../db/queries/import';
import { resolveTrip, type OwnershipError } from '../db/queries/ownership';
import { quotaProblem } from '../db/queries/trip-quotas';
import { withTripWriteLock } from '../db/queries/trip-write-lock';
import { PROBLEM_CONTENT_TYPE, problem } from '../http/problem';
import { apiStatusV2 } from '../http/status-v2';
import { authMiddleware } from '../middleware/auth';
import { dbMiddleware } from '../middleware/db';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { ensureUserProvisioned } from '../middleware/user';
import { requireVerifiedEmail } from '../middleware/verified-email';
import { log } from '../observability/logger';
import type { ContextVariables, Env } from '../types';
import { parseId } from '../validation/ids';
import { zValidator } from '../validation/validator';
import { STALE_TRIP_MESSAGE } from './preconditions';
import { setLocation } from './idempotency';

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

/** The whole run (every model call and tool) ends by then; the call in progress is aborted as a timeout. */
export const AGENT_RUN_TIMEOUT_MS = 120_000;
let runTimeoutMs = AGENT_RUN_TIMEOUT_MS;

/** Test hook: a shorter run deadline. Returns a restore function. */
export function __setAgentRunTimeoutForTests(ms: number): () => void {
  runTimeoutMs = ms;
  return () => {
    runTimeoutMs = AGENT_RUN_TIMEOUT_MS;
  };
}

const agentRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Off: the same answer as app.notFound, before anything else runs (no auth, no rate limit bucket, no database).
agentRoute.use('*', async (c, next) => {
  if (!agentEnabled(c.env)) return problem(c, 404, 'not_found', { error: 'Not found' });
  await next();
});
agentRoute.use('*', authMiddleware, dbMiddleware, ensureUserProvisioned, requireVerifiedEmail);

function denied(c: Ctx, result: OwnershipError, notFound: string) {
  if (result.error === 'forbidden') {
    return problem(c, 403, 'insufficient_role', { error: 'Your role on this trip does not allow this', extensions: { role: result.role } });
  }
  return problem(c, 404, 'not_found', { error: notFound });
}

function proposalView(p: StoredProposal) {
  return {
    id: p.id,
    trip_id: p.tripId,
    status: p.status,
    created_at: p.createdAt,
    expires_at: p.expiresAt,
    decided_at: p.decidedAt,
    rationales: p.changeSet.rationales,
    ops: p.changeSet.ops,
  };
}

/**
 * GET /api/agent/status: the agent is on for this server. The trip editor asks once per tab and shows its entry point
 * only on this 200; off, it gets the plain 404 of the first middleware, like every path here. Calls no provider.
 */
agentRoute.get('/status', (c) =>
  c.json({ success: true, data: { available: true, providers: [...AGENT_PROVIDER_IDS], max_request_chars: MAX_REQUEST_CHARS } }),
);

/**
 * POST /api/agent/trips/:tripId/runs  { provider, model?, request }  with X-AI-Key.
 * Runs the agent (read and propose tools only), keeps the proposal for the caller and writes the audit row.
 */
agentRoute.post(
  '/trips/:tripId/runs',
  rateLimit(POLICIES.agentRunPerIp, POLICIES.agentRunPerUser),
  zValidator('json', AgentRunRequestSchema),
  async (c) => {
    const db = c.get('db');
    const userId = c.get('dbUserId');
    const tripId = parseId(c.req.param('tripId'));
    if (isNaN(tripId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });

    const apiKey = c.req.header(AI_KEY_HEADER) ?? '';
    if (!API_KEY.test(apiKey)) {
      return problem(c, 400, 'ai_key_required', { error: `Send your own key for the provider in the ${AI_KEY_HEADER} header` });
    }
    const body = c.req.valid('json');
    const model = body.model || DEFAULT_MODELS[body.provider];
    if (modelHoldsKey(model, apiKey)) {
      return problem(c, 400, 'ai_key_in_model', { error: 'The model field holds the key; put the key only in its header' });
    }

    const access = await resolveTrip(db, tripId, userId, 'read');
    if ('error' in access) return denied(c, access, 'Trip not found');

    // Ficha 05: the agent's own, narrower token (RFC 8693), asked before the daily count so a failure costs no run.
    const mode = delegationMode(c.env);
    let grant: DelegatedToken | null = null;
    if (mode !== 'off') {
      const subjectToken = /^bearer (.+)$/i.exec(c.req.header('Authorization') ?? '')?.[1] ?? '';
      try {
        // Reused only while it outlives this run's deadline, so it cannot expire half-way.
        grant = await exchangeForAgent(c.env, subjectToken, c.get('user').sub, { minRemainingMs: runTimeoutMs + 10_000 });
      } catch (err) {
        if (!(err instanceof TokenExchangeError)) throw err;
        log.warn('agent.delegation', { mode, outcome: 'failed', kind: err.kind });
      }
      // The grant must cover the agent's first read (GET /api/trips/:id); the reader below checks every read again.
      if (grant) {
        try {
          assertDelegationAllows(grant, c.get('user').sub, 'GET', `/api/trips/${tripId}`, Date.now());
        } catch (err) {
          if (!(err instanceof DelegationDeniedError)) throw err;
          log.warn('agent.delegation', { mode, outcome: 'denied', reason: err.reason });
          grant = null;
        }
      }
      if (mode === 'on' && !grant) {
        return problem(c, 503, 'agent_delegation_unavailable', {
          error: 'The planner cannot get its own limited access right now; try again later',
          retryAfter: 60,
        });
      }
      if (grant) log.info('agent.delegation', { mode, outcome: 'granted' });
    }

    // The count and the audit row are one reserved step (records.ts reserveRun), so parallel requests cannot all pass
    // the count before any of them is recorded.
    const runId = await reserveRun(db, { userId, tripId, provider: body.provider, model, requestChars: body.request.length });
    if (runId === null) {
      return problem(c, 429, 'agent_daily_limit', { error: 'Too many planner runs today', retryAfter: 3_600 });
    }

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), runTimeoutMs);
    const provider = createProvider(body.provider, { apiKey, model, signal: deadline.signal });
    let result;
    try {
      const ownReader = dbTripReader(db, userId);
      const reader = mode === 'on' && grant ? delegatedTripReader(ownReader, grant, c.get('user').sub) : ownReader;
      result = await runPlannerAgent({ env: c.env, provider, reader, tripId, request: body.request });
    } finally {
      clearTimeout(timer);
    }

    const proposal = result.proposal ? await insertProposal(db, userId, result.proposal) : null;
    await finishRun(db, runId, {
      userId,
      tripId,
      provider: body.provider,
      model,
      requestChars: body.request.length,
      result,
      usage: provider.usage?.(),
      proposalId: proposal?.id ?? null,
    });
    // Counters and names only: no key, no request text, no answer, no proposal text.
    log.info('agent.run', {
      run_id: runId,
      trip_id: tripId,
      provider: body.provider,
      status: result.status,
      error_kind: result.error,
      steps: result.steps,
      ops: proposal?.changeSet.ops.length ?? 0,
    });
    try {
      await pruneAgentRecords(db);
    } catch (err) {
      log.warn('agent.prune_failed', { reason: err instanceof Error ? err.name : 'unknown' });
    }

    if (result.status === 'trip_not_found') return problem(c, 404, 'not_found', { error: 'Trip not found' });
    if (result.status === 'provider_error') {
      const timeout = result.error === 'timeout';
      return problem(c, timeout ? 504 : 502, timeout ? 'ai_provider_timeout' : 'ai_provider_error', {
        error: timeout ? 'The model provider did not answer in time' : 'The model provider refused or failed the request',
        extensions: { reason: result.error, run_id: runId },
      });
    }
    setLocation(c, 'agent', 'runs', runId);
    return c.json(
      {
        success: true,
        data: {
          run: {
            id: runId,
            trip_id: tripId,
            provider: body.provider,
            model,
            status: result.status,
            steps: result.steps,
            final: result.final,
            calls: result.calls.map((x) => ({ name: x.name, kind: x.kind, outcome: x.outcome })),
          },
          proposal: proposal ? proposalView(proposal) : null,
        },
      },
      201,
    );
  },
);

/** GET /api/agent/runs/:runId: one of the caller's runs, with its proposal. Anyone else's reads as missing. */
agentRoute.get('/runs/:runId', async (c) => {
  const runId = parseId(c.req.param('runId'));
  if (isNaN(runId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });
  const run = await getRunForUser(c.get('db'), runId, c.get('dbUserId'));
  if (!run) return problem(c, 404, 'not_found', { error: 'Run not found' });
  return c.json({
    success: true,
    data: {
      run: { id: run.id, trip_id: run.tripId, provider: run.provider, model: run.model, status: run.status, error_kind: run.errorKind, steps: run.steps, created_at: run.createdAt },
      proposal: run.proposal ? proposalView(run.proposal) : null,
    },
  });
});

/**
 * POST /api/agent/proposals/:proposalId/accept: apply the proposal, all or nothing, under the trip's write lock. Only
 * the person who ran the agent, and only while they may edit the trip. A place changed since the run: 409 stale_trip
 * (412 under API_STATUS_V2), nothing written, the proposal closed as stale.
 */
agentRoute.post('/proposals/:proposalId/accept', rateLimit(POLICIES.agentAcceptPerUser), async (c) => {
  const db = c.get('db');
  const userId = c.get('dbUserId');
  const proposalId = parseId(c.req.param('proposalId'));
  if (isNaN(proposalId)) return problem(c, 400, 'invalid_id', { error: 'Invalid id' });

  const proposal = await getProposalForUser(db, proposalId, userId);
  if (!proposal) return problem(c, 404, 'not_found', { error: 'Proposal not found' });
  const access = await resolveTrip(db, proposal.tripId, userId, 'edit_content');
  if ('error' in access) return denied(c, access, 'Proposal not found');
  if (proposal.status !== 'pending') {
    return problem(c, 409, 'proposal_not_pending', { error: 'This proposal was already accepted or closed', extensions: { proposal_status: proposal.status } });
  }
  if (proposal.expiresAt.getTime() <= Date.now()) {
    return problem(c, 409, 'proposal_expired', { error: 'This proposal expired; run the planner again' });
  }
  // All or nothing needs a transaction; the Neon HTTP driver has none (trip-write-lock.ts). Self-hosted runs pg.
  if (detectAtomicity(db) !== 'transaction') {
    return problem(c, 503, 'agent_accept_unavailable', { error: 'Accepting a proposal needs a database with transactions' });
  }

  let out;
  try {
    out = await withTripWriteLock(db, proposal.tripId, userId, 'content', async (tx): Promise<AppliedOp[] | null> => {
      if (!(await claimProposal(tx, proposalId, userId))) return null;
      return applyChangeSet(tx, proposal.tripId, userId, proposal.changeSet);
    });
  } catch (err) {
    if (err instanceof StaleProposalError) {
      await markProposalStale(db, proposalId);
      return problem(c, apiStatusV2(c.env) ? 412 : 409, 'stale_trip', {
        error: STALE_TRIP_MESSAGE,
        instance: true,
        extensions: { op_index: err.opIndex, reason: err.reason },
      });
    }
    if (err instanceof ProposalQuotaError) {
      return c.body(JSON.stringify(quotaProblem(err.quota)), 422, { 'Content-Type': PROBLEM_CONTENT_TYPE });
    }
    throw err;
  }
  if (out.kind === 'gone') return problem(c, 404, 'not_found', { error: 'Proposal not found' });
  if (out.kind === 'not_writer') return problem(c, 404, 'not_found', { error: 'Proposal not found' });
  if (out.value === null) {
    return problem(c, 409, 'proposal_not_pending', { error: 'This proposal was already accepted or closed', extensions: { proposal_status: 'accepted' } });
  }
  log.info('agent.accept', { proposal_id: proposalId, trip_id: proposal.tripId, ops: out.value.length });
  return c.json({ success: true, data: { proposal: { id: proposalId, status: 'accepted' }, applied: out.value } });
});

export default agentRoute;
