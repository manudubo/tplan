// Planner agent (audit 2026-12-12, annex 13, Frente 2 (c)/(d); item 15). Off unless the operator turns it on.
//
// Nothing in the deploy sets the flag. Off, the agent's routes (routes/agent.ts) answer the same 404 as a route that does
// not exist, before authentication, and CORS does not allow its key header; the check also lives in the agent's entry
// point (runPlannerAgent), so a caller that forgot the route's check still cannot run it.

/** The environment variable that turns the planner agent on. Anything but "true" or "1" means off. */
export const AI_AGENT_FLAG = 'AI_AGENT_ENABLED';

export function agentEnabled(env: { AI_AGENT_ENABLED?: string | undefined } | undefined): boolean {
  const v = env?.AI_AGENT_ENABLED?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

export class AgentDisabledError extends Error {
  constructor() {
    super(`planner agent is off (${AI_AGENT_FLAG} is not "true")`);
    this.name = 'AgentDisabledError';
  }
}

/** The request header that carries the person's own model key for one run (never stored, never logged). */
export const AI_KEY_HEADER = 'X-AI-Key';
