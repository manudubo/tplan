// OpenAI and OpenRouter adapter of the planner agent: the loop's turns as Chat Completions with function tools (raw
// fetch). OpenRouter speaks the same shape at its own origin (docs: "Tool calling"), so one adapter serves both.
//
// Request (OpenAI Chat Completions reference, "Function calling"; not checked against a live key here):
//   messages: system, user, assistant with tool_calls[{ id, type: function, function: { name, arguments } }] (arguments
//   is a JSON string), and one { role: tool, tool_call_id, content } per call; tools[{ type: function, function: { name,
//   description, parameters } }], tool_choice auto.
// Answer: choices[0].message.tool_calls is a tool_calls turn, otherwise message.content is the final one.
// finish_reason length is a cut answer, content_filter (or a refusal) a blocked one. OpenRouter may answer 200 with an
// `error` object instead of choices: it is mapped like the HTTP status it names.
import type { AgentMessage, ModelProvider, ModelRequest } from '../provider';
import type { ModelTurn } from '../schemas';
import {
  AgentProviderError,
  bareCode,
  CallIds,
  count,
  emptyUsage,
  kindOfStatus,
  MAX_OUTPUT_TOKENS,
  parseArguments,
  postJson,
  type AdapterOptions,
} from './http';

export interface ChatTarget {
  origin: string;
  path: string;
  maxTokensParam: 'max_completion_tokens' | 'max_tokens';
  /** Newer OpenAI models accept only their default temperature, so it is sent only where it is accepted. */
  sendTemperature: boolean;
}

export const OPENAI_TARGET: ChatTarget = {
  origin: 'https://api.openai.com',
  path: '/v1/chat/completions',
  maxTokensParam: 'max_completion_tokens',
  sendTemperature: false,
};

export const OPENROUTER_TARGET: ChatTarget = {
  origin: 'https://openrouter.ai',
  path: '/api/v1/chat/completions',
  maxTokensParam: 'max_tokens',
  sendTemperature: true,
};

type ChatMessage = Record<string, unknown>;

export function chatMessages(system: string, messages: readonly AgentMessage[], ids: CallIds): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const calls = m.calls ?? [];
      out.push({
        role: 'assistant',
        content: m.content === '' && calls.length > 0 ? null : m.content,
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((c) => ({
                id: ids.providerId(c.id) ?? c.id,
                type: 'function',
                function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) },
              })),
            }
          : {}),
      });
    } else {
      out.push({ role: 'tool', tool_call_id: ids.providerId(m.toolCallId) ?? m.toolCallId, content: m.content });
    }
  }
  return out;
}

/** The request body (exported for tests). Contains no key. */
export function chatBody(
  target: ChatTarget,
  model: string,
  request: ModelRequest,
  ids: CallIds,
  maxOutputTokens = MAX_OUTPUT_TOKENS,
): Record<string, unknown> {
  return {
    model,
    messages: chatMessages(request.system, request.messages, ids),
    tools: request.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
    tool_choice: 'auto',
    [target.maxTokensParam]: maxOutputTokens,
    ...(target.sendTemperature ? { temperature: 0.2 } : {}),
  };
}

/** One answer as the loop's turn (exported for tests). Throws AgentProviderError for an error, a refusal or a cut answer. */
export function chatTurn(body: unknown, ids: CallIds): ModelTurn {
  const b = body as {
    error?: { code?: unknown; status?: unknown };
    choices?: { finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown; tool_calls?: unknown } }[];
  };
  if (b.error && typeof b.error === 'object') {
    const status = typeof b.error.code === 'number' ? b.error.code : 502;
    throw new AgentProviderError(kindOfStatus(status, null), status, undefined, bareCode(b.error.status));
  }
  const choice = Array.isArray(b.choices) ? b.choices[0] : undefined;
  if (!choice || typeof choice.message !== 'object' || choice.message === null) throw new AgentProviderError('bad_response', 200);
  const reason = typeof choice.finish_reason === 'string' ? choice.finish_reason : '';
  if (reason === 'content_filter' || (typeof choice.message.refusal === 'string' && choice.message.refusal !== '')) {
    throw new AgentProviderError('blocked', 200);
  }
  if (reason === 'length') throw new AgentProviderError('truncated', 200);
  const toolCalls = Array.isArray(choice.message.tool_calls) ? (choice.message.tool_calls as Record<string, unknown>[]) : [];
  if (toolCalls.length > 0) {
    return {
      type: 'tool_calls',
      calls: toolCalls.map((tc) => {
        const fn = (tc.function ?? {}) as { name?: unknown; arguments?: unknown };
        return { id: ids.register(tc.id), name: typeof fn.name === 'string' ? fn.name : '', arguments: parseArguments(fn.arguments) };
      }),
    };
  }
  return { type: 'final', text: typeof choice.message.content === 'string' ? choice.message.content : '' };
}

export function chatProvider(target: ChatTarget, opts: AdapterOptions): ModelProvider {
  const ids = new CallIds();
  const usage = emptyUsage();
  return {
    usage: () => ({ ...usage }),
    async complete(request) {
      const body = await postJson(
        `${target.origin}${target.path}`,
        { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
        chatBody(target, opts.model, request, ids, opts.maxOutputTokens),
        opts,
        usage,
      );
      const u = (body as { usage?: Record<string, unknown> }).usage ?? {};
      usage.inputTokens += count(u.prompt_tokens);
      usage.outputTokens += count(u.completion_tokens);
      return chatTurn(body, ids);
    },
  };
}
