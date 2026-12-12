// Planner agent spike (audit 2026-12-12, annex 13, Frente 2 (c)/(d)). Off unless the operator turns it on.
//
// The agent is a library today: no route calls it and nothing in the deploy sets the flag. The check still lives in
// the agent's entry point so that wiring a route later cannot switch it on by accident.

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
