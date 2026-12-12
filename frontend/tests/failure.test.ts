import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyFailure, failureText, focusFailure, LONG_WAIT_SEC, renderFailure, type Failure } from '@/modules/failure';
import { ApiError } from '@/api/client';
import { FetchStatusError, FetchTimeoutError } from '@/modules/boundedFetch';
import { parseRetryAfter } from '@/modules/retryAfter';
import { __resetLocaleForTests, setLocale } from '@/i18n/locale';

// WP-03: one failure piece per type. This file pins the classification, the words, the piece and its focus rules;
// the screens that use it have their own tests (dashboard, create trip, news and events, trip view).

const rate = (n: number | null): Failure => ({ kind: 'rate', retryAfterSec: n });

describe('classifyFailure', () => {
  it.each([
    ['401', new ApiError(401, 'unauthorized'), 'session'],
    ['429', new ApiError(429, 'rate_limited'), 'rate'],
    ['500', new ApiError(500, 'internal'), 'server'],
    ['502', new ApiError(502, 'unknown'), 'server'],
    ['503', new ApiError(503, 'unknown'), 'server'],
    ['a third-party service the server asked (UX-01)', new ApiError(502, 'upstream_unavailable', 'feed_unavailable'), 'upstream'],
    ['a 404 nobody handled', new ApiError(404, 'not_found'), 'server'],
    ['a proxy answering 500', new FetchStatusError(500), 'server'],
    ['a proxy answering 429', new FetchStatusError(429, 12), 'rate'],
    ['fetch failing (TypeError)', new TypeError('Failed to fetch'), 'network'],
    ['a timeout', new FetchTimeoutError('https://x.example/a', 8000), 'network'],
    ['an abort', new DOMException('aborted', 'AbortError'), 'network'],
    ['an unreadable answer', new SyntaxError('Unexpected token <'), 'server'],
    ['a plain Error', new Error('API error'), 'server'],
    ['nothing at all', undefined, 'server'],
  ])('%s is %s', (_name, err, kind) => {
    expect(classifyFailure(err).kind).toBe(kind);
  });

  it('offline is the network even for an error that says nothing', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(classifyFailure(new Error('x')).kind).toBe('network');
    online.mockRestore();
  });

  it('keeps the Retry-After of a 429, rounded up, never shortened (UX-02), and null when the server did not say', () => {
    expect(classifyFailure(new ApiError(429, 'x', undefined, [], 30))).toEqual({ kind: 'rate', retryAfterSec: 30 });
    expect(classifyFailure({ status: 429, retryAfterSec: 1.2 }).retryAfterSec).toBe(2);
    expect(classifyFailure(new ApiError(429, 'x', undefined, [], 3506)).retryAfterSec).toBe(3506);
    expect(classifyFailure(new ApiError(429, 'x')).retryAfterSec).toBeNull();
    expect(classifyFailure(new ApiError(500, 'x', undefined, [], 30)).retryAfterSec).toBeNull();
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP dates, and nothing else', () => {
    const now = Date.parse('2026-11-18T10:00:00Z');
    expect(parseRetryAfter('30', now)).toBe(30);
    expect(parseRetryAfter(' 7 ', now)).toBe(7);
    expect(parseRetryAfter('Wed, 18 Nov 2026 10:01:00 GMT', now)).toBe(60);
    expect(parseRetryAfter('Wed, 18 Nov 2026 09:00:00 GMT', now)).toBeNull();
    for (const bad of ['0', '-5', '', 'soon', null, undefined]) expect(parseRetryAfter(bad as string | null, now)).toBeNull();
  });
});

describe('failureText: the same sentence on every screen', () => {
  afterEach(() => { __resetLocaleForTests(); });

  it('says each kind in English', () => {
    expect(failureText({ kind: 'network', retryAfterSec: null })).toBe("Couldn't reach the server. Check your connection and try again.");
    expect(failureText({ kind: 'server', retryAfterSec: null })).toBe('The server had a problem. Try again in a moment.');
    expect(failureText({ kind: 'session', retryAfterSec: null })).toBe('Your session ended. Sign in to continue.');
    expect(failureText({ kind: 'upstream', retryAfterSec: null })).toBe("The outside service we ask for this isn't answering right now. Everything else works. Try again in a moment.");
    expect(failureText(rate(null))).toBe('Too many requests. Wait a moment and try again.');
    expect(failureText(rate(1))).toBe('Too many requests. Wait 1 second and try again.');
    expect(failureText(rate(45))).toBe('Too many requests. Wait 45 seconds and try again.');
  });

  it('UX-02: a long wait is the real one, in minutes and on the clock, never a made-up 120 seconds', () => {
    const now = new Date(2026, 11, 12, 2, 6, 0).getTime(); // local 02:06
    expect(failureText(rate(LONG_WAIT_SEC - 1), now)).toBe('Too many requests. Wait 119 seconds and try again.');
    expect(failureText(rate(3506), now)).toBe('Too many requests. You can try again in 59 minutes (3:05).');
    expect(failureText(rate(LONG_WAIT_SEC), now)).toBe('Too many requests. You can try again in 2 minutes (2:08).');
    setLocale('es');
    expect(failureText(rate(3506), now)).toBe('Demasiadas solicitudes. Podés probar de nuevo en 59 minutos (3:05).');
  });

  it('says each kind in Spanish (voseo)', () => {
    setLocale('es');
    expect(failureText({ kind: 'network', retryAfterSec: null })).toBe('No pudimos conectar con el servidor. Revisá tu conexión y probá de nuevo.');
    expect(failureText({ kind: 'server', retryAfterSec: null })).toBe('El servidor tuvo un problema. Probá de nuevo en un momento.');
    expect(failureText({ kind: 'session', retryAfterSec: null })).toBe('Tu sesión terminó. Iniciá sesión para continuar.');
    expect(failureText({ kind: 'upstream', retryAfterSec: null })).toBe('El servicio externo que consultamos para esto no responde ahora. Todo lo demás funciona. Probá de nuevo en un momento.');
    expect(failureText(rate(null))).toBe('Demasiadas solicitudes. Esperá un momento y probá de nuevo.');
    expect(failureText(rate(1))).toBe('Demasiadas solicitudes. Esperá 1 segundo y probá de nuevo.');
    expect(failureText(rate(45))).toBe('Demasiadas solicitudes. Esperá 45 segundos y probá de nuevo.');
  });
});

describe('renderFailure', () => {
  beforeEach(() => { document.body.innerHTML = ''; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const view = (failure: Failure, over: Partial<Parameters<typeof renderFailure>[0]> = {}) =>
    renderFailure({ failure, heading: 'We could not load X', onRetry: () => {}, onSignIn: () => {}, ...over });

  it('is an alert with the screen heading, the shared sentence and a Try again button (not for the session)', () => {
    const box = view({ kind: 'server', retryAfterSec: null }, { note: 'X is safe.', retryId: 'x-retry', id: 'x-error' });
    document.body.append(box);
    expect(box.getAttribute('role')).toBe('alert');
    expect(box.id).toBe('x-error');
    expect(box.dataset['failure']).toBe('server');
    expect(box.querySelector('.failure-title')!.textContent).toBe('We could not load X');
    expect(box.querySelector('.failure-body')!.textContent).toBe('The server had a problem. Try again in a moment.');
    expect(box.querySelector('.failure-note')!.textContent).toBe('X is safe.');
    const retry = box.querySelector<HTMLButtonElement>('#x-retry')!;
    expect(retry.tagName).toBe('BUTTON');
    expect(retry.type).toBe('button');
    expect(retry.textContent).toBe('Try again');
    expect(box.querySelector('.failure-signin')).toBeNull();
  });

  it('the retry button runs the action once per press', () => {
    const onRetry = vi.fn();
    const box = view({ kind: 'network', retryAfterSec: null }, { onRetry });
    box.querySelector<HTMLButtonElement>('.failure-retry')!.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('an expired session offers Sign in inside the piece and no Try again', () => {
    const onSignIn = vi.fn();
    const box = view({ kind: 'session', retryAfterSec: null }, { onSignIn, signInId: 'x-signin' });
    expect(box.querySelector('.failure-body')!.textContent).toBe('Your session ended. Sign in to continue.');
    expect(box.querySelector('.failure-retry')).toBeNull();
    box.querySelector<HTMLButtonElement>('#x-signin')!.click();
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it('headingOnly leaves the sentence to another notice; body replaces it', () => {
    expect(view({ kind: 'session', retryAfterSec: null }, { headingOnly: true, onSignIn: undefined }).querySelector('.failure-body')).toBeNull();
    expect(view({ kind: 'server', retryAfterSec: null }, { body: 'Own words.' }).querySelector('.failure-body')!.textContent).toBe('Own words.');
  });

  it('keeps 44 px controls available: every action is a button or link with the shared class', () => {
    const back = document.createElement('a');
    back.href = 'dashboard.html';
    const box = view({ kind: 'server', retryAfterSec: null }, { extra: [back] });
    expect(box.querySelectorAll('.failure-actions > *')).toHaveLength(2);
  });

  it('a rate limit with Retry-After holds the button, counts down in its label, then enables it', () => {
    const box = view(rate(3));
    document.body.append(box);
    const retry = box.querySelector<HTMLButtonElement>('.failure-retry')!;
    expect(retry.disabled).toBe(true);
    expect(retry.textContent).toBe('Try again in 3 s');
    vi.advanceTimersByTime(1000);
    expect(retry.textContent).toBe('Try again in 2 s');
    vi.advanceTimersByTime(2000);
    expect(retry.disabled).toBe(false);
    expect(retry.textContent).toBe('Try again');
    // Not a live region update: the text of the alert itself never changed.
    expect(box.querySelector('.failure-body')!.textContent).toBe('Too many requests. Wait 3 seconds and try again.');
  });

  it('UX-02: a long Retry-After holds the button for all of it, counting minutes, then enables it', () => {
    const box = view(rate(3506));
    document.body.append(box);
    const retry = box.querySelector<HTMLButtonElement>('.failure-retry')!;
    expect(retry.disabled).toBe(true);
    expect(retry.textContent).toBe('Try again in 59 min');
    vi.advanceTimersByTime(120_000);
    expect(retry.disabled).toBe(true); // the old 120 s cap would have let it go here, into the same limit
    expect(retry.textContent).toBe('Try again in 57 min');
    vi.advanceTimersByTime(3506_000 - 120_000);
    expect(retry.disabled).toBe(false);
    expect(retry.textContent).toBe('Try again');
  });

  it('without a Retry-After the button is usable at once', () => {
    const retry = view(rate(null)).querySelector<HTMLButtonElement>('.failure-retry')!;
    expect(retry.disabled).toBe(false);
  });

  it('stops counting when the piece leaves the page', () => {
    const box = view(rate(5));
    document.body.append(box);
    const retry = box.querySelector<HTMLButtonElement>('.failure-retry')!;
    box.remove();
    vi.advanceTimersByTime(1000);
    expect(retry.disabled).toBe(false);
  });
});

describe('focusFailure (D-03: the focus must not fall to the body)', () => {
  beforeEach(() => { document.body.innerHTML = ''; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('puts the focus on the first usable button', () => {
    const box = renderFailure({ failure: { kind: 'server', retryAfterSec: null }, heading: 'h', onRetry: () => {} });
    document.body.append(box);
    focusFailure(box);
    expect(document.activeElement).toBe(box.querySelector('.failure-retry'));
  });

  it('on Sign in for an expired session', () => {
    const box = renderFailure({ failure: { kind: 'session', retryAfterSec: null }, heading: 'h', onSignIn: () => {} });
    document.body.append(box);
    focusFailure(box);
    expect(document.activeElement).toBe(box.querySelector('.failure-signin'));
  });

  it('on the piece itself when Sign in is hidden because the bottom bar has the one (WP-03)', () => {
    const box = renderFailure({ failure: { kind: 'session', retryAfterSec: null }, heading: 'h', onSignIn: () => {} });
    document.body.append(box);
    box.querySelector<HTMLElement>('.failure-signin')!.style.display = 'none';
    focusFailure(box);
    expect(document.activeElement).toBe(box);
  });

  it('on the piece itself while its only button is still counting down', () => {
    const box = renderFailure({ failure: { kind: 'rate', retryAfterSec: 10 }, heading: 'h', onRetry: () => {} });
    document.body.append(box);
    focusFailure(box);
    expect(document.activeElement).toBe(box);
  });
});
