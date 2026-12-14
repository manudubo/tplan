/**
 * Provider adapters: one function that sends the prompt to the person's chosen provider with their own
 * key and returns the model's text (docs/design/AI-ITINERARY-BYOK.md, design A).
 *
 * Handling of the key, which is the reason this file is small and strict:
 *  - it travels only in a request header to the provider's own origin (never in a URL, never in our API);
 *  - it is never written to the console, storage, an error message or a thrown object: provider error
 *    text is scrubbed of the key before it is kept;
 *  - the destination is chosen from the fixed registry (data/aiProviders.ts), never from user input.
 *
 * Failures are typed (`AiProviderError.kind`) so the dialog can say exactly what happened, a provider
 * 429 included, instead of a generic "something went wrong". `fetch` is injectable for tests.
 */

import { plural, t as say } from '@/i18n';
import { providerUrl, type AiProvider } from '@/data/aiProviders';
import { SseOverflowError, SseParser, type SseEvent } from './sse';
import { debugDiagnostics, newAttempt, type AttemptTrace, type CallDiagnostics } from './diagnostics';
import { strictProfile, type JsonSchema } from './jsonSchema';

export type AiErrorKind =
  | 'auth' // 400/401/403: the provider refused the key
  | 'rate_limit' // 429: the provider's own limit or quota, passed on as is
  | 'server' // 5xx
  | 'network' // fetch failed (offline, blocked by CORS or CSP)
  | 'timeout' // we gave up waiting
  | 'aborted' // the person cancelled
  | 'model_unavailable' // 404, or the provider says the model is retired / unknown
  | 'blocked' // the provider declined to answer (safety / refusal)
  | 'truncated' // the answer hit the length cap before it was complete
  | 'too_large' // more text than we accept
  | 'bad_response'; // not the shape the provider documents

export class AiProviderError extends Error {
  constructor(
    public readonly kind: AiErrorKind,
    message: string,
    /** HTTP status when there was one. */
    public readonly status?: number,
    /** Seconds the provider asked us to wait (Retry-After), when it said and the browser let us read it. */
    public readonly retryAfterS?: number,
  ) {
    super(message);
    this.name = 'AiProviderError';
    Object.setPrototypeOf(this, AiProviderError.prototype);
  }

  /** For a timeout: which wait ran out (before the first byte, between bytes, or the whole attempt). */
  phase?: 'first' | 'idle' | 'total';
  /** The provider's own error code (Google status name such as UNAVAILABLE), when it gave one. */
  code?: string;
  /** What was sent and when, for the "Technical details" of the error pane. No key, no prompt. */
  diagnostics?: CallDiagnostics;
}

/**
 * Receives the diagnostics of every finished call that failed or needed a second attempt (the dialog sets
 * it while it is open; null clears it). A module-level seam so the stages need not pass it down.
 */
let diagnosticsSink: ((d: CallDiagnostics) => void) | null = null;
export function setDiagnosticsSink(fn: ((d: CallDiagnostics) => void) | null): void {
  diagnosticsSink = fn;
}

/** Hidden thinking tokens may count against maxOutputTokens (Interactions guide); this much room is added when a thinking level is sent. */
export const THINKING_TOKEN_HEADROOM = 2_048;

/** Most characters of answer we read. A 31-day trip with 12 activities a day is far below this. */
export const MAX_RESPONSE_CHARS = 400_000;
/** Cap on the output length asked of the model (tokens). */
export const MAX_OUTPUT_TOKENS = 16_000;
/** Total wait for a plain (non-streamed) request such as the model list. */
export const DEFAULT_TIMEOUT_MS = 120_000;
/**
 * Generation: the model may think for a long time before its first token, so the wait for the FIRST byte
 * of the answer is long; once bytes flow, silence this long (keep-alive comments count as something) is a stall.
 */
export const FIRST_BYTE_TIMEOUT_MS = 120_000;
export const IDLE_TIMEOUT_MS = 45_000;
/** Generation: absolute cap for one attempt, however alive the stream is. */
export const TOTAL_TIMEOUT_MS = 360_000;
/** Longest provider error text kept for display. */
const MAX_ERROR_CHARS = 300;

export interface CallOptions {
  provider: AiProvider;
  apiKey: string;
  /** Empty or missing = the provider's default model. */
  model?: string;
  system: string;
  user: string;
  /**
   * The JSON Schema the answer must follow (the planner's trip or a stop's days, modules/ai/planSchema.ts). Sent as
   * structured output where the provider supports it (AiProvider.structuredOutput); the answer is still validated.
   */
  responseSchema?: ResponseSchema;
  signal?: AbortSignal;
  /** Wait allowed for the first byte of the answer (default FIRST_BYTE_TIMEOUT_MS): the model may be thinking. */
  firstByteTimeoutMs?: number;
  /** Silence allowed on the stream after the first byte before giving up (default IDLE_TIMEOUT_MS). */
  idleTimeoutMs?: number;
  /** Output cap for this request in tokens (default MAX_OUTPUT_TOKENS). Small requests ask for less. */
  maxOutputTokens?: number;
  /** Cap for one attempt (default TOTAL_TIMEOUT_MS). */
  totalTimeoutMs?: number;
  /** Label for the diagnostics: 'questions', 'route', 'stop 2 chunk 1'... */
  stage?: string;
  /** An object to record the timeline into (also on success, where nothing else carries it). */
  diagnostics?: CallDiagnostics;
  /** false = the non-streaming endpoint (default true). */
  stream?: boolean;
  /**
   * Tried in order, one request each (at most MAX_FALLBACK_HOPS), when the first byte does not arrive in
   * time or the provider is still overloaded after the retries. The model that stalled and repeats are skipped.
   */
  fallbackModels?: readonly string[];
  /** Called just before each fallback attempt. */
  onFallback?: (info: FallbackInfo) => void;
  /** Milliseconds clock (tests). */
  now?: () => number;
  /** Called with the number of answer characters received so far, each time more arrive. */
  onProgress?: (chars: number) => void;
  /** Called just before waiting to retry a transient overload. */
  onRetry?: (info: RetryInfo) => void;
  /** Pauses before each retry (default RETRY_DELAYS_MS); [] turns retrying off. */
  retryDelaysMs?: readonly number[];
  /** Jitter source in [0, 1) (tests). */
  random?: () => number;
  fetchImpl?: typeof fetch;
}

/** Most extra models tried after a stall. */
export const MAX_FALLBACK_HOPS = 2;

export interface FallbackInfo {
  from: string;
  to: string;
  reason: 'no-first-byte' | 'overloaded';
}

/** A JSON Schema with the name the provider shows for it (OpenAI asks for one: letters, digits, _ and -). */
export interface ResponseSchema {
  name: string;
  schema: JsonSchema;
}

/** The schema as this provider is sent it, or null when the provider gets the plain JSON request. */
export function providerResponseSchema(provider: AiProvider, schema: JsonSchema): JsonSchema | null {
  if (provider.structuredOutput === 'gemini') return strictProfile(schema, { keepItemCaps: true });
  if (provider.structuredOutput === 'openai-strict') return strictProfile(schema, { keepItemCaps: false });
  return null;
}

/** Model ids are path- and header-adjacent: letters, digits and . _ : / - only, at most 100 characters. */
export function normalizeModel(provider: AiProvider, model: string | undefined): string {
  const m = (model ?? '').trim();
  if (m === '') return provider.defaultModel;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(m) || m.includes('..') || m.includes('//')) {
    throw new AiProviderError('bad_response', say('ai.provider.badModelName'));
  }
  return m;
}

/** The request body for a provider (exported for tests; contains no key). */
export function buildBody(
  provider: AiProvider,
  model: string,
  system: string,
  user: string,
  opts: { stream?: boolean; thinking?: boolean; thinkingLevel?: string; maxTokens?: number; responseSchema?: ResponseSchema } = {},
): Record<string, unknown> {
  const structured = opts.responseSchema ? providerResponseSchema(provider, opts.responseSchema.schema) : null;
  if (provider.style === 'gemini') {
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        ...(provider.sendTemperature ? { temperature: 0.7 } : {}),
        [provider.maxTokensParam]: opts.maxTokens ?? MAX_OUTPUT_TOKENS,
        ...(provider.jsonMode || structured ? { responseMimeType: 'application/json' } : {}),
        // Structured output: decoding constrained to the planner's schema, not only "some JSON" (audit AI-07).
        ...(structured && provider.structuredOutput === 'gemini' ? { responseJsonSchema: structured } : {}),
        // Less thinking = a much shorter wait before the first token. generationConfig.thinkingConfig.thinkingLevel
        // is in the generateContent reference (Gemini 3 and later; earlier models answer an error). A 400 that
        // names "thinking" still makes callProvider ask once more without it (docs/design/AI-BYOK-IMPLEMENTATION.md).
        ...(opts.thinking ? { thinkingConfig: { thinkingLevel: opts.thinkingLevel ?? 'low' } } : {}),
      },
    };
  }
  return {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    ...(provider.sendTemperature ? { temperature: 0.7 } : {}),
    [provider.maxTokensParam]: opts.maxTokens ?? MAX_OUTPUT_TOKENS,
    ...(structured && provider.structuredOutput === 'openai-strict'
      ? { response_format: { type: 'json_schema', json_schema: { name: opts.responseSchema!.name, strict: true, schema: structured } } }
      : provider.jsonMode
        ? { response_format: { type: 'json_object' } }
        : {}),
    ...(opts.stream ? { stream: true } : {}),
  };
}

export function headers(provider: AiProvider, apiKey: string): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider.style === 'gemini') h['x-goog-api-key'] = apiKey;
  else h['Authorization'] = `Bearer ${apiKey}`;
  return h;
}

/** Remove the key (and any bearer-looking token) from text before it is shown or kept. */
export function scrubSecrets(text: string, apiKey: string): string {
  let out = text;
  if (apiKey.length >= 4) out = out.split(apiKey).join('[key]');
  return out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [key]')
    .replace(/\b(?:sk|AIza)[A-Za-z0-9_-]{16,}/g, '[key]');
}

function clipError(text: string, apiKey: string): string {
  const clean = scrubSecrets(text, apiKey).replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length > MAX_ERROR_CHARS ? `${chars.slice(0, MAX_ERROR_CHARS).join('')}...` : clean;
}

/** Read the body as text, giving up as soon as it passes the cap (a hostile or runaway answer). */
export async function readCapped(res: Response, maxChars: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxChars * 4) {
    throw new AiProviderError('too_large', say('ai.provider.tooLarge'));
  }
  if (!res.body) {
    const t = await res.text();
    if (t.length > maxChars) throw new AiProviderError('too_large', say('ai.provider.tooLarge'));
    return t;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > maxChars) {
      void reader.cancel().catch(() => undefined);
      throw new AiProviderError('too_large', say('ai.provider.tooLarge'));
    }
  }
  return text + decoder.decode();
}

function parseRetryAfter(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n < 86_400 ? Math.ceil(n) : undefined;
}

/** `{ error: { message } }` (Google, OpenAI, OpenRouter) or `{ message }`, else the raw text. */
function providerMessage(text: string): string {
  try {
    const j = JSON.parse(text) as unknown;
    if (typeof j === 'object' && j !== null) {
      const o = j as Record<string, unknown>;
      const e = o['error'];
      if (typeof e === 'string') return e;
      if (typeof e === 'object' && e !== null && typeof (e as Record<string, unknown>)['message'] === 'string') {
        return (e as Record<string, string>)['message']!;
      }
      if (typeof o['message'] === 'string') return o['message'];
    }
  } catch {
    // not JSON: use the text
  }
  return text;
}

/** Provider wording for a retired or unknown model (Google, OpenAI, OpenRouter). */
const MODEL_GONE = /no longer available|is not found|not found for api version|model[^.]{0,80}does not exist|decommission|has been deprecated|is not a valid model/i;

/** `error.status` (Google: "UNAVAILABLE") or `error.code` / `error.type` of an error body, else null. */
function providerCode(text: string): string | null {
  try {
    const e = (JSON.parse(text) as Record<string, unknown> | null)?.['error'];
    if (typeof e !== 'object' || e === null) return null;
    const o = e as Record<string, unknown>;
    for (const k of ['status', 'code', 'type']) {
      const v = o[k];
      if ((typeof v === 'string' || typeof v === 'number') && /^[A-Za-z0-9_.-]{1,60}$/.test(String(v))) return String(v);
    }
  } catch {
    // not JSON
  }
  return null;
}

export function statusError(res: Response, bodyText: string, apiKey: string): AiProviderError {
  const e = classifyFailure(res.status, clipError(providerMessage(bodyText), apiKey), parseRetryAfter(res));
  const code = providerCode(bodyText);
  if (code) e.code = code;
  return e;
}

/** HTTP status (or the status a mid-stream error object stands for) + scrubbed detail -> typed error. */
function classifyFailure(s: number, detail: string, retryAfterS?: number): AiProviderError {
  if (s === 404 || ((s === 400 || s === 403 || s === 410) && MODEL_GONE.test(detail))) {
    return new AiProviderError('model_unavailable', detail || say('ai.provider.unknownModel'), s);
  }
  if (s === 429) {
    return new AiProviderError('rate_limit', detail || say('ai.provider.quota'), s, retryAfterS);
  }
  if (s === 401 || s === 403 || s === 400) {
    // Google answers a wrong key with 400 "API key not valid"; a plain 400 can also be a bad request.
    return new AiProviderError('auth', detail || say('ai.provider.refusedKey'), s);
  }
  if (s >= 500) return new AiProviderError('server', detail || say('ai.provider.error'), s);
  return new AiProviderError('bad_response', detail || say('ai.provider.unexpected', { status: s }), s);
}

function text(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** A finish at the output cap, reported with the numbers so "too small a cap" and "model rambling" can be told apart. */
function truncatedError(chars: number, thoughts: number | null, maxTokens: number | undefined): AiProviderError {
  const cap = maxTokens !== undefined ? say('ai.provider.truncatedCap', { n: maxTokens }) : '';
  const think = thoughts !== null ? say('ai.provider.truncatedThink', { n: thoughts }) : '';
  return new AiProviderError('truncated', say('ai.provider.truncated', { cap, chars, think }));
}

/** Gemini usageMetadata: tokens of the answer and of the hidden thinking (null when absent). */
function usageOf(o: Record<string, unknown>): { output: number | null; thoughts: number | null } {
  const u = o['usageMetadata'];
  if (typeof u !== 'object' || u === null) return { output: null, thoughts: null };
  const r = u as Record<string, unknown>;
  const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return { output: n(r['candidatesTokenCount']), thoughts: n(r['thoughtsTokenCount']) };
}

/** The model's text out of a provider answer; refusals, blocks and truncation become typed errors. */
export function extractText(provider: AiProvider, json: unknown, maxTokens?: number): string {
  const bad = () => new AiProviderError('bad_response', say('ai.provider.shape'));
  if (typeof json !== 'object' || json === null) throw bad();
  const o = json as Record<string, unknown>;

  if (provider.style === 'gemini') {
    const feedback = o['promptFeedback'] as Record<string, unknown> | undefined;
    if (feedback && typeof feedback['blockReason'] === 'string') {
      throw new AiProviderError('blocked', say('ai.provider.declinedRequest', { reason: String(feedback['blockReason']) }));
    }
    const cand = Array.isArray(o['candidates']) ? (o['candidates'][0] as Record<string, unknown> | undefined) : undefined;
    if (!cand) throw bad();
    const reason = text(cand['finishReason']);
    const parts = (cand['content'] as { parts?: unknown } | undefined)?.parts;
    const out = Array.isArray(parts)
      ? parts.map((p) => text((p as Record<string, unknown> | null)?.['text']) ?? '').join('')
      : '';
    if (reason === 'MAX_TOKENS') throw truncatedError(out.length, usageOf(o).thoughts, maxTokens);
    if (reason && ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(reason)) {
      throw new AiProviderError('blocked', say('ai.provider.declinedAnswer', { reason }));
    }
    if (!out.trim()) throw bad();
    return out;
  }

  const choice = Array.isArray(o['choices']) ? (o['choices'][0] as Record<string, unknown> | undefined) : undefined;
  if (!choice) throw bad();
  const msg = choice['message'] as Record<string, unknown> | undefined;
  if (msg && typeof msg['refusal'] === 'string' && msg['refusal']) {
    throw new AiProviderError('blocked', say('ai.provider.refused'));
  }
  const finish = text(choice['finish_reason']);
  if (finish === 'length') throw truncatedError((text(msg?.['content']) ?? '').length, null, maxTokens);
  if (finish === 'content_filter') throw new AiProviderError('blocked', say('ai.provider.filtered'));
  const out = text(msg?.['content']);
  if (!out || !out.trim()) throw bad();
  return out;
}

// ---------------------------------------------------------------------------
// Streaming (SSE). Reasoning models can think for minutes before the first token, and a whole trip is
// a long answer: one blind total timeout failed on real keys. We stream, so "still alive" is visible,
// and give up on silence (idle timeout) or on a generous overall cap instead.
// ---------------------------------------------------------------------------

/** Mid-stream error objects name a Google status instead of an HTTP code. */
const GOOGLE_STATUS: Record<string, number> = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  RESOURCE_EXHAUSTED: 429,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 504,
};

/** `{ error: { code, status, message } }` inside a stream event -> typed error (key scrubbed). */
function errorFromObject(err: unknown, apiKey: string): AiProviderError {
  const o = (typeof err === 'object' && err !== null ? err : {}) as Record<string, unknown>;
  const message = typeof err === 'string' ? err : typeof o['message'] === 'string' ? o['message'] : '';
  const code = typeof o['code'] === 'number' ? o['code'] : typeof o['code'] === 'string' && /^\d{3}$/.test(o['code']) ? Number(o['code']) : undefined;
  const named = typeof o['status'] === 'string' ? GOOGLE_STATUS[o['status']] : undefined;
  const http = code !== undefined && code >= 100 && code <= 599 ? code : (named ?? 500);
  const e = classifyFailure(http, clipError(message, apiKey));
  if (typeof o['status'] === 'string' && /^[A-Z_]{1,40}$/.test(o['status'])) e.code = o['status'];
  return e;
}

interface StreamState {
  text: string;
  finish: string | null;
  /** The chat APIs end with `data: [DONE]`. */
  done: boolean;
  outputTokens: number | null;
  thoughtsTokens: number | null;
}

/** Fold one decoded SSE data payload into the running state; provider errors and blocks throw. */
function applyStreamData(provider: AiProvider, data: string, st: StreamState, apiKey: string): void {
  if (provider.style !== 'gemini' && data.trim() === '[DONE]') {
    st.done = true;
    return;
  }
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    throw new AiProviderError('bad_response', say('ai.provider.badPart'));
  }
  if (typeof json !== 'object' || json === null) throw new AiProviderError('bad_response', say('ai.provider.shape'));
  const o = json as Record<string, unknown>;
  if (o['error'] !== undefined && o['error'] !== null) throw errorFromObject(o['error'], apiKey);

  if (provider.style === 'gemini') {
    const feedback = o['promptFeedback'] as Record<string, unknown> | undefined;
    if (feedback && typeof feedback['blockReason'] === 'string') {
      throw new AiProviderError('blocked', say('ai.provider.declinedRequest', { reason: String(feedback['blockReason']) }));
    }
    const cand = Array.isArray(o['candidates']) ? (o['candidates'][0] as Record<string, unknown> | undefined) : undefined;
    const usage = usageOf(o);
    if (usage.output !== null) st.outputTokens = usage.output;
    if (usage.thoughts !== null) st.thoughtsTokens = usage.thoughts;
    if (!cand) return; // a usage-only chunk
    const parts = (cand['content'] as { parts?: unknown } | undefined)?.parts;
    if (Array.isArray(parts)) {
      for (const p of parts as Array<Record<string, unknown> | null>) {
        if (p?.['thought'] === true) continue; // a thought summary is not part of the answer
        const t = text(p?.['text']);
        if (t) st.text += t;
      }
    }
    const reason = text(cand['finishReason']);
    if (reason) st.finish = reason;
    return;
  }

  const choice = Array.isArray(o['choices']) ? (o['choices'][0] as Record<string, unknown> | undefined) : undefined;
  if (!choice) return; // the final usage chunk has `choices: []`
  const delta = (choice['delta'] ?? choice['message']) as Record<string, unknown> | undefined;
  if (delta && typeof delta['refusal'] === 'string' && delta['refusal']) {
    throw new AiProviderError('blocked', say('ai.provider.refused'));
  }
  const piece = text(delta?.['content']);
  if (piece) st.text += piece;
  const finish = text(choice['finish_reason']);
  if (finish) st.finish = finish;
}

/** The same verdicts as extractText, for the text accumulated from a stream. */
function finishStream(provider: AiProvider, st: StreamState, maxTokens: number): string {
  const cut = truncatedError(st.text.length, st.thoughtsTokens, maxTokens);
  if (provider.style === 'gemini') {
    if (st.finish === 'MAX_TOKENS') throw cut;
    if (st.finish && ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(st.finish)) {
      throw new AiProviderError('blocked', say('ai.provider.declinedAnswer', { reason: st.finish }));
    }
  } else {
    if (st.finish === 'length') throw cut;
    if (st.finish === 'content_filter') throw new AiProviderError('blocked', say('ai.provider.filtered'));
    if (st.finish === 'error') throw new AiProviderError('server', say('ai.provider.stoppedMid'));
  }
  if (!st.text.trim()) throw new AiProviderError('bad_response', say('ai.provider.shape'));
  if (!st.finish && !st.done) throw new AiProviderError('network', say('ai.provider.droppedEarly'));
  return st.text;
}

// ---------------------------------------------------------------------------
// Retry of transient overload
// ---------------------------------------------------------------------------

/** Pauses before retry 1, 2 and 3 (each gets +-25 % jitter); only for 503 / overloaded and transient 429. */
export const RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 12_000];
/** A Retry-After longer than this is not waited out silently: the error is shown instead. */
const MAX_RETRY_AFTER_MS = 30_000;

export interface RetryInfo {
  /** 1-based number of the retry about to happen. */
  retry: number;
  of: number;
  delayMs: number;
  error: AiProviderError;
}

/** Overload (503, "high demand") or a rate limit that says "wait a bit"; never a quota that is used up. */
export function isTransient(err: AiProviderError): boolean {
  if (err.kind === 'server') return err.status === 503 || /overloaded|high demand|unavailable/i.test(err.message);
  if (err.kind === 'rate_limit') {
    if (err.retryAfterS !== undefined) return err.retryAfterS * 1000 <= MAX_RETRY_AFTER_MS;
    return !/quota|billing|per day|daily|exceeded your current/i.test(err.message);
  }
  return false;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiProviderError('aborted', 'Cancelled.'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new AiProviderError('aborted', 'Cancelled.'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Gemini 3 and later take `thinkingConfig.thinkingLevel` (generateContent reference); earlier models answer
 * an error for it, so they are left alone.
 */
function thinkingApplies(provider: AiProvider, model: string): boolean {
  return provider.style === 'gemini' && /^gemini-(?:3|[4-9])/.test(model);
}

/** `low` was accepted (HTTP 200) by every listed 3.x flash and flash-lite model when measured on 2026-11-02. */
export function thinkingLevelFor(_model: string): string {
  return 'low';
}

interface Attempt {
  /** True once any answer text arrived: from then on a failure is not retried. */
  gotText: boolean;
  trace: AttemptTrace | null;
}

/** A stall worth one try with the fast model: no first byte in time, or still overloaded after the retries. */
function fallbackReason(err: AiProviderError): FallbackInfo['reason'] | null {
  if (err.kind === 'timeout' && err.phase === 'first') return 'no-first-byte';
  if (err.kind === 'server' && isTransient(err)) return 'overloaded';
  return null;
}

/**
 * Send the prompt and return the model's text. Resolves only with non-empty text; every other outcome
 * throws an AiProviderError whose message is safe to show (the key is scrubbed from it) and whose
 * `diagnostics` hold the timeline of every request made.
 *
 * The answer is streamed (unless `stream: false`). `idleTimeoutMs` bounds silence (any byte, keep-alive
 * comments included, resets it); `totalTimeoutMs` bounds one whole attempt. A 503 / overload or transient
 * 429 that arrives before any answer text is retried with exponential backoff and jitter. With
 * `fallbackModel`, a stall (see fallbackReason) is tried once more with that model, never in a loop.
 */
export async function callProvider(opts: CallOptions): Promise<string> {
  const { provider, apiKey } = opts;
  if (!apiKey.trim()) throw new AiProviderError('auth', say('ai.provider.enterKey'));
  const model = normalizeModel(provider, opts.model);
  const chain: string[] = [];
  for (const m of opts.fallbackModels ?? []) {
    const id = normalizeModel(provider, m);
    if (id !== model && !chain.includes(id) && chain.length < MAX_FALLBACK_HOPS) chain.push(id);
  }
  const diag: CallDiagnostics = opts.diagnostics ?? { stage: opts.stage ?? 'request', attempts: [] };
  const finish = (failed: boolean): void => {
    if (failed || diag.attempts.length > 1) {
      debugDiagnostics(diag);
      diagnosticsSink?.(diag);
    }
  };
  try {
    const text = await runWithRetries(opts, model, diag);
    finish(false);
    return text;
  } catch (err) {
    if (!(err instanceof AiProviderError)) throw err;
    let last: AiProviderError = err;
    let from = model;
    for (const next of chain) {
      const reason = fallbackReason(last);
      if (!reason || opts.signal?.aborted) break;
      opts.onFallback?.({ from, to: next, reason });
      from = next;
      try {
        const text = await runWithRetries({ ...opts, retryDelaysMs: [] }, next, diag);
        finish(false);
        return text;
      } catch (err2) {
        if (!(err2 instanceof AiProviderError)) throw err2;
        last = err2;
      }
    }
    last.diagnostics = diag;
    finish(last.kind !== 'aborted');
    throw last;
  }
}

async function runWithRetries(opts: CallOptions, model: string, diag: CallDiagnostics): Promise<string> {
  const { provider, apiKey, signal, fetchImpl = fetch } = opts;
  const stream = opts.stream ?? true;
  // The URL is built from the registry origin plus an encoded model: it cannot leave the provider's host.
  const url = providerUrl(provider, model, stream);
  const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
  const random = opts.random ?? Math.random;
  let thinking = thinkingApplies(provider, model);
  let retried = 0;
  let droppedThinking = false;
  let responseSchema = opts.responseSchema;

  for (;;) {
    if (signal?.aborted) throw new AiProviderError('aborted', 'Cancelled.');
    const attempt: Attempt = { gotText: false, trace: null };
    try {
      const text = await attemptOnce({ ...opts, apiKey, model, url, fetchImpl, thinking, stream, diag, responseSchema }, attempt);
      if (attempt.trace) attempt.trace.outcome = 'ok';
      return text;
    } catch (err) {
      if (!(err instanceof AiProviderError)) throw err;
      const t = attempt.trace;
      if (t) {
        t.outcome = err.kind;
        t.timeoutPhase = err.phase ?? null;
        t.errorCode = err.code ?? (err.status !== undefined ? String(err.status) : null);
        t.errorMessage = err.kind === 'aborted' ? null : err.message;
        if (t.status === null && err.status !== undefined) t.status = err.status;
      }
      if (signal?.aborted) throw new AiProviderError('aborted', 'Cancelled.');
      // A wrong thinking field is a 400 that names it: ask once more without it.
      if (thinking && !droppedThinking && err.status === 400 && /thinking/i.test(err.message)) {
        thinking = false;
        droppedThinking = true;
        continue;
      }
      // A model that refuses the structured-output request is a 400 that names it: ask once more with plain JSON
      // (the answer is validated against the schema either way).
      if (responseSchema && err.status === 400 && /schema|response_format|structured/i.test(err.message)) {
        responseSchema = undefined;
        continue;
      }
      if (attempt.gotText || !isTransient(err) || retried >= delays.length) throw err;
      const base = delays[retried]!;
      const delayMs =
        err.retryAfterS !== undefined ? Math.min(MAX_RETRY_AFTER_MS, Math.max(err.retryAfterS * 1000, 1000)) : Math.round(base * (0.75 + random() * 0.5));
      retried += 1;
      opts.onRetry?.({ retry: retried, of: delays.length, delayMs, error: err });
      await sleep(delayMs, signal);
    }
  }
}

async function attemptOnce(
  o: CallOptions & { apiKey: string; model: string; url: string; fetchImpl: typeof fetch; thinking: boolean; stream: boolean; diag: CallDiagnostics },
  attempt: Attempt,
): Promise<string> {
  const { provider, apiKey, model, url, fetchImpl, signal } = o;
  const idleMs = o.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const firstMs = o.firstByteTimeoutMs ?? FIRST_BYTE_TIMEOUT_MS;
  const totalMs = o.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const now = o.now ?? Date.now;
  const t0 = now();
  const since = (): number => now() - t0;

  const maxTokens = o.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
  const level = o.thinking ? thinkingLevelFor(model) : null;
  const bodyText = JSON.stringify(
    buildBody(provider, model, o.system, o.user, {
      stream: o.stream,
      thinking: o.thinking,
      thinkingLevel: level ?? undefined,
      maxTokens: maxTokens + (o.thinking ? THINKING_TOKEN_HEADROOM : 0),
      responseSchema: o.responseSchema,
    }),
  );
  const trace = newAttempt({
    stage: o.diag.stage,
    model,
    endpoint: o.stream ? 'stream' : 'non-stream',
    requestChars: bodyText.length,
    maxOutputTokens: maxTokens + (o.thinking ? THINKING_TOKEN_HEADROOM : 0),
    thinkingLevel: level,
    firstByteLimitMs: firstMs,
  });
  o.diag.attempts.push(trace);
  attempt.trace = trace;

  const controller = new AbortController();
  let why: 'first' | 'idle' | 'total' | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  // Until the first byte of the answer the long first-byte limit applies; after it, the silence limit.
  let gotByte = false;
  const touch = (ms: number = gotByte ? idleMs : firstMs): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      why = gotByte ? 'idle' : 'first';
      controller.abort();
    }, ms);
  };
  const totalTimer = setTimeout(() => {
    why = 'total';
    controller.abort();
  }, totalMs);
  const onAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const stopped = (): AiProviderError => {
    let e: AiProviderError;
    if (why === 'first') e = new AiProviderError('timeout', plural('ai.provider.noneFirst', Math.round(firstMs / 1000)));
    else if (why === 'idle') e = new AiProviderError('timeout', plural('ai.provider.noneIdle', Math.round(idleMs / 1000)));
    else if (why === 'total') e = new AiProviderError('timeout', plural('ai.provider.noneTotal', Math.round(totalMs / 60_000)));
    else return new AiProviderError('aborted', 'Cancelled.');
    e.phase = why;
    return e;
  };
  // Rejects when the attempt is stopped, so a stalled read ends even if the stream ignores the signal.
  const whenStopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(stopped()), { once: true });
  });
  whenStopped.catch(() => undefined);

  try {
    touch(firstMs);
    let res: Response;
    try {
      res = await Promise.race([
        fetchImpl(url, {
          method: 'POST',
          headers: headers(provider, apiKey.trim()),
          body: bodyText,
          signal: controller.signal,
          // Nothing of ours goes along: no cookies, no referrer to the provider, no cache.
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          redirect: 'error',
        }),
        whenStopped,
      ]);
    } catch (err) {
      if (err instanceof AiProviderError) throw err;
      if (controller.signal.aborted) throw stopped();
      throw new AiProviderError('network', say('ai.provider.unreachable'));
    }
    trace.headersMs = since();
    trace.status = res.status;
    // Headers alone are not the answer: a stream keeps the first-byte limit until its first chunk arrives.
    const isStream = res.ok && (res.headers.get('content-type') ?? '').includes('text/event-stream');
    if (!isStream) {
      gotByte = true;
      touch();
    }

    if (!res.ok) {
      const body = await Promise.race([readCapped(res, MAX_RESPONSE_CHARS), whenStopped]).catch((err: unknown) => {
        if (err instanceof AiProviderError) throw err;
        if (controller.signal.aborted) throw stopped();
        throw new AiProviderError('network', say('ai.provider.dropped'));
      });
      throw statusError(res, body, apiKey);
    }

    if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      // A provider (or proxy) that answered with one plain JSON document instead of a stream.
      const body = await Promise.race([readCapped(res, MAX_RESPONSE_CHARS), whenStopped]).catch((err: unknown) => {
        if (err instanceof AiProviderError) throw err;
        if (controller.signal.aborted) throw stopped();
        throw new AiProviderError('network', say('ai.provider.dropped'));
      });
      // The body arrives in one piece here: first and last byte are when it was fully read.
      trace.firstByteMs = trace.lastByteMs = since();
      trace.bytes = body.length;
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        throw new AiProviderError('bad_response', say('ai.provider.notJson'));
      }
      if (typeof json === 'object' && json !== null) {
        const u = usageOf(json as Record<string, unknown>);
        trace.outputTokens = u.output;
        trace.thoughtsTokens = u.thoughts;
        const c = (json as { candidates?: Array<{ finishReason?: unknown }> }).candidates?.[0]?.finishReason;
        const ch = (json as { choices?: Array<{ finish_reason?: unknown }> }).choices?.[0]?.finish_reason;
        const fr = typeof c === 'string' ? c : typeof ch === 'string' ? ch : null;
        trace.finishReason = fr;
      }
      return extractText(provider, json, trace.maxOutputTokens);
    }

    if (!res.body) throw new AiProviderError('bad_response', say('ai.provider.noBody'));
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser(MAX_RESPONSE_CHARS);
    const st: StreamState = { text: '', finish: null, done: false, outputTokens: null, thoughtsTokens: null };
    const handle = (events: SseEvent[]): void => {
      const before = st.text.length;
      trace.events += events.length;
      for (const ev of events) {
        applyStreamData(provider, ev.data, st, apiKey);
        if (st.text.length > MAX_RESPONSE_CHARS) throw new AiProviderError('too_large', say('ai.provider.tooLarge'));
        if (st.done) break;
      }
      trace.finishReason = st.finish;
      trace.outputTokens = st.outputTokens;
      trace.thoughtsTokens = st.thoughtsTokens;
      if (st.text.length > before) {
        attempt.gotText = true;
        o.onProgress?.(st.text.length);
      }
    };
    try {
      while (!st.done) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await Promise.race([reader.read(), whenStopped]);
        } catch (err) {
          if (err instanceof AiProviderError) throw err;
          if (controller.signal.aborted) throw stopped();
          throw new AiProviderError('network', say('ai.provider.dropped'));
        }
        if (chunk.done) break;
        gotByte = true;
        touch();
        trace.firstByteMs ??= since();
        trace.lastByteMs = since();
        trace.bytes += chunk.value.byteLength;
        try {
          handle(parser.push(decoder.decode(chunk.value, { stream: true })));
        } catch (err) {
          if (err instanceof SseOverflowError) throw new AiProviderError('too_large', say('ai.provider.tooLarge'));
          throw err;
        }
      }
      if (!st.done) handle(parser.push(decoder.decode()) .concat(parser.finish()));
    } finally {
      void reader.cancel().catch(() => undefined);
    }
    return finishStream(provider, st, trace.maxOutputTokens);
  } finally {
    trace.endedMs = since();
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}
