// The model side of the planner agent, model-agnostic (annex 13 (c)). An adapter turns the conversation and the tool
// list into its provider's request and the answer back into a ModelTurn, which the loop validates with zod. The real
// adapters (Gemini, OpenAI, OpenRouter) are in providers/, with the person's own key per request, never stored
// (docs/design/agente-planner.md).
import type { ProviderUsage } from './providers/http';
import type { ToolSpec } from './tools';
import type { ToolCall } from './schemas';

export type AgentMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; calls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface ModelRequest {
  system: string;
  messages: readonly AgentMessage[];
  tools: readonly ToolSpec[];
}

export interface ModelProvider {
  /** One model turn. Returns untrusted data: the loop validates it as a ModelTurn before using it. */
  complete(request: ModelRequest): Promise<unknown>;
  /** The run's counters so far (real adapters). No text, no key. */
  usage?(): ProviderUsage;
}

/**
 * A fake that replays recorded turns in order and keeps every request it got (tests and offline evals). When the
 * script runs out it answers with a final turn, so a short script cannot hang a run.
 */
export function scriptedProvider(turns: readonly unknown[]): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  let i = 0;
  return {
    requests,
    async complete(request) {
      requests.push(structuredClone({ ...request, messages: [...request.messages], tools: [...request.tools] }));
      const turn = i < turns.length ? turns[i] : { type: 'final', text: '' };
      i += 1;
      return structuredClone(turn);
    },
  };
}
