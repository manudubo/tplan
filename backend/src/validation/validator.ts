import { zValidator as baseZValidator } from '@hono/zod-validator';
import type { ValidationTargets } from 'hono';
import type { ZodSchema } from 'zod';
import { setValidationIssues, toLoggedIssues } from '../middleware/request-context';
import { fromZodIssue, type ApiIssue } from './issues';

/** Body returned when a request fails schema validation. */
export interface ValidationErrorResponse {
  success: false;
  error: 'Validation failed';
  code: 'validation_error';
  /** Each with a stable `code` and its `params` to translate; `message` is English, kept for older clients (FP-15). */
  issues: ApiIssue[];
}

/**
 * Drop-in replacement for `@hono/zod-validator`'s `zValidator` that answers
 * validation failures with 422 Unprocessable Entity (the request is
 * well-formed JSON but semantically invalid — e.g. start after end, lat out
 * of range, or an empty PATCH) instead of the library's default 400, plus a
 * flat `issues` list a form can map onto its fields and translate by `code`.
 */
export function zValidator<T extends ZodSchema, Target extends keyof ValidationTargets>(
  target: Target,
  schema: T,
) {
  return baseZValidator(target, schema, (result, c) => {
    if (!result.success) {
      const body: ValidationErrorResponse = {
        success: false,
        error: 'Validation failed',
        code: 'validation_error',
        issues: result.error.issues.map(fromZodIssue),
      };
      setValidationIssues(c, toLoggedIssues(result.error.issues));
      return c.json(body, 422);
    }
  });
}
