/**
 * FP-15: the one place that turns an API 422 into words, in the app's language.
 *
 * The API answers a rejected body with `issues: [{ path, code, params, message }]` (backend/src/validation/issues.ts,
 * contract in contracts/validation-issues.json). Text is chosen here by `code` and `params`; the English `message` is
 * never shown and never parsed, so a zod upgrade or a reworded server message cannot change what the user reads, and a
 * Spanish page never shows "String must contain at least 1 character(s)". An issue with no code (an older backend)
 * reads as the generic text.
 *
 * Callers keep only what differs between them: which fields a form has (`fieldErrorsFromIssues`) and the sentences
 * around the details for each status (`saveErrorText`).
 */
import '@/i18n/areas/trips';
import { t, type MessageKey } from '@/i18n';

/** One field problem of a 422, as the API sends it. Everything is optional: the body is not trusted. */
export interface ServerIssue {
  path: string;
  code?: string;
  params?: Record<string, unknown>;
  message?: string;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Texts for the API's own rules (RULE_CODES in backend/src/validation/issues.ts), without params. */
const RULE_TEXT: Record<string, MessageKey> = {
  year_min: 'validation.year',
  date_order: 'issue.dateOrder',
  url_scheme: 'validation.coverScheme',
  empty_patch: 'issue.emptyPatch',
  coordinate_format: 'issue.coordinate',
  coordinate_range: 'issue.coordinate',
  invalid_date: 'issue.date',
  price_pair: 'issue.pricePair',
  same_stop: 'issue.sameStop',
  stop_not_in_trip: 'issue.stopNotInTrip',
  same_day: 'issue.sameDay',
  preferences: 'issue.preferences',
  unknown_currency: 'issue.unknownCurrency',
  base_currency_missing: 'issue.baseMissing',
  base_currency_rate: 'issue.baseRate',
  transit_not_in_trip: 'issue.transitNotInTrip',
  before_trip: 'issue.beforeTrip',
  after_trip: 'issue.afterTrip',
  before_destination: 'issue.beforeDestination',
  after_destination: 'issue.afterDestination',
  duplicate_date: 'issue.duplicateDate',
  overlap: 'issue.overlap',
  date_conflict: 'issue.dateConflict',
};

/** Rules whose text names a limit (`params.maximum`). */
const LIMIT_TEXT: Record<string, MessageKey> = {
  too_many_rates: 'issue.tooManyRates',
  too_many_expenses: 'issue.tooManyExpenses',
  too_many_days: 'issue.tooManyDays',
  too_many_activities: 'issue.tooManyActivities',
};

function sizeText(issue: ServerIssue, small: boolean): string {
  const p = issue.params ?? {};
  const limit = num(small ? p['minimum'] : p['maximum']);
  if (limit === null) return t('issue.generic');
  if (p['type'] === 'string') {
    if (small) return limit <= 1 ? t('issue.required') : t('issue.tooShort', { min: limit });
    return t('issue.tooLong', { max: limit });
  }
  if (p['type'] === 'array' || p['type'] === 'set') return small ? t('issue.tooFew', { min: limit }) : t('issue.tooMany', { max: limit });
  if (p['type'] === 'number' || p['type'] === 'bigint') {
    return small ? t('issue.numberTooSmall', { min: limit }) : t('issue.numberTooBig', { max: limit });
  }
  return t('issue.generic');
}

function stringText(issue: ServerIssue): string {
  switch (issue.params?.['validation']) {
    case 'date': return t('issue.date');
    case 'datetime': return t('issue.dateTime');
    case 'url': return t('issue.url');
    case 'email': return t('issue.email');
    default: return t('issue.format');
  }
}

/** The text of one issue, in the app's language, from its code and params. */
export function issueText(issue: ServerIssue): string {
  const code = typeof issue.code === 'string' ? issue.code : '';
  const rule = RULE_TEXT[code];
  if (rule) return t(rule);
  const limitKey = LIMIT_TEXT[code];
  if (limitKey) {
    const max = num(issue.params?.['maximum']);
    return max === null ? t('issue.generic') : t(limitKey, { max });
  }
  switch (code) {
    case 'too_small': return sizeText(issue, true);
    case 'too_big': return sizeText(issue, false);
    case 'invalid_string': return stringText(issue);
    case 'invalid_date': return t('issue.date');
    case 'invalid_type': return issue.params?.['received'] === 'undefined' ? t('issue.required') : t('issue.type');
    case 'invalid_enum_value':
    case 'invalid_literal': return t('issue.choice');
    case 'unrecognized_keys': return t('issue.unknownField');
    default: return t('issue.generic');
  }
}

/** The issues of an error (a thrown ApiError or a mocked `{ status, issues }`), only the well-formed ones. */
export function issuesOf(err: unknown): ServerIssue[] {
  const list = (err as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(list)) return [];
  return list.filter((i): i is ServerIssue => !!i && typeof i === 'object' && typeof (i as ServerIssue).path === 'string');
}

/** "A; B" from the issues' texts, each once, without their final stops (the sentence around them adds its own). */
export function issuesSummary(issues: readonly ServerIssue[], limit = 3): string {
  // An issue without a code (an older backend) adds nothing: the screen's plain sentence says it better.
  const coded = issues.filter((i) => typeof i.code === 'string' && i.code.length > 0);
  const texts = [...new Set(coded.map((i) => issueText(i).replace(/[.]$/, '')))];
  return texts.slice(0, limit).join('; ');
}

/**
 * Field errors for a form: each issue whose path is one of `fields` goes to that field, first issue wins. `special`
 * lets a form word one code its own way ("Give your trip a name."); otherwise the issue's own text is used.
 */
export function fieldErrorsFromIssues<F extends string>(
  issues: readonly ServerIssue[] | undefined,
  fields: Readonly<Record<string, F>>,
  special?: (field: F, issue: ServerIssue) => string | null,
): Partial<Record<F, string>> {
  const out: Partial<Record<F, string>> = {};
  for (const issue of issues ?? []) {
    const field = Object.prototype.hasOwnProperty.call(fields, issue.path) ? fields[issue.path] : undefined;
    if (!field || out[field]) continue;
    out[field] = special?.(field, issue) ?? issueText(issue);
  }
  return out;
}

const QUOTA_TEXT: Record<string, MessageKey> = {
  destinations: 'tripQuota.destinations',
  days: 'tripQuota.days',
  activities: 'tripQuota.activities',
  bank_places: 'tripQuota.bankPlaces', // the place bank (0039)
};

/**
 * SV-03: the text of a 422 `trip_quota_exceeded` (the trip holds as many stops, days or places as it can), or null for any
 * other error. Duck-typed: ApiError carries `quota`, a mocked client may put `resource` and `maximum` on the error itself.
 * It is not a field problem (its `issues` is empty) and trying again cannot help, so it has its own sentence everywhere a
 * trip, a stop, a day or a place is created.
 */
export function quotaText(err: unknown): string | null {
  const e = err as { status?: unknown; code?: unknown; quota?: { resource?: unknown; maximum?: unknown } | null; resource?: unknown; maximum?: unknown } | null;
  if (e?.status !== 422 || e.code !== 'trip_quota_exceeded') return null;
  const resource = e.quota?.resource ?? e.resource;
  const max = num(e.quota?.maximum ?? e.maximum);
  const key = typeof resource === 'string' && Object.prototype.hasOwnProperty.call(QUOTA_TEXT, resource) ? QUOTA_TEXT[resource] : undefined;
  return key && max !== null ? t(key, { max }) : t('tripQuota.generic');
}

/** The sentences one screen puts around a failed save; only `other` is required. */
export interface SaveErrorTexts {
  /** 422 with issues: the sentence around their summary. Without it, `invalidPlain` (or `other`) is used. */
  invalid?: (details: string) => string;
  /** 422 with nothing readable. */
  invalidPlain?: string;
  /** Other HTTP statuses with their own sentence (404, 413, 429...). */
  status?: Partial<Record<number, string>>;
  /** The request never reached the server (fetch threw a TypeError). */
  network?: string;
  /** Anything else. */
  other: string;
}

/**
 * The text for a failed save, for any screen: duck-typed on `status` and `issues`, so it works with ApiError and with
 * a mocked client. Replaces describeSaveError (AI planner), saveErrorMessage (editor), serverMessage (budget) and the
 * message parsing of mapServerIssues (FP-15).
 */
export function saveErrorText(err: unknown, texts: SaveErrorTexts, limit = 3): string {
  const status = (err as { status?: unknown } | null)?.status;
  const quota = quotaText(err);
  if (quota) return quota;
  if (status === 422) {
    const summary = issuesSummary(issuesOf(err), limit);
    if (summary && texts.invalid) return texts.invalid(summary);
    return texts.invalidPlain ?? texts.other;
  }
  if (typeof status === 'number' && texts.status?.[status]) return texts.status[status]!;
  if (err instanceof TypeError && texts.network) return texts.network;
  return texts.other;
}
