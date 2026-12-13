// The request body of POST /api/agent/trips/:tripId/runs (routes/agent.ts), also the OpenAPI document's (registry.ts).
import { z } from 'zod';
import { MAX_REQUEST_CHARS } from './loop';
import { AGENT_PROVIDER_IDS, MODEL_ID } from './providers';

export const AgentRunRequestSchema = z
  .object({
    /** One of the providers the browser planner offers; the key in X-AI-Key must be for it. */
    provider: z.enum(AGENT_PROVIDER_IDS),
    /** Empty or missing: the provider's default (the same as the browser planner's). */
    model: z
      .string()
      .trim()
      .max(100)
      .refine((m) => m === '' || (MODEL_ID.test(m) && !m.includes('..') && !m.includes('//')), 'not a model id')
      .optional(),
    /** What the person asks for, in their words. */
    request: z.string().trim().min(1).max(MAX_REQUEST_CHARS),
  })
  .strict();
export type AgentRunRequest = z.infer<typeof AgentRunRequestSchema>;
