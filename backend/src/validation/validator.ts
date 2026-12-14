import { zValidator as baseZValidator } from '@hono/zod-validator';
import type { ValidationTargets } from 'hono';
import type { ZodSchema } from 'zod';
import { setValidationIssues, toLoggedIssues } from '../middleware/request-context';
import { fromZodIssue, type ApiIssue } from './issues';
import { problem } from '../http/problem';

/** The legacy members of a validation 422; the answer is a problem (http/problem.ts) carrying them. */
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
  refusal: ValidationRefusal = UNPROCESSABLE,
) {
  return baseZValidator(target, schema, (result, c) => {
    if (!result.success) {
      const issues: ValidationErrorResponse['issues'] = result.error.issues.map(fromZodIssue);
      setValidationIssues(c, toLoggedIssues(result.error.issues));
      return problem(c, refusal.status, refusal.code, { error: refusal.error, extensions: { issues } });
    }
  });
}

/** How a failed validation is answered: status, code and the legacy `error`. */
export interface ValidationRefusal {
  status: 400 | 422;
  code: string;
  error: string;
}

const UNPROCESSABLE: ValidationRefusal = { status: 422, code: 'validation_error', error: 'Validation failed' };

/**
 * The one-time code endpoints keep the 400 they always answered for a malformed code (it was the library's default
 * validator): a code that is not six digits is a wrong code to the screens (api/authFlows.ts reads `invalid_code`).
 */
export const MALFORMED_CODE: ValidationRefusal = { status: 400, code: 'invalid_code', error: 'invalid_code' };
