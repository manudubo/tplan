import type { ZodIssue } from 'zod';

/**
 * FP-15: one field problem of a 422, in a shape a client can translate without reading English.
 *
 * - `path`: the field, dot-joined ("name", "destinations.0.start_date"), as before.
 * - `code`: what is wrong, stable. zod's own code for its checks (`too_small`, `too_big`, `invalid_string`,
 *   `invalid_type`, `invalid_date`, `invalid_enum_value`, ...), or one of `RULE_CODES` for this API's own rules.
 * - `params`: the numbers and names the text needs (`minimum`, `maximum`, `start`, `end`, ...), never user data.
 * - `message`: the English sentence, kept for clients and logs that already read it. Not for display: its wording
 *   can change with zod or with this API (zod 4 changed every default message).
 *
 * The codes and their params are pinned by contracts/validation-issues.json, which both halves test.
 */
export type IssueParamValue = string | number | boolean | string[];
export type IssueParams = Record<string, IssueParamValue>;

export interface ApiIssue {
  path: string;
  code: string;
  params?: IssueParams;
  message: string;
}

/** Codes of this API's own rules (custom zod refinements and route checks). */
export const RULE_CODES = [
  'year_min', // a date in year 0000
  'date_order', // params.start / params.end: the end is before the start
  'url_scheme', // a link that is not http(s)
  'empty_patch', // a PATCH with nothing to change
  'coordinate_format', // params.axis
  'coordinate_range', // params.axis, params.minimum, params.maximum
  'invalid_date', // a local date-time whose date does not exist
  'price_pair', // amount and currency must come together
  'same_stop', // a leg from a stop to itself
  'stop_not_in_trip', // a leg to a stop of another trip
  'same_day', // a move to the day the place is already on
  'preferences', // preferences too deep, too big or with NUL
  'unknown_currency', // a well-formed code that is not supported
  'base_currency_missing', // a rate or foreign expense before the main currency is chosen
  'base_currency_rate', // a rate for the main currency itself
  'too_many_rates', // params.maximum
  'too_many_expenses', // params.maximum
  'transit_not_in_trip', // an expense linked to a leg of another trip
  'before_trip', // a stop or day before the trip starts
  'after_trip', // a stop or day after the trip ends
  'before_destination', // a day before its stop starts
  'after_destination', // a day after its stop ends
  'duplicate_date', // two days of one stop on the same date
  'overlap', // two dated stops overlap
  'too_many_days', // params.maximum
  'too_many_activities', // params.maximum
  'date_conflict', // a database date-coherence rule (BIZ-07)
] as const;
export type RuleCode = (typeof RULE_CODES)[number];

/** The `params` of a custom zod issue that names its rule: `{ params: rule('date_order', { ... }) }`. */
export function rule(code: RuleCode, params: IssueParams = {}): IssueParams {
  return { ...params, code };
}

const isValue = (v: unknown): v is IssueParamValue =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || (Array.isArray(v) && v.every((x) => typeof x === 'string'));

/** Only plain, JSON-safe values: a bigint limit becomes a number, anything else is dropped. */
function clean(params: Record<string, unknown>): IssueParams | undefined {
  const out: IssueParams = {};
  for (const [k, v] of Object.entries(params)) {
    const value = typeof v === 'bigint' ? Number(v) : v;
    if (value !== undefined && isValue(value)) out[k] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function zodParams(issue: ZodIssue): Record<string, unknown> {
  switch (issue.code) {
    case 'too_small':
      return { minimum: issue.minimum, inclusive: issue.inclusive, exact: issue.exact ?? false, type: issue.type };
    case 'too_big':
      return { maximum: issue.maximum, inclusive: issue.inclusive, exact: issue.exact ?? false, type: issue.type };
    case 'invalid_string':
      return { validation: typeof issue.validation === 'string' ? issue.validation : Object.keys(issue.validation)[0] ?? 'format' };
    case 'invalid_type':
      return { expected: issue.expected, received: issue.received };
    case 'invalid_enum_value':
      return { options: issue.options.map(String) };
    case 'unrecognized_keys':
      return { keys: issue.keys };
    case 'not_multiple_of':
      return { multipleOf: issue.multipleOf };
    default:
      return {};
  }
}

/** A zod issue as the API sends it. A custom issue carries its rule in `params.code` (see `rule`). */
export function fromZodIssue(issue: ZodIssue): ApiIssue {
  const path = issue.path.join('.');
  if (issue.code === 'custom') {
    const { code, ...rest } = (issue.params ?? {}) as Record<string, unknown>;
    const params = clean(rest);
    return { path, code: typeof code === 'string' ? code : 'custom', ...(params ? { params } : {}), message: issue.message };
  }
  const params = clean(zodParams(issue));
  return { path, code: issue.code, ...(params ? { params } : {}), message: issue.message };
}

/** An issue raised by a route (not by a schema). */
export function apiIssue(path: string, code: RuleCode, message: string, params?: IssueParams): ApiIssue {
  return { path, code, ...(params ? { params } : {}), message };
}
