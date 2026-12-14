// The real model adapters of the planner agent, behind one factory. The providers are the ones the browser's BYOK
// planner offers (frontend/src/data/aiProviders.ts), with the same default models, so a person uses the key they
// already have. The key is the person's, sent with each request and never stored (docs/design/agente-planner.md).
import type { ModelProvider } from '../provider';
import { geminiProvider } from './gemini';
import type { AdapterOptions } from './http';
import { chatProvider, OPENAI_TARGET, OPENROUTER_TARGET } from './openai-chat';

export { AgentProviderError, PROVIDER_ERROR_KINDS, type ProviderErrorKind, type ProviderUsage } from './http';

export const AGENT_PROVIDER_IDS = ['gemini', 'openai', 'openrouter'] as const;
export type AgentProviderId = (typeof AGENT_PROVIDER_IDS)[number];

/** Same defaults as the browser planner (frontend/src/data/aiProviders.ts defaultModel). */
export const DEFAULT_MODELS: Record<AgentProviderId, string> = {
  gemini: 'gemini-3.6-flash',
  openai: 'gpt-6-luna',
  openrouter: 'openrouter/auto',
};

/** Model ids are path-adjacent: letters, digits and . _ : / - only, at most 100 characters (as the browser planner). */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

export function isValidModelId(model: string): boolean {
  return MODEL_ID.test(model) && !model.includes('..') && !model.includes('//');
}

/** A key is one header value: printable ASCII without spaces, 8 to 512 characters. Its content is not checked further. */
export const API_KEY = /^[\x21-\x7e]{8,512}$/;

/**
 * A model field that holds the key (pasted in the wrong box) would put the key in the audit row and the provider's
 * URL. Refused before anything is sent.
 */
export function modelHoldsKey(model: string, apiKey: string): boolean {
  if (model.includes(apiKey)) return true;
  return model.length >= 16 && apiKey.includes(model);
}

export function createProvider(id: AgentProviderId, opts: AdapterOptions): ModelProvider {
  if (id === 'gemini') return geminiProvider(opts);
  if (id === 'openai') return chatProvider(OPENAI_TARGET, opts);
  return chatProvider(OPENROUTER_TARGET, opts);
}
