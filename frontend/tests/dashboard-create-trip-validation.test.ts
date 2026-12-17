// Create-trip modal on the dashboard: client-side validation (same rules as the API), inline
// field errors, and mapping of a server 422 `issues` list onto the fields. Real dashboard.ts and
// dashboard.html, mocked keycloak-js and API client.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const h = vi.hoisted(() => ({ nextInit: [] as Array<() => Promise<boolean>> }));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    token: string | undefined;
    tokenParsed: Record<string, unknown> | undefined;
    didInitialize = false;
    init = vi.fn(() => {
      this.didInitialize = true;
      const impl = h.nextInit.shift() ?? (() => new Promise<boolean>(() => {}));
      return impl().then((auth) => {
        this.authenticated = auth;
        this.token = auth ? 'tok' : undefined;
        this.tokenParsed = auth ? { sub: 'user-1', name: 'Test User' } : undefined;
        return auth;
      });
    });
    login = vi.fn(async () => {});
    isTokenExpired = vi.fn(() => false);
    updateToken = vi.fn(async () => true);
  },
}));

vi.mock('@/components/Navbar', () => ({}));
vi.mock('@/components/SearchBar', () => ({}));
vi.mock('@/modules/passkeyCampaign', () => ({
  checkPasskeyCampaign: vi.fn(),
  createPrefsStore: vi.fn(),
  runNewUserOnboarding: vi.fn(),
}));

const api = vi.hoisted(() => ({
  getMe: vi.fn(),
  getMyTrips: vi.fn(),
  createTrip: vi.fn(),
  updateMe: vi.fn(),
  EMAIL_NOT_VERIFIED_EVENT: 'travelmap:email-not-verified',
  ApiError: class ApiError extends Error {
    constructor(public status: number, public code: string, message?: string, public issues: Array<{ path: string; message: string }> = [], public retryAfterSec: number | null = null) { super(message ?? code); }
  },
  apiUrl: (p: string) => `http://localhost:8787/api${p}`,
}));
vi.mock('@/api/client', () => api);

const DASHBOARD_BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'dashboard.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function type(id: string, value: string): void {
  const el = $<HTMLInputElement>(id);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function submit(): Promise<void> {
  $('create-trip-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  await sleep(60);
}

beforeEach(async () => {
  h.nextInit.length = 0;
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  api.getMe.mockReset().mockResolvedValue({ id: 1, name: 'Test User', email: 't@e.st' });
  api.getMyTrips.mockReset().mockResolvedValue([]);
  api.createTrip.mockReset();
  document.body.innerHTML = DASHBOARD_BODY;
  h.nextInit.push(() => Promise.resolve(true));
  vi.resetModules();
  await import('@/pages/dashboard');
  await vi.waitFor(() => expect(api.getMyTrips).toHaveBeenCalled());
});

describe('create-trip modal validation', () => {
  it('has labelled error slots wired with aria-describedby', () => {
    for (const [input, error] of [['trip-name', 'trip-name-error'], ['trip-description', 'trip-description-error'], ['trip-start', 'trip-start-error'], ['trip-end', 'trip-end-error']] as const) {
      expect($(input).getAttribute('aria-describedby')).toBe(error);
      expect($(error).hasAttribute('hidden')).toBe(true);
    }
  });

  it.each([
    ['empty name', '', /Give your trip a name/],
    ['whitespace-only name', '   ', /Give your trip a name/],
    ['no-break-space name', ' ', /Give your trip a name/],
  ])('%s: inline error on the name, focus on it, nothing sent', async (_label, value, msg) => {
    type('trip-name', value);
    await submit();
    expect(api.createTrip).not.toHaveBeenCalled();
    expect($('trip-name').getAttribute('aria-invalid')).toBe('true');
    expect($('trip-name-error').hasAttribute('hidden')).toBe(false);
    expect($('trip-name-error').textContent).toMatch(msg);
    expect(document.activeElement).toBe($('trip-name'));
  });

  it('a name over 255 characters is refused', async () => {
    type('trip-name', 'x'.repeat(256));
    await submit();
    expect(api.createTrip).not.toHaveBeenCalled();
    expect($('trip-name-error').textContent).toMatch(/under 255/);
  });

  it('a 5-digit year (mobile date picker) is refused with a plain message on that date', async () => {
    type('trip-name', 'Japan');
    type('trip-start', '20260-10-13');
    await submit();
    expect(api.createTrip).not.toHaveBeenCalled();
    expect($('trip-start').getAttribute('aria-invalid')).toBe('true');
    expect($('trip-start-error').textContent).toMatch(/four digits/);
    expect(document.activeElement).toBe($('trip-start'));
    expect($('trip-end').hasAttribute('aria-invalid')).toBe(false);
  });

  it('end before start is refused on the end date', async () => {
    type('trip-name', 'Japan');
    type('trip-start', '2026-10-13');
    type('trip-end', '2026-10-01');
    await submit();
    expect(api.createTrip).not.toHaveBeenCalled();
    expect($('trip-end-error').textContent).toMatch(/cannot end before it starts/);
    expect(document.activeElement).toBe($('trip-end'));
  });

  it('focuses the FIRST invalid field in page order and marks every invalid one', async () => {
    type('trip-name', '');
    type('trip-start', '20260-01-01');
    await submit();
    expect(document.activeElement).toBe($('trip-name'));
    expect($('trip-start').getAttribute('aria-invalid')).toBe('true');
  });

  it('keeps everything typed when validation fails', async () => {
    type('trip-name', 'Japan');
    type('trip-description', 'Spring trip');
    type('trip-start', '20260-10-13');
    type('trip-end', '2026-11-01');
    await submit();
    expect($<HTMLInputElement>('trip-name').value).toBe('Japan');
    expect($<HTMLTextAreaElement>('trip-description').value).toBe('Spring trip');
    expect($<HTMLInputElement>('trip-start').value).toBe('20260-10-13');
    expect($<HTMLInputElement>('trip-end').value).toBe('2026-11-01');
  });

  it('typing in a field clears that field\'s error', async () => {
    type('trip-name', '');
    await submit();
    expect($('trip-name').getAttribute('aria-invalid')).toBe('true');
    type('trip-name', 'J');
    expect($('trip-name').hasAttribute('aria-invalid')).toBe(false);
    expect($('trip-name-error').hasAttribute('hidden')).toBe(true);
  });

  it('sends the cleaned payload: trimmed name, NUL removed, empty optionals null', async () => {
    api.createTrip.mockReturnValue(new Promise(() => {}));
    type('trip-name', '  Ja\u0000pan  ');
    type('trip-description', ' \u0000 ');
    await submit();
    expect(api.createTrip).toHaveBeenCalledWith({
      name: 'Japan', description: null, start_date: null, end_date: null, is_public: false,
    });
  });

  it('equal dates are fine (single-day trip)', async () => {
    api.createTrip.mockReturnValue(new Promise(() => {}));
    type('trip-name', 'Day trip');
    type('trip-start', '2026-05-01');
    type('trip-end', '2026-05-01');
    await submit();
    expect(api.createTrip).toHaveBeenCalledTimes(1);
  });

  it('picking the start bounds the end date picker', () => {
    type('trip-start', '2026-05-01');
    expect($<HTMLInputElement>('trip-end').min).toBe('2026-05-01');
  });
});

describe('create-trip modal: server failures', () => {
  const fill = (): void => {
    type('trip-name', 'Japan');
    type('trip-description', 'About');
    type('trip-start', '2026-05-01');
    type('trip-end', '2026-05-09');
  };
  const fail = (status: number, issues: Array<{ path: string; message: string; code?: string; params?: Record<string, unknown> }> = []): void => {
    api.createTrip.mockRejectedValueOnce(new api.ApiError(status, 'validation_error', 'Validation failed', issues));
  };

  it('a 422 with issues marks the matching fields in plain language and keeps the values', async () => {
    fill();
    fail(422, [
      { path: 'start_date', code: 'invalid_string', params: { validation: 'date' }, message: 'Invalid date' },
      { path: 'end_date', code: 'date_order', params: { start: 'start_date', end: 'end_date' }, message: 'end_date must be on or after start_date' },
    ]);
    await submit();
    expect($('trip-start-error').textContent).toBe('Enter a valid start date.');
    expect($('trip-end-error').textContent).toBe('The trip cannot end before it starts.');
    expect($('trip-start').getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe($('trip-start'));
    expect($('create-trip-error').hasAttribute('hidden')).toBe(true);
    expect($<HTMLInputElement>('trip-name').value).toBe('Japan');
    expect($<HTMLTextAreaElement>('trip-description').value).toBe('About');
    const btn = document.querySelector<HTMLButtonElement>('#create-trip-form [type="submit"]')!;
    expect(btn.disabled).toBe(false);
    expect($('create-trip-form').hasAttribute('aria-busy')).toBe(false);
  });

  it('a 422 on the name', async () => {
    fill();
    fail(422, [{ path: 'name', code: 'too_big', params: { maximum: 255, type: 'string' }, message: 'String must contain at most 255 character(s)' }]);
    await submit();
    expect($('trip-name-error').textContent).toMatch(/under 255/);
    expect(document.activeElement).toBe($('trip-name'));
  });

  it('a 422 whose issues map to no field falls back to "Check the name and the dates."', async () => {
    fill();
    fail(422, [{ path: 'is_public', message: 'Expected boolean, received string' }]);
    await submit();
    expect($('create-trip-error').hasAttribute('hidden')).toBe(false);
    expect($('create-trip-error').textContent).toBe('Check the name and the dates.');
  });

  it('a 422 with no issues at all falls back the same way', async () => {
    fill();
    fail(422);
    await submit();
    expect($('create-trip-error').textContent).toBe('Check the name and the dates.');
  });

  it('after a 422 the person can fix the field and the retry sends once', async () => {
    fill();
    fail(422, [{ path: 'end_date', message: 'end_date must be on or after start_date' }]);
    await submit();
    api.createTrip.mockReturnValue(new Promise(() => {}));
    type('trip-end', '2026-05-20');
    expect($('trip-end').hasAttribute('aria-invalid')).toBe(false);
    await submit();
    expect(api.createTrip).toHaveBeenCalledTimes(2);
  });

  const submitButton = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('#create-trip-form [type="submit"]')!;

  it('429 says the wait the server asked for, next to the button, and keeps the focus on Create', async () => {
    fill();
    api.createTrip.mockRejectedValueOnce(new api.ApiError(429, 'rate_limited', 'slow down', [], 30));
    await submit();
    expect($('create-trip-error').hasAttribute('hidden')).toBe(false);
    expect($('create-trip-error').textContent).toContain('Too many requests. Wait 30 seconds and try again.');
    expect(document.activeElement).toBe(submitButton());
  });

  it('429 without Retry-After says to wait a moment', async () => {
    fill();
    fail(429);
    await submit();
    expect($('create-trip-error').textContent).toContain('Too many requests. Wait a moment and try again.');
  });

  it('a network error says it in the shared words and returns the focus to Create', async () => {
    fill();
    api.createTrip.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await submit();
    expect($('create-trip-error').textContent).toContain("Couldn't reach the server. Check your connection and try again.");
    expect(document.activeElement).toBe(submitButton());
  });

  it('a server error (D-03) is said in the form, not in a toast; what was typed is kept; the focus is on Create', async () => {
    fill();
    fail(500);
    await submit();
    expect($('create-trip-error').textContent).toBe('The server had a problem. Try again in a moment. What you typed is kept.');
    expect(document.querySelector('.toast')).toBeNull();
    expect($<HTMLInputElement>('trip-name').value).toBe('Japan');
    expect(submitButton().disabled).toBe(false);
    expect(document.activeElement).toBe(submitButton());
  });

  it('an expired session adds no text to the form: the one session notice speaks, and the focus is not forced to Create', async () => {
    fill();
    fail(401);
    await submit();
    expect($('create-trip-error').hasAttribute('hidden')).toBe(true);
    expect(document.querySelector('.toast')).toBeNull();
  });
});

// N-03 (docs/design/ux-ronda-4/heuristica-wcag22.md): the optional description folds behind "Add a description" while it is empty.
describe('create-trip sheet: the description is folded (N-03)', () => {
  async function openSheet(): Promise<void> {
    $<HTMLButtonElement>('new-trip-btn').click();
    await vi.waitFor(() => expect(document.getElementById('create-trip-overlay')).not.toBeNull(), { timeout: 5000 });
  }

  it('starts folded; one tap opens it with the focus in it', async () => {
    await openSheet();
    const add = $<HTMLButtonElement>('trip-description-add');
    expect($('trip-description-group').hidden).toBe(true);
    expect(add.hidden).toBe(false);
    expect(add.getAttribute('aria-expanded')).toBe('false');
    add.click();
    expect($('trip-description-group').hidden).toBe(false);
    expect(add.hidden).toBe(true);
    expect(document.activeElement).toBe($('trip-description'));
  });

  it('a description error unfolds it', async () => {
    await openSheet();
    type('trip-name', 'Kyoto');
    expect($('trip-description-group').hidden).toBe(true);
    api.createTrip.mockRejectedValueOnce(new api.ApiError(422, 'validation_error', 'Validation failed', [{ path: 'description', message: 'Too long' }]));
    await submit();
    expect($('trip-description-error').hasAttribute('hidden')).toBe(false);
    expect($('trip-description-group').hidden).toBe(false);
  });
});
