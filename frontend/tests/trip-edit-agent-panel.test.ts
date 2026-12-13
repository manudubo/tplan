// Round 3 item 2: the "Ask AI" review sheet of the trip editor. The key is the planner's (tab memory, or the one this
// device remembers when the person chose so) and goes only to the run call; the proposal shows each change in words;
// Apply sends the editor's waiting edits, applies, reloads and closes; Discard sends nothing; text from the model and
// from the trip renders as text, never markup. The tool button shows only when the server runs the agent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { ApiError, type AgentProposal, type AgentRun } from '@/api/client';
import { clearAiKey, getAiKey, setAiKey } from '@/modules/ai/keyStore';
import { normalizeTrip } from '@/pages/trip-edit/model';
import { __resetAgentHistoryForTests, openAgentSheet, type AgentPanelDeps } from '@/pages/trip-edit/agent/panel';
import { mountEditor, type EditorDeps } from '@/pages/trip-edit/app';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import type { ApiTrip } from '@/types';

const KEY = 'AIzaFAKE-panel-test-key-0123456789';
const HOSTILE = '<img src=x onerror="window.__pwned=1">';

const API_TRIP = {
  id: '7', user_id: '1', name: 'Kansai', description: null, start_date: '2027-03-01', end_date: '2027-03-02',
  cover_image_url: null, countries: [], is_public: false, public_slug: null, transits: [],
  destinations: [{
    id: '11', trip_id: '7', city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-01', end_date: '2027-03-02', lat: 35, lng: 135,
    zoom_level: 12, order_index: 0, hotel: null,
    days: [
      { id: '21', date: '2027-03-01', label: null, color_hex: null, order_index: 0, activities: [
        { id: '31', name: `Temple ${HOSTILE}`, lat: 35, lng: 135, notes: HOSTILE, is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null, version: 2 },
      ] },
      { id: '22', date: '2027-03-02', label: null, color_hex: null, order_index: 1, activities: [] },
    ],
  }],
} as unknown as ApiTrip;

function proposal(id = 5): AgentProposal {
  return {
    id, trip_id: 7, status: 'pending', created_at: '2027-01-01T00:00:00Z', expires_at: '2027-01-02T00:00:00Z', decided_at: null,
    rationales: [`Balance the days ${HOSTILE}`],
    ops: [
      { op: 'move_place', placeId: 31, ifMatch: 2, targetDayId: 22 },
      { op: 'add_place', dayId: 22, name: `Market ${HOSTILE}`, time: '12:00', notes: null },
    ],
  };
}

function runAnswer(p: AgentProposal | null, final: string | null = `Done ${HOSTILE}`): { run: AgentRun; proposal: AgentProposal | null } {
  return { run: { id: p?.id ?? 1, trip_id: 7, provider: 'gemini', model: 'm', status: 'done', steps: 3, final, calls: [] }, proposal: p };
}

function deps(over: Partial<AgentPanelDeps> = {}): AgentPanelDeps & { order: string[] } {
  const order: string[] = [];
  return {
    order,
    tripId: '7',
    trip: () => normalizeTrip(API_TRIP),
    account: () => 'sub-1',
    run: vi.fn(async () => runAnswer(proposal())),
    accept: vi.fn(async (id: number) => { order.push('accept'); return { proposal: { id, status: 'accepted' as const }, applied: [] }; }),
    settle: vi.fn(async () => { order.push('settle'); }),
    reload: vi.fn(async () => { order.push('reload'); }),
    onOff: vi.fn(),
    ...over,
  };
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector<T>(sel)!;
const flush = () => new Promise((r) => setTimeout(r, 0));

async function ask(d: AgentPanelDeps, request = 'Move the temple'): Promise<void> {
  openAgentSheet(d);
  $<HTMLInputElement>('#agent-key').value = $<HTMLInputElement>('#agent-key').value || KEY;
  $<HTMLTextAreaElement>('#agent-request').value = request;
  $<HTMLButtonElement>('#agent-ask').click();
  await flush();
  await flush();
}

beforeEach(() => {
  __resetAgentHistoryForTests();
  clearAiKey();
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete (window as { __pwned?: number }).__pwned;
});
afterEach(() => {
  document.querySelectorAll('.jp-sheet').forEach((n) => n.remove());
  document.documentElement.classList.remove('jp-sheet-open');
});

describe('asking', () => {
  it('sends the key only to the run call, keeps it only in the tab memory, and never writes it to storage', async () => {
    const d = deps();
    await ask(d);
    expect(d.run).toHaveBeenCalledWith('7', { provider: 'gemini', request: 'Move the temple' }, KEY, expect.any(AbortSignal));
    expect(getAiKey()).toBe(KEY);
    const stored = JSON.stringify({ ...window.localStorage }) + JSON.stringify({ ...window.sessionStorage });
    expect(stored).not.toContain(KEY);
  });

  it('starts from the planner key already in the tab, with its provider guessed', () => {
    setAiKey('sk-or-FAKE-0123456789');
    openAgentSheet(deps());
    expect($<HTMLInputElement>('#agent-key').value).toBe('sk-or-FAKE-0123456789');
    expect($<HTMLSelectElement>('#agent-provider').value).toBe('openrouter');
    expect($<HTMLInputElement>('#agent-key').type).toBe('password');
    // A provider key is not an account password: the browser must not offer to save or fill it (AI-BYOK-01).
    expect($<HTMLInputElement>('#agent-key').getAttribute('autocomplete')).toBe('off');
  });

  it('nothing is sent without a key or a request', async () => {
    const d = deps();
    openAgentSheet(d);
    $<HTMLTextAreaElement>('#agent-request').value = 'x';
    $<HTMLButtonElement>('#agent-ask').click();
    await flush();
    expect(d.run).not.toHaveBeenCalled();
    expect($('#agent-key').getAttribute('aria-invalid')).toBe('true');
  });

  it('a 404 says the AI is not available and turns the entry point off', async () => {
    const d = deps({ run: vi.fn(async () => { throw new ApiError(404, 'not_found'); }) });
    await ask(d);
    expect($('#agent-run-error').textContent).toBe('Asking the AI is not available right now.');
    expect(d.onOff).toHaveBeenCalled();
  });

  it('a refused key says so and keeps the request typed', async () => {
    const d = deps({ run: vi.fn(async () => { throw new ApiError(502, 'ai_provider_error', 'x', [], null, null, null, 'auth'); }) });
    await ask(d, 'Keep this');
    expect($('#agent-run-error').textContent).toMatch(/did not accept the key/);
    expect($<HTMLTextAreaElement>('#agent-request').value).toBe('Keep this');
    expect($<HTMLButtonElement>('#agent-ask').disabled).toBe(false);
  });
});

describe('the proposal', () => {
  it('lists each change in words with the trip\'s names, the reasons and the answer, all as text', async () => {
    await ask(deps());
    const ops = [...document.querySelectorAll('.te-agent-op-text')].map((n) => n.textContent);
    expect(ops).toEqual([
      `Move “Temple ${HOSTILE}” from Mon 1 Mar in Kyoto to Tue 2 Mar in Kyoto`,
      `Add “Market ${HOSTILE}” to Tue 2 Mar in Kyoto at 12:00`,
    ]);
    expect($('.te-agent-title').textContent).toBe('Proposal: 2 changes');
    expect($('.te-agent-why').textContent).toBe(`Balance the days ${HOSTILE}`);
    expect($('.te-agent-final').textContent).toBe(`Done ${HOSTILE}`);
    expect(document.querySelector('.jp-sheet img')).toBeNull();
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('one filled button: Apply of the waiting proposal; Ask turns secondary', async () => {
    await ask(deps());
    expect(document.querySelectorAll('.jp-sheet .btn-primary')).toHaveLength(1);
    expect($('.te-agent-accept').classList.contains('btn-primary')).toBe(true);
    expect($('#agent-ask').classList.contains('btn-secondary')).toBe(true);
    expect($('#agent-ask').textContent).toBe('Ask again');
  });

  it('Apply sends the waiting edits first, applies, reloads the trip and closes', async () => {
    const d = deps();
    await ask(d);
    $<HTMLButtonElement>('.te-agent-accept').click();
    await flush();
    await flush();
    expect(d.order).toEqual(['settle', 'accept', 'reload']);
    expect(d.accept).toHaveBeenCalledWith(5);
    expect(document.querySelector('.jp-sheet')).toBeNull();
  });

  it('a reload that fails after a saved Apply says it was saved, keeps the proposal applied and offers no second Apply', async () => {
    const d = deps({ reload: vi.fn(async () => { throw new Error('offline'); }) });
    await ask(d);
    $<HTMLButtonElement>('.te-agent-accept').click();
    await flush();
    await flush();
    expect(d.accept).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.jp-sheet')).not.toBeNull();
    expect($('.te-agent-state').textContent).toBe('Applied');
    expect($('.te-agent-message').textContent).toBe('Applied and saved, but the trip could not be reloaded. Refresh the page to see the changes.');
    expect(document.querySelector('.te-agent-accept')).toBeNull();
    expect(document.querySelector('.te-agent-reject')).toBeNull();
  });

  it('the saved-but-not-reloaded message exists in Spanish too', async () => {
    const { es } = await import('@/i18n/catalog/es/editor');
    expect((es as Record<string, unknown>)['editor.agent.appliedReloadFailed']).toMatch(/guardada.*Actualizá la página/);
  });

  it('a stale proposal is closed with the reason, the trip reloads, and Apply is gone', async () => {
    const d = deps({ accept: vi.fn(async () => { throw new ApiError(409, 'stale_trip'); }) });
    await ask(d);
    $<HTMLButtonElement>('.te-agent-accept').click();
    await flush();
    await flush();
    expect($('.te-agent-message').textContent).toMatch(/changed since this proposal/);
    expect(document.querySelector('.te-agent-accept')).toBeNull();
    expect($('.te-agent-state').textContent).toBe('Closed');
    expect(d.reload).toHaveBeenCalled();
  });

  it('Discard sends nothing and says nothing changed', async () => {
    const d = deps();
    await ask(d);
    $<HTMLButtonElement>('.te-agent-reject').click();
    expect(d.accept).not.toHaveBeenCalled();
    expect(d.settle).not.toHaveBeenCalled();
    expect($('.te-agent-message').textContent).toBe('Discarded. Nothing changed.');
    expect($('.te-agent-state').textContent).toBe('Discarded');
  });

  it('a run with no proposal says so; earlier runs of this page stay listed for this trip', async () => {
    const d = deps({ run: vi.fn().mockResolvedValueOnce(runAnswer(proposal(5))).mockResolvedValueOnce(runAnswer(null, null)) });
    await ask(d);
    document.querySelectorAll('.jp-sheet').forEach((n) => n.remove());
    await ask(d, 'Again');
    const runs = document.querySelectorAll('.te-agent-run');
    expect(runs).toHaveLength(2);
    expect(runs[0]!.textContent).toContain('The AI proposed no changes.');
  });
});

describe('the entry point in the editor', () => {
  const BODY = (() => {
    const html = readFileSync(resolve(__dirname, '..', 'trip-edit.html'), 'utf8');
    return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
  })();
  function editorDeps(available: boolean): EditorDeps {
    const noop = vi.fn(async () => ({}));
    return {
      api: new Proxy({}, { get: () => noop }) as unknown as EditorDeps['api'],
      fetchTrip: vi.fn(async () => API_TRIP),
      makeTrip: vi.fn(async () => API_TRIP),
      createSearch: () => new PlaceSearch({ search: async () => [] }),
      account: () => 'sub-1',
      agentAvailable: vi.fn(async () => available),
    };
  }
  let app: ReturnType<typeof mountEditor> | null = null;
  beforeEach(() => {
    document.body.innerHTML = BODY;
    window.history.replaceState(null, '', '/tplan/trip-edit.html?tripId=7#route');
  });
  afterEach(() => { app?.dispose(); app = null; document.body.innerHTML = ''; });

  it('hidden until the server says the agent is on, then shown', async () => {
    app = mountEditor({ trip: API_TRIP }, editorDeps(true));
    expect($('#te-tool-agent').hidden).toBe(true);
    await flush();
    expect($('#te-tool-agent').hidden).toBe(false);
  });

  it('stays hidden while the agent is off', async () => {
    app = mountEditor({ trip: API_TRIP }, editorDeps(false));
    await flush();
    expect($('#te-tool-agent').hidden).toBe(true);
  });

  it('stays hidden for a viewer, who could not apply a proposal', async () => {
    const viewerTrip = { ...API_TRIP, role: 'viewer' } as ApiTrip;
    app = mountEditor({ trip: viewerTrip }, editorDeps(true));
    await flush();
    expect($('#te-tool-agent').hidden).toBe(true);
  });
});
