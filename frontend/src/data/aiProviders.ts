/**
 * AI providers the "Plan with AI" dialog can call straight from the browser with the user's own key
 * (docs/design/AI-ITINERARY-BYOK.md, design A). The single source of truth for the adapters, the
 * provider picker and the CSP connect-src (build/cspPlugin.ts imports this file), so the dialog can
 * never offer a host the policy blocks and the policy never allows a host the dialog does not use.
 *
 * Must stay free of path aliases and DOM imports: the CSP plugin loads it in Node while Vite's
 * config is being resolved.
 *
 * Every origin below answered a CORS preflight (OPTIONS with the Origin of a foreign page and the
 * request headers the adapter sends) with an Access-Control-Allow-Origin that admits it, checked on
 * 2026-10-27 with curl. That is the only thing verified: a real generation with a real key was not
 * made (see docs/design/AI-BYOK-IMPLEMENTATION.md).
 */

export type AiProviderId = 'gemini' | 'openai' | 'openrouter';

/** Wire format of the provider: Google's generateContent, or the OpenAI chat-completions shape. */
export type AiApiStyle = 'gemini' | 'openai-chat';

export interface AiProvider {
  id: AiProviderId;
  label: string;
  style: AiApiStyle;
  /** Bare origin, https only: exactly what is allowed in connect-src. */
  origin: string;
  /** Path appended to the origin. `{model}` is replaced by the (encoded) model id. */
  path: string;
  /** Same, for the streamed answer (SSE). Gemini has its own method plus `alt=sse`; the chat APIs use `stream: true` on `path`. */
  streamPath: string;
  /** Ask for JSON output natively (response_format / responseMimeType). OpenRouter models differ, so it is left out there. */
  jsonMode: boolean;
  /**
   * How a stage that has a JSON Schema (the planner's trip and stop days, audit 2026-12-12 AI-07) asks for structured
   * output, i.e. decoding constrained to that schema:
   *  - 'gemini': generationConfig.responseMimeType 'application/json' plus responseJsonSchema (Gemini API
   *    "Structured outputs" guide and GenerationConfig reference, checked 2026-12-12);
   *  - 'openai-strict': response_format { type: 'json_schema', json_schema: { name, strict: true, schema } } (OpenAI
   *    "Structured model outputs" guide, Chat Completions, checked 2026-12-12);
   *  - 'none': the plain request (jsonMode above). OpenRouter fails the request when the routed model lacks
   *    structured outputs, and its docs do not say whether openrouter/auto honours it, so it is not sent there.
   */
  structuredOutput: 'gemini' | 'openai-strict' | 'none';
  /** Name of the output-length cap in the request body (OpenAI renamed it; Gemini nests it in generationConfig). */
  maxTokensParam: 'maxOutputTokens' | 'max_completion_tokens' | 'max_tokens';
  /** Path of the provider's model list (GET, same origin and key header as generation). */
  modelsPath: string;
  /** Send `temperature`. Newer OpenAI models only accept their default, so it is left out there. */
  sendTemperature: boolean;
  /** Model asked for when the user does not type one. Model ids churn: the field stays editable. */
  defaultModel: string;
  /**
   * Light, quick model for the short stages (questions, route, route adjustment) and the default for the
   * details when the person picks none: a "lite"/"mini" tier that does not spend long thinking before its
   * first token. Ids are from the providers' model pages (docs/design/AI-BYOK-IMPLEMENTATION.md).
   */
  fastModel: string;
  /**
   * Models in the order they are tried: the stage default first, then the backups used when a request
   * gets no first byte or stays overloaded (at most 2 hops). Measured 2026-11-02 (docs/design/AI-BYOK-IMPLEMENTATION.md).
   */
  modelPreference: readonly string[];
  /** Where the person gets a key (the provider's own page; shown as a link, never fetched). */
  keyPageUrl: string;
  /** One sentence about cost, honest about what is not known. */
  costNote: string;
}

export const AI_PROVIDERS: readonly AiProvider[] = [
  {
    id: 'gemini',
    label: 'Google AI Studio (Gemini)',
    style: 'gemini',
    origin: 'https://generativelanguage.googleapis.com',
    path: '/v1beta/models/{model}:generateContent',
    streamPath: '/v1beta/models/{model}:streamGenerateContent?alt=sse',
    modelsPath: '/v1beta/models?pageSize=1000',
    jsonMode: true,
    structuredOutput: 'gemini',
    sendTemperature: true,
    maxTokensParam: 'maxOutputTokens',
    defaultModel: 'gemini-3.6-flash',
    fastModel: 'gemini-3.6-flash',
    modelPreference: ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
    keyPageUrl: 'https://aistudio.google.com/apikey',
    costNote: 'Google sets the limits and any charges for your key; free-tier limits vary by model and change.',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    style: 'openai-chat',
    origin: 'https://api.openai.com',
    path: '/v1/chat/completions',
    streamPath: '/v1/chat/completions',
    modelsPath: '/v1/models',
    jsonMode: true,
    structuredOutput: 'openai-strict',
    sendTemperature: false,
    maxTokensParam: 'max_completion_tokens',
    defaultModel: 'gpt-6-luna',
    fastModel: 'gpt-6-luna',
    modelPreference: ['gpt-6-luna'],
    keyPageUrl: 'https://platform.openai.com/api-keys',
    costNote: 'Calls are billed to your OpenAI account.',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    style: 'openai-chat',
    origin: 'https://openrouter.ai',
    path: '/api/v1/chat/completions',
    streamPath: '/api/v1/chat/completions',
    modelsPath: '/api/v1/models',
    jsonMode: false,
    structuredOutput: 'none',
    sendTemperature: true,
    maxTokensParam: 'max_tokens',
    defaultModel: 'openrouter/auto',
    fastModel: 'openrouter/auto',
    modelPreference: ['openrouter/auto'],
    keyPageUrl: 'https://openrouter.ai/keys',
    costNote: 'OpenRouter bills your account; some models there are free, which depends on OpenRouter and changes.',
  },
];

export function providerById(id: string): AiProvider | undefined {
  return AI_PROVIDERS.find((p) => p.id === id);
}

/** CSP connect-src sources for the providers: the exact origins above, nothing broader. */
export function aiProviderCspSources(providers: readonly AiProvider[] = AI_PROVIDERS): string[] {
  return providers.map((p) => p.origin);
}

/** Full request URL for a provider and model (the model is path-encoded). */
export function providerUrl(provider: AiProvider, model: string, stream = false): string {
  return provider.origin + (stream ? provider.streamPath : provider.path).replace('{model}', encodeURIComponent(model));
}
