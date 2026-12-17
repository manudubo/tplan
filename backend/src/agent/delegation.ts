// Roadmap ficha 05: the planner agent acts with a delegated token (auth/token-exchange.ts), not with the person's.
//
//   AGENT_TOKEN_EXCHANGE=off     (default) as before: the agent reads with the person's own access (routes/agent.ts).
//   AGENT_TOKEN_EXCHANGE=shadow  the exchange runs and is logged and counted; a failure changes nothing for the person.
//                                For the rollout: a week of shadow with no failure before `on`.
//   AGENT_TOKEN_EXCHANGE=on      no delegated token, no run (503 agent_delegation_unavailable, before the daily count),
//                                and every read of the agent goes through delegatedTripReader, which asks the delegated
//                                token for the same scope the HTTP route would need (auth/scopes.ts requiredScope).
//
// The person's own token still authenticates the request and still authorises accepting a proposal: a write happens
// only when the person presses Accept, never on the agent's grant (docs/design/agente-planner.md).
import { requiredScope } from '../auth/scopes';
import type { DelegatedToken } from '../auth/token-exchange';
import type { AgentTripView, TripReader } from './trip-view';

export type DelegationMode = 'off' | 'shadow' | 'on';

export function delegationMode(env: { AGENT_TOKEN_EXCHANGE?: string | undefined } | undefined): DelegationMode {
  const v = env?.AGENT_TOKEN_EXCHANGE?.trim().toLowerCase();
  return v === 'shadow' ? 'shadow' : v === 'on' || v === 'true' || v === '1' ? 'on' : 'off';
}

/** The delegated grant does not cover a read the agent tried (expired, wrong person, scope missing). */
export class DelegationDeniedError extends Error {
  readonly reason: 'expired' | 'scope' | 'subject';
  constructor(reason: 'expired' | 'scope' | 'subject') {
    super(`delegated token does not allow this read: ${reason}`);
    this.name = 'DelegationDeniedError';
    this.reason = reason;
  }
}

/** Throws DelegationDeniedError unless `grant` may make `method path` for `sub` at `nowMs`. */
export function assertDelegationAllows(grant: DelegatedToken, sub: string, method: string, path: string, nowMs: number): void {
  if (grant.sub !== sub) throw new DelegationDeniedError('subject');
  if (grant.expiresAt <= nowMs) throw new DelegationDeniedError('expired');
  if (!grant.scopes.has(requiredScope(method, path))) throw new DelegationDeniedError('scope');
}

/** `inner`, gated by the delegated grant: each read is the GET /api/trips/:id the HTTP API would authorise. */
export function delegatedTripReader(inner: TripReader, grant: DelegatedToken, sub: string, now: () => number = Date.now): TripReader {
  return {
    async readTrip(tripId): Promise<AgentTripView | null> {
      assertDelegationAllows(grant, sub, 'GET', `/api/trips/${tripId}`, now());
      return inner.readTrip(tripId);
    },
  };
}
