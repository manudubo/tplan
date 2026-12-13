/**
 * Stage 2 driver: draft the details of every stop of a checked route, at most two requests at a time.
 *
 * A StagedSession owns the per-stop state (Waiting, Drafting, Done, Failed, Skipped), runs the stop
 * requests through a TaskQueue, and reports every change through `onChange`. A stop that fails keeps
 * the others going; the person can retry it (the chunks already drafted are kept), skip it, use what is
 * done so far, or cancel everything. It never touches the DOM and holds the key only to pass it on.
 */

import type { AiProvider } from '@/data/aiProviders';
import { assembleDraft, type DraftedStop } from './assemble';
import type { DraftDay, DraftHotel, DraftResult, DraftWarning, DraftWindow } from './draft';
import type { Outline, OutlineStop } from './outline';
import type { PlanRequest } from './prompt';
import { AiProviderError, type FallbackInfo, type RetryInfo } from './providers';
import { TaskQueue, type DelayFn } from './scheduler';
import { sanitizeTastes } from './tastes';
import { planChunks, requestStopChunk, type DayRange } from './stopDetails';

export type StopStatus = 'waiting' | 'drafting' | 'done' | 'failed' | 'skipped';

/** Why a stop failed: a provider error, or the reasons an answer was refused. */
export type StopFailure = { kind: 'provider'; error: AiProviderError } | { kind: 'invalid'; errors: string[] };

export interface StopState {
  index: number;
  stop: OutlineStop;
  status: StopStatus;
  chunks: DayRange[];
  /** Chunks finished so far. */
  chunkDone: number;
  days: DraftDay[];
  hotel: DraftHotel | null;
  warnings: DraftWarning[];
  failure: StopFailure | null;
  /** The fixed-list tastes the person chose for this stop (used by the next request of the stop). */
  tastes: string[];
  /** False until the stop is queued (start / startStop): a held stop is not "Failed" or "Done" and blocks 'settled'. */
  released: boolean;
}

/**
 * FP-09: what a stop had when the tab went away, to start again from there after a reload: a Done stop stays done (its
 * paid answer is not asked again), a Skipped one stays skipped, any other keeps the chunks it finished and goes back to
 * Waiting. Plain data, no key.
 */
export interface StopSeed {
  status: 'done' | 'skipped' | 'waiting';
  chunkDone: number;
  days: DraftDay[];
  hotel: DraftHotel | null;
  warnings: DraftWarning[];
  tastes: string[];
}

export type StagedEvent =
  | { type: 'stop'; index: number; from: StopStatus; to: StopStatus }
  | { type: 'retry'; index: number; info: RetryInfo }
  /** The model stalled and the next model of the chain is being tried. */
  | { type: 'fallback'; index: number; info: FallbackInfo }
  /** The first stop failed in a way that will repeat for every stop (key or model refused): nothing is left running. */
  | { type: 'fatal'; error: AiProviderError }
  /** Nothing is queued or running any more: everything is Done / Skipped, or some stops wait for the person (Failed). */
  | { type: 'settled' };

export interface StagedOptions {
  provider: AiProvider;
  apiKey: string;
  model?: string;
  /** Tried in order (at most 2) per request when `model` gives no first byte in time or stays overloaded. */
  fallbackModels?: readonly string[];
  request: PlanRequest;
  outline: Outline;
  window: DraftWindow;
  preferences?: string;
  /** Requests at the same time (default and maximum 2). */
  concurrency?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  firstByteTimeoutMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
  random?: () => number;
  delay?: DelayFn;
  now?: () => number;
  onChange?: (e: StagedEvent) => void;
  /** FP-09: the stops as a reloaded tab kept them (same order as the outline); see StopSeed. */
  resume?: readonly StopSeed[];
}

export const MAX_CONCURRENCY = 2;
/** Pause before the next request after a provider rate limit that gave no Retry-After. */
export const RATE_LIMIT_HOLD_MS = 15_000;

export class StagedSession {
  readonly stops: StopState[];
  private readonly queue: TaskQueue;
  private readonly abort = new AbortController();
  private closed = false;
  private fatal = false;

  constructor(private readonly o: StagedOptions) {
    this.stops = o.outline.stops.map((stop, index) => ({
      index,
      stop,
      status: 'waiting',
      chunks: planChunks(stop.start_date, stop.end_date),
      chunkDone: 0,
      days: [],
      hotel: null,
      warnings: [],
      failure: null,
      tastes: [],
      released: false,
    }));
    o.resume?.forEach((seed, i) => {
      const s = this.stops[i];
      if (!s) return;
      s.chunkDone = Math.min(Math.max(0, Math.trunc(seed.chunkDone)), s.chunks.length);
      s.days = [...seed.days];
      s.hotel = seed.hotel;
      s.warnings = [...seed.warnings];
      s.tastes = sanitizeTastes([...seed.tastes]);
      if (seed.status === 'done' || seed.status === 'skipped') {
        s.status = seed.status;
        s.released = true;
      }
    });
    this.queue = new TaskQueue({ limit: Math.min(o.concurrency ?? MAX_CONCURRENCY, MAX_CONCURRENCY), delay: o.delay, now: o.now, onIdle: () => this.settleCheck() });
    if (o.signal) {
      if (o.signal.aborted) this.cancel();
      else o.signal.addEventListener('abort', () => this.cancel(), { once: true });
    }
  }

  get maxConcurrent(): number {
    return this.queue.maxActive;
  }

  get serialized(): boolean {
    return this.queue.isSerialized;
  }

  /** Queue every stop that is not queued yet. */
  start(): void {
    for (const s of this.stops) this.release(s);
  }

  /** Queue one held stop (its tastes are answered or skipped). Returns false when it was already queued or is gone. */
  startStop(index: number): boolean {
    const s = this.stops[index];
    if (!s || s.released || this.closed || s.status !== 'waiting') return false;
    this.release(s);
    return true;
  }

  /** Tastes (fixed list only) for a stop; used by requests that start after this call. */
  setTastes(index: number, tastes: readonly string[]): void {
    const s = this.stops[index];
    if (s) s.tastes = sanitizeTastes([...tastes]);
  }

  /** Attach (or clear) the hotel of a stop at any time, even after the stop is drafted. */
  setHotel(index: number, hotel: DraftHotel | null): void {
    const s = this.stops[index];
    if (s) s.hotel = hotel;
  }

  /** Run a Failed stop again; chunks that already finished are kept. */
  retryStop(index: number): boolean {
    const s = this.stops[index];
    if (!s || s.status !== 'failed' || this.closed) return false;
    s.failure = null;
    this.enqueue(s);
    return true;
  }

  /** Leave a Failed or Waiting stop out of the trip. */
  skipStop(index: number): boolean {
    const s = this.stops[index];
    if (!s || this.closed || (s.status !== 'failed' && s.status !== 'waiting')) return false;
    this.queue.remove(this.key(s));
    s.released = true;
    this.set(s, 'skipped');
    this.settleCheck();
    return true;
  }

  /** At least the route plus one finished stop is needed. Stops that are not Done are skipped and requests in flight end. */
  useWhatIHave(): boolean {
    if (this.closed || !this.stops.some((s) => s.status === 'done')) return false;
    this.stopAll();
    for (const s of this.stops) if (s.status !== 'done' && s.status !== 'skipped') this.set(s, 'skipped');
    return true;
  }

  /** Cancel everything: requests in flight are aborted and nothing else starts. */
  cancel(): void {
    this.stopAll();
  }

  whenIdle(): Promise<void> {
    return this.queue.idle();
  }

  get doneCount(): number {
    return this.stops.filter((s) => s.status === 'done').length;
  }

  /** True while any stop is Waiting or Drafting. */
  get busy(): boolean {
    return this.stops.some((s) => s.status === 'waiting' || s.status === 'drafting');
  }

  /** True when no stop is Waiting, Drafting or Failed: the trip can be assembled without the person deciding anything. */
  get complete(): boolean {
    return !this.closed && this.stops.every((s) => s.status === 'done' || s.status === 'skipped') && this.doneCount > 0;
  }

  get canUseWhatIHave(): boolean {
    return !this.closed && this.doneCount > 0 && this.stops.some((s) => s.status !== 'done' && s.status !== 'skipped');
  }

  /** FP-09: the stops as plain data, to keep in the tab (a stop being drafted is kept with the chunks it finished). */
  seeds(): StopSeed[] {
    return this.stops.map((s) => ({
      status: s.status === 'done' || s.status === 'skipped' ? s.status : 'waiting',
      chunkDone: s.chunkDone,
      days: s.days,
      hotel: s.hotel,
      warnings: s.warnings,
      tastes: s.tastes,
    }));
  }

  /** Assemble the Done stops and run the final validation. */
  assemble(): DraftResult {
    const drafted: DraftedStop[] = this.stops
      .filter((s) => s.status === 'done')
      .map((s) => ({ stop: s.stop, days: s.days, hotel: s.hotel, warnings: s.warnings }));
    return assembleDraft(this.o.outline, drafted, this.o.window);
  }

  // -------------------------------------------------------------------------

  private key(s: StopState): string {
    return `stop-${s.index}`;
  }

  private emit(e: StagedEvent): void {
    this.o.onChange?.(e);
  }

  private set(s: StopState, to: StopStatus): void {
    const from = s.status;
    if (from === to) return;
    s.status = to;
    this.emit({ type: 'stop', index: s.index, from, to });
  }

  private stopAll(): void {
    this.closed = true;
    this.abort.abort();
    this.queue.clear();
  }

  private release(s: StopState): void {
    if (s.released) return;
    s.released = true;
    this.enqueue(s);
  }

  private enqueue(s: StopState): void {
    this.queue.push(this.key(s), () => this.runStop(s));
  }

  private settleCheck(): void {
    if (this.closed || this.fatal) return;
    if (this.stops.some((x) => !x.released && x.status === 'waiting')) return; // held stops are still to be released
    if (this.queue.running === 0 && this.queue.waiting === 0) this.emit({ type: 'settled' });
  }

  private async runStop(s: StopState): Promise<void> {
    if (this.closed) return;
    this.set(s, 'drafting');
    try {
      while (s.chunkDone < s.chunks.length) {
        const chunk = s.chunks[s.chunkDone]!;
        const res = await requestStopChunk({
          provider: this.o.provider,
          apiKey: this.o.apiKey,
          model: this.o.model,
          fallbackModels: this.o.fallbackModels,
          onFallback: (info) => this.emit({ type: 'fallback', index: s.index, info }),
          context: {
            request: this.o.request,
            outline: this.o.outline,
            stopIndex: s.index,
            chunk,
            chunkIndex: s.chunkDone,
            chunkCount: s.chunks.length,
            preferences: this.o.preferences,
            tastes: s.tastes,
            hotelName: s.hotel?.name,
            avoid: s.days.flatMap((d) => d.activities.map((a) => a.name)),
          },
          signal: this.abort.signal,
          fetchImpl: this.o.fetchImpl,
          firstByteTimeoutMs: this.o.firstByteTimeoutMs,
          idleTimeoutMs: this.o.idleTimeoutMs,
          totalTimeoutMs: this.o.totalTimeoutMs,
          retryDelaysMs: this.o.retryDelaysMs,
          random: this.o.random,
          onRetry: (info) => {
            // A rate limit means the other request in flight is likely to hit it too: one at a time from now on.
            if (info.error.kind === 'rate_limit') this.queue.serialize(info.delayMs + 1_000);
            this.emit({ type: 'retry', index: s.index, info });
          },
        });
        if (this.closed) return;
        if (!res.ok) {
          s.failure = { kind: 'invalid', errors: res.errors };
          this.set(s, 'failed');
          return;
        }
        s.days.push(...res.piece.days);
        s.warnings.push(...res.piece.warnings);
        s.chunkDone += 1;
      }
      this.set(s, 'done');
    } catch (err) {
      if (this.closed) return; // cancelled or "use what I have": the state is already settled
      if (!(err instanceof AiProviderError)) throw err;
      if (err.kind === 'aborted') return;
      s.failure = { kind: 'provider', error: err };
      if (err.kind === 'rate_limit') this.queue.serialize(err.retryAfterS !== undefined ? err.retryAfterS * 1_000 : RATE_LIMIT_HOLD_MS);
      if ((err.kind === 'auth' || err.kind === 'model_unavailable') && this.doneCount === 0) {
        // The key or the model is refused: every other stop would fail the same way.
        this.fatal = true;
        this.stopAll();
        this.set(s, 'failed');
        this.emit({ type: 'fatal', error: err });
        return;
      }
      this.set(s, 'failed');
    }
  }
}
