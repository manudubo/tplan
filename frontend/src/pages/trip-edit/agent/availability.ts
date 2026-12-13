/**
 * Whether the trip editor offers "Ask AI" (the planner agent, item 15 and round 3 item 2): only when the server says the
 * agent is on. The server answers GET /agent/status with 200 while AI_AGENT_ENABLED is on and with the plain 404 of a
 * missing route while it is off (backend routes/agent.ts), so nothing else is guessed.
 *
 * Asked once per tab and account: the answer (true or false, nothing else) is kept in memory and in this tab's
 * sessionStorage under AGENT_STATUS_KEY, cleared at sign-out with the other per-tab state (auth/clientState.ts). Only a
 * definite answer is kept: a 200, or a 404. A network failure, a 401, a 403 (e-mail not verified) or a 5xx counts as
 * "not now" for this page and is asked again on the next page.
 */

import { ApiError, getAgentStatus, type AgentStatus } from '@/api/client';
import { AGENT_STATUS_KEY } from '@/auth/clientState';

export interface AvailabilityDeps {
  probe: (signal?: AbortSignal) => Promise<AgentStatus>;
  storage: () => Storage | null;
}

const realDeps: AvailabilityDeps = {
  probe: getAgentStatus,
  storage: () => {
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  },
};

let memo: { account: string; value: boolean } | null = null;
let inflight: { account: string; promise: Promise<boolean> } | null = null;

function readStored(storage: Storage | null, account: string): boolean | null {
  try {
    const raw = storage?.getItem(AGENT_STATUS_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw) as { a?: unknown; v?: unknown } | null;
    return o && o.a === account && typeof o.v === 'boolean' ? o.v : null;
  } catch {
    return null;
  }
}

function keep(storage: Storage | null, account: string, value: boolean): void {
  memo = { account, value };
  try {
    storage?.setItem(AGENT_STATUS_KEY, JSON.stringify({ a: account, v: value }));
  } catch {
    // Blocked storage: the memory copy is enough for this page.
  }
}

/** True when the server runs the planner agent for this signed-in account. Never rejects. */
export function agentAvailable(account: string | undefined, deps: AvailabilityDeps = realDeps): Promise<boolean> {
  if (!account) return Promise.resolve(false);
  if (memo?.account === account) return Promise.resolve(memo.value);
  const storage = deps.storage();
  const stored = readStored(storage, account);
  if (stored !== null) {
    memo = { account, value: stored };
    return Promise.resolve(stored);
  }
  if (inflight?.account === account) return inflight.promise;
  const promise = deps
    .probe()
    .then((status) => {
      const on = status?.available === true;
      keep(storage, account, on);
      return on;
    })
    .catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 404) keep(storage, account, false);
      return false;
    })
    .finally(() => {
      inflight = null;
    });
  inflight = { account, promise };
  return promise;
}

/** The server answered 404 to a run (the agent was turned off since): stop offering it in this tab. */
export function markAgentUnavailable(account: string | undefined, deps: AvailabilityDeps = realDeps): void {
  if (account) keep(deps.storage(), account, false);
}

/** Test hook: forget the memory copy (sessionStorage is the test's own). */
export function __resetAgentAvailabilityForTests(): void {
  memo = null;
  inflight = null;
}
