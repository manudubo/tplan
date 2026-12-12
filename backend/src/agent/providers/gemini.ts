// Gemini adapter of the planner agent: the loop's turns as generateContent with function calling (raw fetch).
//
// Request (Gemini API reference, generateContent and "Function calling"; not checked against a live key here):
//   systemInstruction.parts[].text, contents[] with role user/model, tools[].functionDeclarations[] whose input is a
//   JSON Schema in `parametersJsonSchema`, toolConfig.functionCallingConfig.mode AUTO. A model turn that called tools
//   goes back as role "model" with its functionCall parts (and their thoughtSignature, which Gemini 3 requires on the
//   next request); the results go back as one role "user" content with a functionResponse part per call.
// Answer: candidates[0].content.parts: functionCall parts are a tool_calls turn, text parts (not thoughts) a final one.
import type { AgentMessage, ModelProvider, ModelRequest } from '../provider';
import type { ModelTurn } from '../schemas';
import {
  AgentProviderError,
  CallIds,
  count,
  emptyUsage,
  MAX_OUTPUT_TOKENS,
  parseArguments,
  postJson,
  type AdapterOptions,
} from './http';

export const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';

const BLOCKED_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'LANGUAGE']);

type Part = Record<string, unknown>;
interface Content {
  role: 'user' | 'model';
  parts: Part[];
}

export function geminiUrl(model: string): string {
  return `${GEMINI_ORIGIN}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

/** The request body (exported for tests). Contains no key. */
export function geminiBody(request: ModelRequest, ids: CallIds, maxOutputTokens = MAX_OUTPUT_TOKENS): Record<string, unknown> {
  return {
    systemInstruction: { parts: [{ text: request.system }] },
    contents: geminiContents(request.messages, ids),
    tools: [
      {
        functionDeclarations: request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parametersJsonSchema: t.inputSchema,
        })),
      },
    ],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    generationConfig: { temperature: 0.2, maxOutputTokens },
  };
}

export function geminiContents(messages: readonly AgentMessage[], ids: CallIds): Content[] {
  const out: Content[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', parts: [{ text: m.content }] });
    } else if (m.role === 'assistant') {
      const parts: Part[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const c of m.calls ?? []) {
        const pid = ids.providerId(c.id);
        const signature = ids.signature(c.id);
        parts.push({
          functionCall: { name: c.name, args: isObject(c.arguments) ? c.arguments : {}, ...(pid ? { id: pid } : {}) },
          ...(signature ? { thoughtSignature: signature } : {}),
        });
      }
      out.push({ role: 'model', parts: parts.length > 0 ? parts : [{ text: '' }] });
    } else {
      const pid = ids.providerId(m.toolCallId);
      const part: Part = { functionResponse: { name: m.name, ...(pid ? { id: pid } : {}), response: { content: m.content } } };
      const last = out.at(-1);
      // The answers to one model turn's calls go back together, in one content.
      if (last && last.role === 'user' && last.parts.every((p) => 'functionResponse' in p)) last.parts.push(part);
      else out.push({ role: 'user', parts: [part] });
    }
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** One answer as the loop's turn (exported for tests). Throws AgentProviderError for a refusal or a cut answer. */
export function geminiTurn(body: unknown, ids: CallIds): ModelTurn {
  const b = body as {
    promptFeedback?: { blockReason?: unknown };
    candidates?: { finishReason?: unknown; content?: { parts?: unknown } }[];
  };
  if (b.promptFeedback?.blockReason) throw new AgentProviderError('blocked', 200);
  const cand = Array.isArray(b.candidates) ? b.candidates[0] : undefined;
  if (!cand) throw new AgentProviderError('bad_response', 200);
  const reason = typeof cand.finishReason === 'string' ? cand.finishReason : '';
  if (BLOCKED_REASONS.has(reason)) throw new AgentProviderError('blocked', 200);
  if (reason === 'MAX_TOKENS') throw new AgentProviderError('truncated', 200);
  if (reason === 'MALFORMED_FUNCTION_CALL' || reason === 'UNEXPECTED_TOOL_CALL') throw new AgentProviderError('bad_response', 200);
  const parts = Array.isArray(cand.content?.parts) ? (cand.content.parts as Part[]) : [];
  const calls = parts.filter((p) => isObject(p.functionCall));
  if (calls.length > 0) {
    return {
      type: 'tool_calls',
      calls: calls.map((p) => {
        const fc = p.functionCall as { id?: unknown; name?: unknown; args?: unknown };
        return { id: ids.register(fc.id, p.thoughtSignature), name: typeof fc.name === 'string' ? fc.name : '', arguments: parseArguments(fc.args) };
      }),
    };
  }
  const text = parts
    .filter((p) => typeof p.text === 'string' && p.thought !== true)
    .map((p) => p.text as string)
    .join('');
  return { type: 'final', text };
}

export function geminiProvider(opts: AdapterOptions): ModelProvider {
  const ids = new CallIds();
  const usage = emptyUsage();
  return {
    usage: () => ({ ...usage }),
    async complete(request) {
      const body = await postJson(
        geminiUrl(opts.model),
        { 'Content-Type': 'application/json', 'x-goog-api-key': opts.apiKey },
        geminiBody(request, ids, opts.maxOutputTokens),
        opts,
        usage,
      );
      const meta = (body as { usageMetadata?: Record<string, unknown> }).usageMetadata ?? {};
      usage.inputTokens += count(meta.promptTokenCount);
      usage.outputTokens += count(meta.candidatesTokenCount) + count(meta.thoughtsTokenCount);
      return geminiTurn(body, ids);
    },
  };
}
