/**
 * Technical details of provider calls: what was asked of which model and what came back when, so a
 * "the provider stopped answering" can be told apart as a slow model, a silent stream or a bug.
 *
 * What is recorded is only numbers and short codes: the stage, the model id, the endpoint kind, the
 * size of the request in characters, a timeline in seconds, the HTTP status, byte and event counts, the
 * finish reason and the provider's own error code and message (scrubbed of the key, clipped). Never the
 * key, never the prompt or any text of the answer. The text form is plain, for a "Copy details" button.
 */

import { formatNumber, t } from '@/i18n';

export type EndpointKind = 'stream' | 'non-stream';

/** One request to a provider, with its timeline. Times are milliseconds since the request was sent; null = never happened. */
export interface AttemptTrace {
  /** 'questions', 'route', 'route adjustment', 'stop 2 chunk 1', 'connection test'... */
  stage: string;
  model: string;
  endpoint: EndpointKind;
  /** Length of the request body in characters (the prompt is counted, never stored). */
  requestChars: number;
  maxOutputTokens: number;
  /** thinkingLevel sent, or null when no thinking field was sent. */
  thinkingLevel: string | null;
  /** Wait allowed for the first byte, in milliseconds. */
  firstByteLimitMs: number;
  headersMs: number | null;
  firstByteMs: number | null;
  lastByteMs: number | null;
  endedMs: number | null;
  status: number | null;
  bytes: number;
  events: number;
  finishReason: string | null;
  /** Tokens the provider reported (Gemini usageMetadata), when it did. */
  outputTokens: number | null;
  thoughtsTokens: number | null;
  /** 'ok', or the error kind ('timeout', 'server', ...). */
  outcome: string;
  /** For a timeout: which wait ran out. */
  timeoutPhase: 'first' | 'idle' | 'total' | null;
  errorCode: string | null;
  errorMessage: string | null;
}

/** Everything recorded for one logical call: one attempt, or two when the fast model was tried after a stall. */
export interface CallDiagnostics {
  stage: string;
  attempts: AttemptTrace[];
  /**
   * A failure that was not a provider answer (a bug in this page, an object it could not handle): the model and the
   * error's name and message, already scrubbed of the key and clipped by the caller. No attempt is recorded then.
   */
  pageError?: { model: string; name: string; message: string };
}

export function newAttempt(init: Pick<AttemptTrace, 'stage' | 'model' | 'endpoint' | 'requestChars' | 'maxOutputTokens' | 'thinkingLevel' | 'firstByteLimitMs'>): AttemptTrace {
  return {
    ...init,
    headersMs: null,
    firstByteMs: null,
    lastByteMs: null,
    endedMs: null,
    status: null,
    bytes: 0,
    events: 0,
    finishReason: null,
    outputTokens: null,
    thoughtsTokens: null,
    outcome: 'pending',
    timeoutPhase: null,
    errorCode: null,
    errorMessage: null,
  };
}

const secs = (ms: number | null): string => (ms === null ? t('ai.tech.never') : t('ai.tech.seconds', { n: formatNumber(ms / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) }));

/** Plain text for one attempt (no key, no prompt). */
export function formatAttempt(a: AttemptTrace, index: number, total: number): string {
  const lines = [
    total > 1 ? t('ai.diag.stageAttempt', { stage: a.stage, n: index + 1, of: total }) : t('ai.diag.stage', { stage: a.stage }),
    t('ai.diag.model', { model: a.model }),
    t('ai.diag.endpoint', { endpoint: a.endpoint === 'stream' ? t('ai.diag.endpointStream') : t('ai.diag.endpointPlain') }),
    t('ai.diag.size', { chars: a.requestChars, cap: a.maxOutputTokens, level: a.thinkingLevel ?? t('ai.diag.notSent') }),
    t('ai.diag.timeline', { headers: secs(a.headersMs), first: secs(a.firstByteMs), last: secs(a.lastByteMs), ended: secs(a.endedMs) }),
    t('ai.diag.wait', { n: Math.round(a.firstByteLimitMs / 1000) }),
    t('ai.diag.status', { status: a.status ?? t('ai.diag.none') }),
    t('ai.diag.received', { bytes: a.bytes, events: a.events }),
    t('ai.diag.finish', { reason: a.finishReason ?? t('ai.diag.none') }),
  ];
  if (a.outputTokens !== null || a.thoughtsTokens !== null) {
    lines.push(t('ai.diag.tokens', { output: a.outputTokens ?? t('ai.diag.notAvailable'), thinking: a.thoughtsTokens ?? t('ai.diag.notAvailable') }));
  }
  const phase = a.timeoutPhase === 'first' ? t('ai.diag.phaseFirst') : a.timeoutPhase === 'idle' ? t('ai.diag.phaseIdle') : t('ai.diag.phaseTotal');
  lines.push(a.timeoutPhase ? t('ai.diag.outcomeWaiting', { outcome: a.outcome, phase }) : t('ai.diag.outcome', { outcome: a.outcome }));
  if (a.errorCode || a.errorMessage) {
    const code = a.errorCode ?? t('ai.diag.noCode');
    lines.push(a.errorMessage ? t('ai.diag.errorMessage', { code, message: a.errorMessage }) : t('ai.diag.error', { code }));
  }
  return lines.join('\n');
}

export function formatDiagnostics(list: readonly CallDiagnostics[]): string {
  const blocks: string[] = [];
  for (const d of list) {
    if (d.pageError) {
      blocks.push([t('ai.diag.stage', { stage: d.stage }), t('ai.diag.model', { model: d.pageError.model }), t('ai.diag.pageError', { name: d.pageError.name, message: d.pageError.message })].join('\n'));
    }
    d.attempts.forEach((a, i) => blocks.push(formatAttempt(a, i, d.attempts.length)));
  }
  return blocks.join('\n\n');
}

/** Same object to the console, for the person who opens the developer tools. */
export function debugDiagnostics(d: CallDiagnostics): void {
  // eslint-disable-next-line no-console
  console.debug('[plan-with-ai] provider call', d);
}
