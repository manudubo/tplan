/**
 * "Ask AI": the review and accept sheet of the planner agent (round 3 item 2; backend routes/agent.ts, off unless
 * AI_AGENT_ENABLED). The editor opens it from its tools only when the server says the agent is on (availability.ts).
 *
 * The person asks in their words with their own provider key. The key is the one the "Plan with AI" dialog already
 * uses: the tab's memory (modules/ai/keyStore.ts) or, when they chose so there, the key remembered on this device
 * (modules/ai/rememberedKey.ts, read only). This sheet keeps it nowhere new: it goes in the X-AI-Key header of the one run
 * request (api/client.ts) and back into the tab's memory, as the planner does.
 *
 * Each run shows what the AI said and its proposal: every change in words (describe.ts), the reasons, and two
 * actions. Apply sends the editor's waiting changes first, then asks the server to apply the proposal all or nothing,
 * then loads the trip again. Discard sends nothing (the API has no reject; a proposal expires by itself after 24 hours)
 * and only marks it here. The runs of this page stay listed while the page is open, for this trip only.
 *
 * Text from the model (its answer, the reasons, names and notes it proposes) and the trip's own names are untrusted:
 * every string goes in with textContent (ui/h.ts), never as markup.
 */

import { t } from '@/i18n';
import { openSheet, type SheetHandle } from '@/modules/sheet';
import { AI_PROVIDERS, providerById, type AiProviderId } from '@/data/aiProviders';
import { getAiKey, setAiKey } from '@/modules/ai/keyStore';
import { detectProvider, loadRememberedKey } from '@/modules/ai/rememberedKey';
import { isAiRememberEnabled } from '@/modules/aiRememberFlag';
import type { AgentProposal, AgentProviderId, acceptAgentProposal, runPlannerAgent } from '@/api/client';
import { h, announce } from '../ui/h';
import { field } from '../ui/fields';
import type { ETrip } from '../model';
import {
  DEFAULT_MAX_REQUEST_CHARS,
  acceptFailure,
  checkAsk,
  describeOp,
  noProposalText,
  proposalTitle,
  runFailure,
  type ProposalState,
} from './describe';

export interface AgentPanelDeps {
  tripId: string;
  /** The trip as the editor holds it now (names of places and days). */
  trip: () => ETrip;
  account: () => string | undefined;
  run: typeof runPlannerAgent;
  accept: typeof acceptAgentProposal;
  /** Send what the editor has waiting and wait for it, so a proposal is applied on top of the person's own edits. */
  settle: () => Promise<void>;
  /** Load the trip again from the server into the editor. */
  reload: () => Promise<void>;
  /** The server answered 404 to a run: the agent was turned off since. */
  onOff: () => void;
  /** The providers the server takes (GET /agent/status); all of the planner's when absent. */
  providers?: readonly AgentProviderId[];
  maxRequestChars?: number;
  opener?: HTMLElement | null;
}

export interface RunEntry {
  runId: number;
  status: string;
  final: string | null;
  proposal: AgentProposal | null;
  state: ProposalState;
  message: string | null;
}

/** The state of a proposal in words (never by colour alone, ui-standards.md). */
const STATE_LABEL = {
  pending: 'editor.agent.state.pending',
  applying: 'editor.agent.state.applying',
  accepted: 'editor.agent.state.accepted',
  rejected: 'editor.agent.state.rejected',
  closed: 'editor.agent.state.closed',
} as const satisfies Record<ProposalState, string>;

/** The runs asked from this page, per trip, newest first. Memory only: gone with the page. */
const history = new Map<string, RunEntry[]>();

export function __resetAgentHistoryForTests(): void {
  history.clear();
}

const KEY_INPUT_ATTRS = {
  autocapitalize: 'off',
  autocorrect: 'off',
  spellcheck: 'false',
  'data-lpignore': 'true',
  'data-1p-ignore': 'true',
  'data-form-type': 'other',
} as const;

/** The newest proposal still waiting: its Apply is the one filled button of the sheet (controls.md, one primary). */
function primaryRunId(entries: readonly RunEntry[]): number | null {
  return entries.find((e) => e.proposal !== null && e.state === 'pending')?.runId ?? null;
}

export function openAgentSheet(deps: AgentPanelDeps): SheetHandle {
  const maxChars = deps.maxRequestChars ?? DEFAULT_MAX_REQUEST_CHARS;
  const entries = history.get(deps.tripId) ?? [];
  history.set(deps.tripId, entries);
  const offered = AI_PROVIDERS.filter((p) => !deps.providers || deps.providers.includes(p.id));
  const choices = offered.length > 0 ? offered : AI_PROVIDERS;

  // ---- the question: provider, key, request ----------------------------------------------------------------
  const account = deps.account() ?? '';
  const saved = account && isAiRememberEnabled() ? loadRememberedKey(account) : null;
  if (saved && getAiKey() === '') setAiKey(saved.key);

  const provider = h('select', { id: 'agent-provider', name: 'agent-provider' });
  for (const p of choices) provider.append(h('option', { value: p.id, text: p.label }));
  const guess: AiProviderId | null = saved?.provider ?? detectProvider(getAiKey());
  if (guess && choices.some((p) => p.id === guess)) provider.value = guess;

  const key = h('input', { type: 'password', id: 'agent-key', name: 'agent-provider-secret', autocomplete: 'off', attrs: KEY_INPUT_ATTRS });
  key.value = getAiKey();
  key.addEventListener('input', () => {
    const found = detectProvider(key.value);
    if (found && choices.some((p) => p.id === found)) provider.value = found;
  });

  const request = h('textarea', {
    id: 'agent-request',
    name: 'agent-request',
    rows: 4,
    maxLength: maxChars,
    placeholder: t('editor.agent.requestPlaceholder'),
  });
  const count = h('p', { class: 'form-hint te-agent-count', id: 'agent-request-count', attrs: { 'aria-live': 'off' } });
  const syncCount = (): void => {
    count.textContent = t('editor.agent.requestCount', { n: request.value.length, max: maxChars });
  };
  request.addEventListener('input', syncCount);
  syncCount();

  const fProvider = field(t('editor.agent.provider'), provider);
  const fKey = field(t('editor.agent.key'), key, { hint: t('editor.agent.keyHint') });
  const fRequest = field(t('editor.agent.request'), request);
  fRequest.el.append(count);

  const progress = h('p', { class: 'te-agent-progress', id: 'agent-progress', hidden: true, attrs: { role: 'status' } });
  const runError = h('p', { class: 'field-error te-agent-error', id: 'agent-run-error', hidden: true, attrs: { role: 'alert' } });
  const list = h('ol', { class: 'te-agent-runs', id: 'agent-runs', attrs: { 'aria-label': t('editor.agent.title') } });

  const body = h('div', { class: 'te-agent' },
    h('p', { class: 'te-agent-lead', id: 'agent-lead', text: t('editor.agent.lead') }),
    h('form', { class: 'te-agent-form', id: 'agent-form', noValidate: true, on: { submit: (e) => { e.preventDefault(); void ask(); } } },
      fProvider.el,
      fKey.el,
      fRequest.el,
    ),
    progress,
    runError,
    list,
  );

  const stopBtn = h('button', { type: 'button', class: 'btn btn-secondary', id: 'agent-stop', text: t('editor.agent.stop'), hidden: true });
  const askBtn = h('button', { type: 'button', class: 'btn btn-primary', id: 'agent-ask', text: t('editor.agent.ask') });
  const footer = h('div', { class: 'te-agent-footer' }, stopBtn, askBtn);

  let running: AbortController | null = null;
  let closed = false;

  const sheet = openSheet({
    title: t('editor.agent.title'),
    body,
    footer,
    describedBy: 'agent-lead',
    opener: deps.opener ?? null,
    className: 'te-agent-sheet',
    // Closing while the AI works stops the wait (the run's answer is then not shown); nothing in the trip changes.
    onClose: () => {
      closed = true;
      running?.abort();
    },
    initialFocus: () => (key.value ? request : key),
  });

  // ---- asking --------------------------------------------------------------------------------------------
  function setRunning(on: boolean): void {
    for (const c of [provider, key, request]) c.disabled = on;
    askBtn.disabled = on;
    askBtn.textContent = on ? t('editor.agent.asking') : entries.length > 0 ? t('editor.agent.askAgain') : t('editor.agent.ask');
    stopBtn.hidden = !on;
    progress.hidden = !on;
    progress.textContent = on ? t('editor.agent.askingNote') : '';
  }

  function showRunError(text: string | null): void {
    runError.textContent = text ?? '';
    runError.hidden = !text;
  }

  async function ask(): Promise<void> {
    if (running) return;
    showRunError(null);
    const problems = checkAsk({ key: key.value, request: request.value }, maxChars);
    fKey.setError(problems.key ?? null);
    fRequest.setError(problems.request ?? null);
    if (problems.key) { key.focus(); return; }
    if (problems.request) { request.focus(); return; }

    const chosen = providerById(provider.value) ?? choices[0]!;
    const apiKey = key.value.trim();
    setAiKey(apiKey); // the tab's memory, shared with "Plan with AI"; never written anywhere else
    const controller = new AbortController();
    running = controller;
    setRunning(true);
    try {
      const out = await deps.run(deps.tripId, { provider: chosen.id as AgentProviderId, request: request.value.trim() }, apiKey, controller.signal);
      if (closed) return;
      entries.unshift({
        runId: out.run.id,
        status: out.run.status,
        final: out.run.final,
        proposal: out.proposal,
        state: out.proposal ? out.proposal.status === 'pending' ? 'pending' : 'closed' : 'closed',
        message: out.proposal ? null : noProposalText(out.run.status),
      });
      render();
      announce(out.proposal ? proposalTitle(out.proposal.ops.length) : noProposalText(out.run.status));
      list.querySelector<HTMLElement>('.te-agent-run h3')?.focus({ preventScroll: false });
    } catch (err) {
      if (closed) return;
      if (controller.signal.aborted) {
        showRunError(t('editor.agent.stopped'));
      } else {
        const failure = runFailure(err, chosen.label);
        showRunError(failure.text);
        if (failure.off) deps.onOff();
      }
    } finally {
      if (running === controller) running = null;
      if (!closed) setRunning(false);
    }
  }

  askBtn.addEventListener('click', () => void ask());
  stopBtn.addEventListener('click', () => running?.abort());

  // ---- the runs and their proposals ---------------------------------------------------------------------------
  function stateLabel(state: ProposalState): string {
    return t(STATE_LABEL[state]);
  }

  function renderEntry(entry: RunEntry, primary: boolean): HTMLElement {
    const item = h('li', { class: 'te-agent-run', key: String(entry.runId), attrs: { 'data-state': entry.state } });
    if (entry.final) {
      item.append(
        h('p', { class: 'te-agent-label', text: t('editor.agent.answer') }),
        h('p', { class: 'te-agent-final', text: entry.final }),
      );
    }
    const proposal = entry.proposal;
    if (proposal) {
      const trip = deps.trip();
      item.append(
        h('div', { class: 'te-agent-head' },
          h('h3', { class: 'te-h3 te-agent-title', text: proposalTitle(proposal.ops.length), tabIndex: -1 }),
          h('span', { class: 'te-agent-state', text: stateLabel(entry.state) }),
        ),
      );
      const ops = h('ul', { class: 'te-agent-ops' });
      for (const op of proposal.ops) {
        const view = describeOp(op, trip);
        const row = h('li', { class: 'te-agent-op', attrs: { 'data-op': op.op, 'data-known': String(view.known) } },
          h('span', { class: 'te-agent-op-text', text: view.text }));
        if (view.details.length > 0) {
          row.append(h('ul', { class: 'te-agent-op-details' }, ...view.details.map((d) => h('li', { text: d }))));
        }
        ops.append(row);
      }
      item.append(ops);
      if (proposal.rationales.length > 0) {
        item.append(
          h('p', { class: 'te-agent-label', text: t('editor.agent.why') }),
          ...proposal.rationales.map((r) => h('p', { class: 'te-agent-why', text: r })),
        );
      }
      if (entry.state === 'pending' || entry.state === 'applying') {
        const applying = entry.state === 'applying';
        const acceptBtn = h('button', {
          type: 'button',
          class: `btn ${primary ? 'btn-primary' : 'btn-secondary'} te-agent-accept`,
          text: applying ? t('editor.agent.applying') : t('editor.agent.accept'),
          disabled: applying,
          on: { click: () => void apply(entry) },
        });
        const rejectBtn = h('button', {
          type: 'button',
          class: 'btn btn-secondary te-agent-reject',
          text: t('editor.agent.reject'),
          disabled: applying,
          on: { click: () => discard(entry) },
        });
        item.append(h('div', { class: 'te-agent-actions' }, rejectBtn, acceptBtn));
      }
    }
    if (entry.message) item.append(h('p', { class: 'te-agent-message', attrs: { role: 'status' }, text: entry.message }));
    return item;
  }

  function render(): void {
    const primary = primaryRunId(entries);
    list.replaceChildren(...entries.map((e) => renderEntry(e, e.runId === primary)));
    // One filled button in the sheet: Ask is filled only while no proposal waits for an answer.
    askBtn.classList.toggle('btn-primary', primary === null);
    askBtn.classList.toggle('btn-secondary', primary !== null);
    if (!running) askBtn.textContent = entries.length > 0 ? t('editor.agent.askAgain') : t('editor.agent.ask');
  }

  function discard(entry: RunEntry): void {
    entry.state = 'rejected';
    entry.message = t('editor.agent.rejected');
    render();
    announce(t('editor.agent.rejected'));
  }

  async function apply(entry: RunEntry): Promise<void> {
    if (!entry.proposal || entry.state !== 'pending') return;
    entry.state = 'applying';
    entry.message = null;
    render();
    try {
      await deps.settle();
      await deps.accept(entry.proposal.id);
    } catch (err) {
      const failure = acceptFailure(err);
      entry.state = failure.state;
      entry.message = failure.text;
      if (failure.reload) await deps.reload().catch(() => undefined);
      if (!closed) render();
      return;
    }
    // Once accept answered, the changes are saved: a failed reload only means the editor shows the old trip, so it gets
    // its own message and never brings Apply back (a second Apply would answer "already applied").
    entry.state = 'accepted';
    entry.message = t('editor.agent.applied');
    try {
      await deps.reload();
    } catch {
      entry.message = t('editor.agent.appliedReloadFailed');
      announce(t('editor.agent.appliedReloadFailed'));
      if (!closed) render();
      return;
    }
    announce(t('editor.agent.announceApplied'));
    sheet.close();
  }

  render();
  return sheet;
}
