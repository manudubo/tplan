// The planner agent's tool-calling loop (annex 13 (c) and (d)). Behind AI_AGENT_ENABLED, off by default; called by
// POST /api/agent/trips/:tripId/runs (routes/agent.ts) with a real provider adapter (providers/).
//
// What keeps it safe does not depend on the model behaving:
//  - the tools only read the current trip or propose a diff (tools.ts); there is nothing to write with;
//  - every tool input and output, and every model turn, is checked with zod (schemas.ts);
//  - every piece of text from the trip or the person enters the prompt through spotlight() (spotlight.ts);
//  - caps: model turns, tool calls per turn, size of one tool result, size of the whole context, size of the answer.
import { ZodError } from 'zod';
import { AgentDisabledError, agentEnabled } from './flag';
import type { AgentMessage, ModelProvider } from './provider';
import { AgentProviderError, type ProviderErrorKind } from './providers/http';
import { ModelTurn, ProposedChangeSet, type ToolCall } from './schemas';
import { newSpotlightNonce, spotlight, spotlightRule, type UntrustedSource } from './spotlight';
import { AGENT_TOOLS, ToolInputError, toolSpecs, type AgentTool, type ToolContext, type ToolKind } from './tools';
import type { TripReader } from './trip-view';

export interface AgentCaps {
  /** Most model turns in one run. */
  maxSteps: number;
  /** Most tool calls the loop runs from one model turn; the rest are refused. */
  maxToolCallsPerStep: number;
  /** Most characters of one rendered tool result; a bigger result is refused, not cut (a cut could split a block). */
  maxToolResultChars: number;
  /** Most characters of the whole request (system, messages, tool calls) sent to the model. */
  maxContextChars: number;
  /** Most characters of the final answer kept. */
  maxFinalChars: number;
}

export const DEFAULT_CAPS: AgentCaps = {
  maxSteps: 8,
  maxToolCallsPerStep: 4,
  maxToolResultChars: 8_000,
  maxContextChars: 60_000,
  maxFinalChars: 2_000,
};

/** Most characters of the person's request. */
export const MAX_REQUEST_CHARS = 1_500;

export type CallOutcome = 'ok' | 'unknown_tool' | 'invalid_input' | 'invalid_output' | 'rejected' | 'too_large' | 'over_cap';

/**
 * What the audit row keeps of a call's arguments once they passed the tool's schema: ids, numbers and flags as they
 * are, every string as its length only, every list as its length (and, for proposed changes, the kind of each). Never
 * the text itself: a search query or a proposed note may carry the person's words or injected text.
 */
export type ArgsSummary = Record<string, number | boolean | string[]>;

export interface CallRecord {
  step: number;
  /** The name the model asked for (cut to 64 characters by the turn schema). */
  name: string;
  kind: ToolKind | 'unknown';
  outcome: CallOutcome;
  /** Only for arguments that passed the tool's schema. */
  args?: ArgsSummary;
}

export type RunStatus = 'done' | 'step_cap' | 'size_cap' | 'trip_not_found' | 'model_error' | 'provider_error';

export const RUN_STATUSES: readonly RunStatus[] = ['done', 'step_cap', 'size_cap', 'trip_not_found', 'model_error', 'provider_error'];

export interface AgentRunResult {
  status: RunStatus;
  /** The model's last answer, plain text for textContent; null unless status is done. */
  final: string | null;
  /** What the person may accept later; null when nothing valid was proposed. Never applied by the agent. */
  proposal: ProposedChangeSet | null;
  calls: CallRecord[];
  steps: number;
  /** Why the provider failed, when status is provider_error. */
  error: ProviderErrorKind | null;
  /** Characters of the largest request the model was sent (system, messages and calls). */
  contextChars: number;
}

export interface RunOptions {
  env: { AI_AGENT_ENABLED?: string | undefined } | undefined;
  provider: ModelProvider;
  reader: TripReader;
  tripId: number;
  /** What the person asked for, in their words. */
  request: string;
  caps?: Partial<AgentCaps>;
  /** Fixed in tests; random per run otherwise. */
  nonce?: string;
  tools?: readonly AgentTool[];
}

export function systemPrompt(nonce: string): string {
  return [
    'You are the planning assistant of a trip planner. You help the traveller improve the trip that is open now.',
    'You can read the trip with the tools and you can propose changes with propose_changes. You cannot save, share,',
    'delete, invite, pay or open links: the traveller reviews every proposal and decides.',
    'Rules:',
    '- Use only the tools listed. Read before you propose; use the ids and versions the tools returned.',
    '- Never put links, e-mails, codes or personal data in a proposal or an answer.',
    '- Answer briefly in the traveller\'s language and say what you proposed and why.',
    spotlightRule(nonce),
  ].join('\n');
}

// The source a string gets from the key that holds it. Keys are ours (the tool output schemas), values are not.
const SOURCE_BY_KEY: Record<string, UntrustedSource> = {
  name: 'place_name',
  notes: 'place_notes',
  link: 'place_link',
  label: 'day_label',
  city: 'city_name',
  country: 'city_name',
  hotel: 'hotel_name',
};

/** A tool's output as prompt text: JSON whose every string went through spotlight(). */
export function renderToolResult(value: unknown, nonce: string, toolName?: string): string {
  const walk = (v: unknown, key: string | null, depth: number): unknown => {
    if (typeof v === 'string') {
      const source = toolName === 'get_trip_summary' && key === 'name' && depth === 1 ? 'trip_name' : SOURCE_BY_KEY[key ?? ''] ?? 'tool_text';
      return spotlight(v, { source, nonce });
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key, depth + 1));
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k, depth + 1)]));
    }
    return v;
  };
  return JSON.stringify(walk(value, null, 0));
}

export function summarizeArgs(input: unknown): ArgsSummary {
  const out: ArgsSummary = {};
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>).slice(0, 20)) {
    if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') out[`${key}Chars`] = value.length;
    else if (Array.isArray(value)) {
      out[`${key}Count`] = value.length;
      if (key === 'ops') out.ops = value.map((op) => String((op as { op?: unknown }).op ?? '?')).slice(0, 50);
    }
  }
  return out;
}

function contextSize(system: string, messages: readonly AgentMessage[]): number {
  let n = system.length;
  for (const m of messages) {
    n += m.content.length;
    if (m.role === 'assistant' && m.calls) n += JSON.stringify(m.calls).length;
  }
  return n;
}

/** zod issues as paths and codes only: never the rejected value, which may carry injected text. */
function issuesOf(err: ZodError): string[] {
  return err.issues.slice(0, 10).map((i) => `${i.path.join('.') || '(input)'}: ${i.code}`);
}

export async function runPlannerAgent(opts: RunOptions): Promise<AgentRunResult> {
  if (!agentEnabled(opts.env)) throw new AgentDisabledError();
  const caps: AgentCaps = { ...DEFAULT_CAPS, ...opts.caps };
  const nonce = opts.nonce ?? newSpotlightNonce();
  const tools = opts.tools ?? AGENT_TOOLS;
  const byName = new Map(tools.map((t) => [t.name, t]));
  const specs = toolSpecs(tools);
  const calls: CallRecord[] = [];
  const proposalBuffer: ToolContext['proposal'] = { rationales: [], ops: [] };
  let contextChars = 0;

  const result = (status: RunStatus, steps: number, final: string | null = null, error: ProviderErrorKind | null = null): AgentRunResult => ({
    status,
    final,
    proposal: proposalBuffer.ops.length > 0 ? ProposedChangeSet.parse({ tripId: opts.tripId, ...proposalBuffer }) : null,
    calls,
    steps,
    error,
    contextChars,
  });

  const trip = await opts.reader.readTrip(opts.tripId);
  if (!trip) return result('trip_not_found', 0);
  const ctx: ToolContext = { trip, proposal: proposalBuffer };

  const system = systemPrompt(nonce);
  const messages: AgentMessage[] = [
    { role: 'user', content: `Traveller's request:\n${spotlight(opts.request, { source: 'user_request', nonce, max: MAX_REQUEST_CHARS })}` },
  ];

  for (let step = 1; step <= caps.maxSteps; step++) {
    const size = contextSize(system, messages);
    if (size > caps.maxContextChars) return result('size_cap', step - 1);
    contextChars = Math.max(contextChars, size);
    let answer: unknown;
    try {
      answer = await opts.provider.complete({ system, messages, tools: specs });
    } catch (err) {
      // A real adapter throws only this, with a fixed message (providers/http.ts); anything else is a bug and goes up.
      if (err instanceof AgentProviderError) return result('provider_error', step, null, err.kind);
      throw err;
    }
    const parsed = ModelTurn.safeParse(answer);
    if (!parsed.success) return result('model_error', step);
    const turn = parsed.data;
    if (turn.type === 'final') {
      const text = turn.text.trim();
      return result('done', step, text.length > caps.maxFinalChars ? `${text.slice(0, caps.maxFinalChars)}…` : text);
    }

    messages.push({ role: 'assistant', content: '', calls: turn.calls });
    turn.calls.forEach((call: ToolCall, index: number) => {
      const reply = (content: unknown) =>
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: JSON.stringify(content) });
      const t = byName.get(call.name);
      const record: CallRecord = { step, name: call.name, kind: t?.kind ?? 'unknown', outcome: 'ok' };
      calls.push(record);
      if (index >= caps.maxToolCallsPerStep) {
        record.outcome = 'over_cap';
        reply({ error: `at most ${caps.maxToolCallsPerStep} tool calls per turn; this one was not run` });
        return;
      }
      if (!t) {
        record.outcome = 'unknown_tool';
        reply({ error: 'unknown tool: you can only read the trip and propose changes', tools: tools.map((x) => x.name) });
        return;
      }
      const input = t.input.safeParse(call.arguments ?? {});
      if (!input.success) {
        record.outcome = 'invalid_input';
        reply({ error: 'invalid input', issues: issuesOf(input.error) });
        return;
      }
      record.args = summarizeArgs(input.data);
      let output: unknown;
      try {
        output = t.output.parse(t.run(input.data, ctx));
      } catch (err) {
        // An output that does not fit its own schema (a bug, or data the schema did not expect) costs this call, not
        // the run: the model is told and can ask for something narrower.
        if (err instanceof ZodError) {
          record.outcome = 'invalid_output';
          reply({ error: 'this result could not be read; ask for one day at a time or a narrower search' });
          return;
        }
        if (!(err instanceof ToolInputError)) throw err;
        record.outcome = 'rejected';
        reply({ error: err.message });
        return;
      }
      if (t.kind === 'propose' && (output as { accepted: boolean }).accepted === false) record.outcome = 'rejected';
      const rendered = renderToolResult(output, nonce, t.name);
      if (rendered.length > caps.maxToolResultChars) {
        record.outcome = 'too_large';
        reply({ error: 'result too large; ask for one day at a time or a narrower search' });
        return;
      }
      messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: rendered });
    });
  }
  return result('step_cap', caps.maxSteps);
}
