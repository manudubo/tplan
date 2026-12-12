// What the real model adapters share (item 15 of the 2026-12-12 audit follow-up): the typed provider error, the usage
// counters, the per-call id map and one POST with a timeout and a size cap. Raw fetch, no SDK, no new dependency.
//
// The person's key (BYOK) is handled here and nowhere else, which is why the rules are strict:
//  - it goes only in a request header to the provider's fixed origin (never in a URL, a body, a log or our database);
//  - no text the provider answers is ever kept: an error carries a fixed message, its kind, the HTTP status and at most
//    the provider's status name when that is a bare word (so neither the key nor anything echoed back can ride on it);
//  - a fetch that throws (network, abort) is mapped to a kind and its own message is dropped, for the same reason.

export type ProviderErrorKind =
  | 'auth' // the provider refused the key (401/403, or Gemini's 400 API_KEY_INVALID)
  | 'rate_limit' // 429: the provider's limit or quota on the person's key
  | 'server' // 5xx
  | 'network' // fetch failed
  | 'timeout' // the call or the whole run ran out of time
  | 'model_unavailable' // 404: unknown or retired model
  | 'blocked' // the provider declined to answer (safety, refusal, content filter)
  | 'truncated' // the answer hit the output cap before it was complete
  | 'too_large' // more bytes than we read
  | 'bad_request' // another 4xx: the provider did not accept the request
  | 'bad_response'; // not the shape the provider documents

export const PROVIDER_ERROR_KINDS: readonly ProviderErrorKind[] = [
  'auth',
  'rate_limit',
  'server',
  'network',
  'timeout',
  'model_unavailable',
  'blocked',
  'truncated',
  'too_large',
  'bad_request',
  'bad_response',
];

export class AgentProviderError extends Error {
  constructor(
    public readonly kind: ProviderErrorKind,
    /** HTTP status of the provider's answer, when there was one. */
    public readonly status?: number,
    /** Seconds the provider asked to wait (Retry-After), when it said. */
    public readonly retryAfterS?: number,
    /** The provider's own status name (Google `PERMISSION_DENIED`, OpenAI `invalid_api_key`), only when a bare word. */
    public readonly code?: string,
  ) {
    // A fixed message: nothing the provider wrote and nothing of the request.
    super(`model provider error: ${kind}`);
    this.name = 'AgentProviderError';
  }
}

/** Counters of one run, for the audit row. No text, no key. */
export interface ProviderUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  /** Characters of every request body sent (the size of what the model was shown, in total). */
  requestChars: number;
  /** Characters of every answer read. */
  responseChars: number;
}

export function emptyUsage(): ProviderUsage {
  return { requests: 0, inputTokens: 0, outputTokens: 0, requestChars: 0, responseChars: 0 };
}

export interface AdapterOptions {
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
  /** Most milliseconds for one call (default CALL_TIMEOUT_MS). */
  timeoutMs?: number;
  /** The whole run's deadline: aborting it ends the call in progress as a timeout. */
  signal?: AbortSignal;
  /** Most characters of one answer read (default MAX_RESPONSE_CHARS). */
  maxResponseChars?: number;
  /** Output cap asked of the model per turn, in tokens (default MAX_OUTPUT_TOKENS). */
  maxOutputTokens?: number;
}

/** One model turn of the agent is short (a few tool calls or a short answer). */
export const MAX_OUTPUT_TOKENS = 2_048;
export const CALL_TIMEOUT_MS = 45_000;
export const MAX_RESPONSE_CHARS = 200_000;

const BARE_CODE = /^[A-Za-z_]{1,40}$/;

/** The provider's status name, kept only when it is a bare word (it then cannot hold a key or echoed text). */
export function bareCode(value: unknown): string | undefined {
  return typeof value === 'string' && BARE_CODE.test(value) ? value : undefined;
}

function retryAfterOf(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 3_600) : undefined;
}

/** The kind of a failed HTTP answer. `body` is read to classify only; nothing of it is kept. */
export function kindOfStatus(status: number, body: unknown): ProviderErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 404) return 'model_unavailable';
  if (status === 408) return 'timeout';
  if (status === 413) return 'too_large';
  if (status >= 500) return 'server';
  if (status === 400 && isKeyRefusal(body)) return 'auth';
  return 'bad_request';
}

/** Gemini answers a bad key with 400 INVALID_ARGUMENT and the reason API_KEY_INVALID in error.details. */
function isKeyRefusal(body: unknown): boolean {
  const details = (body as { error?: { details?: unknown } } | null)?.error?.details;
  return Array.isArray(details) && details.some((d) => (d as { reason?: unknown } | null)?.reason === 'API_KEY_INVALID');
}

function statusNameOf(body: unknown): string | undefined {
  const err = (body as { error?: { status?: unknown; code?: unknown; type?: unknown } } | null)?.error;
  return bareCode(err?.status) ?? bareCode(err?.code) ?? bareCode(err?.type);
}

/**
 * POST a JSON body and return the parsed JSON answer. Throws AgentProviderError, never anything else, so the caller can
 * neither leak a fetch error's message nor the provider's text.
 */
export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts: AdapterOptions,
  usage: ProviderUsage,
): Promise<unknown> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS;
  const maxChars = opts.maxResponseChars ?? MAX_RESPONSE_CHARS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => {
    timedOut = true;
    controller.abort();
  };
  if (opts.signal?.aborted) onOuterAbort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });

  const payload = JSON.stringify(body);
  usage.requests += 1;
  usage.requestChars += payload.length;
  try {
    let res: Response;
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body: payload, signal: controller.signal, redirect: 'error' });
    } catch {
      throw new AgentProviderError(timedOut ? 'timeout' : 'network');
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxChars * 4) throw new AgentProviderError('too_large', res.status);
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new AgentProviderError(timedOut ? 'timeout' : 'network', res.status);
    }
    usage.responseChars += text.length;
    if (text.length > maxChars) throw new AgentProviderError('too_large', res.status);
    let json: unknown = null;
    try {
      json = text === '' ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new AgentProviderError(kindOfStatus(res.status, json), res.status, retryAfterOf(res), statusNameOf(json));
    }
    if (json === null || typeof json !== 'object') throw new AgentProviderError('bad_response', res.status);
    return json;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Tool call ids as the loop sees them, and the provider's own id (and opaque data such as Gemini's thought signature)
 * to send back. A provider id that is not a short plain token is replaced by one of ours, so the loop's 64-character
 * id rule never fails a run and no provider text lands in the audit row.
 */
export class CallIds {
  private next = 0;
  private readonly byLocal = new Map<string, { providerId: string | null; signature?: string }>();

  register(providerId: unknown, signature?: unknown): string {
    const pid = typeof providerId === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(providerId) ? providerId : null;
    let local = pid ?? `call_${this.next}`;
    if (this.byLocal.has(local)) local = `call_${this.next}`;
    this.next += 1;
    this.byLocal.set(local, {
      providerId: typeof providerId === 'string' && providerId.length > 0 && providerId.length <= 256 ? providerId : null,
      ...(typeof signature === 'string' && signature.length <= 100_000 ? { signature } : {}),
    });
    return local;
  }

  providerId(local: string): string | null {
    return this.byLocal.get(local)?.providerId ?? null;
  }

  signature(local: string): string | undefined {
    return this.byLocal.get(local)?.signature;
  }
}

/** Arguments a provider sent as a JSON string: parsed, or kept as the string so the loop answers `invalid_input`. */
export function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** A count from a provider's usage block, or 0. */
export function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}
