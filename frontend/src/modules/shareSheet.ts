/**
 * The share sheet (WP-16, P13): one place, three states, in plain words.
 *
 *   Private          only you can open it
 *   Link to view     anyone with the link can look at it, nobody can change anything
 *   Invite to edit   only the people you invite; for each one, edit or only look
 *
 * The current state is written (a "Current setting" tag and one sentence that says who can open the trip now); a
 * change is confirmed with a status message in a live region; turning a private trip into a public link asks first, in
 * the sheet, with the safe answer focused. It uses the share calls that already exist (PATCH /trips/:id with
 * `is_public`, which also replaces the link, and the collaborator calls of the editor's people panel) and mounts that
 * same panel for the people, so the invite, role, resend, remove and ownership-offer behaviour is the one the editor has.
 *
 * The model of the three states over two facts the server keeps (is the link on, how many people are invited):
 *  - the link on: "Link to view" is the current state (people invited too: said in the sentence, panel shown);
 *  - the link off and somebody invited: "Invite to edit";
 *  - neither: "Private". "Private" is not offered while people are invited: remove them first, in words.
 * Choosing "Invite to edit" turns the link off (a restriction: no confirmation, the status says so); choosing "Link to
 * view" turns it on after the confirmation; choosing "Private" turns the link off.
 *
 * Lazy: the dashboard loads this only when Share is pressed. Everything user-supplied goes in as text.
 */

import '@/i18n/areas/collab';
import '@/styles/trip-edit-share.css';
import '@/styles/share-sheet.css';
import { plural, t, type MessageKey } from '@/i18n';
import { getCollaborators, inviteCollaborator, offerTransfer, cancelTransfer, removeCollaborator, resendInvitation, updateCollaboratorRole, updateTrip, type ApiCollaboratorList } from '@/api/client';
import { classifyFailure, failureText } from '@/modules/failure';
import { copyText } from '@/modules/share';
import { inviteLinksApi } from '@/modules/inviteLinks';
import { openSheet, type SheetHandle } from '@/modules/sheet';
import { mountCollaboratorsPanel } from '@/pages/trip-edit/views/collaboratorsPanel';
import type { CollaboratorsApi } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

export type ShareMode = 'private' | 'link' | 'invite';

const WORDS: Record<ShareMode, { title: MessageKey; help: MessageKey }> = {
  private: { title: 'share.private', help: 'share.private.help' },
  link: { title: 'share.link', help: 'share.link.help' },
  invite: { title: 'share.invite', help: 'share.invite.help' },
};

/** The two facts the server keeps, and what the person has opened ("Invite to edit" before anybody is invited). */
export function currentMode(isPublic: boolean, invited: number, opened: boolean = false): ShareMode {
  if (isPublic) return 'link';
  if (invited > 0 || opened) return 'invite';
  return 'private';
}

/** The one sentence that says who can open the trip now. */
export function summaryText(isPublic: boolean, invited: number, mode: ShareMode): string {
  if (isPublic && invited > 0) return plural('share.summary.linkAndInvite', invited);
  if (isPublic) return t('share.summary.link');
  if (invited > 0) return plural('share.summary.invite', invited);
  return mode === 'invite' ? t('share.summary.inviteNone') : t('share.summary.private');
}

export interface ShareApi {
  /** Turn the public link on or off. Off replaces the address, so an old link never works again. Returns the trip's new state. */
  setPublic(tripId: string, isPublic: boolean): Promise<{ is_public: boolean; public_slug: string | null }>;
  collaborators: CollaboratorsApi;
}

export const realShareApi: ShareApi = {
  setPublic: (tripId, isPublic) => updateTrip(tripId, { is_public: isPublic }),
  collaborators: {
    list: getCollaborators,
    invite: inviteCollaborator,
    setRole: updateCollaboratorRole,
    resend: resendInvitation,
    offerTransfer,
    cancelTransfer,
    remove: removeCollaborator,
    links: inviteLinksApi(),
  },
};

export interface ShareSheetOptions {
  trip: Pick<ApiTrip, 'id' | 'name' | 'is_public' | 'public_slug'>;
  opener: HTMLElement | null;
  /** The share state changed on the server (called once, when the sheet closes). */
  onChanged?: () => void;
  api?: ShareApi;
  /** Where the public page lives, from a slug (tests pass their own). */
  publicUrl?: (slug: string) => string;
}

let openShare: SheetHandle | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function openShareSheet(options: ShareSheetOptions): SheetHandle | null {
  if (openShare) return openShare;
  const { trip, opener } = options;
  const api = options.api ?? realShareApi;
  const publicUrl = options.publicUrl ?? ((slug: string) => new URL(`trip.html?slug=${encodeURIComponent(slug)}`, location.href).href);

  let isPublic = trip.is_public;
  let slug: string | null = trip.public_slug;
  let invited = 0;
  let opened = false; // "Invite to edit" chosen before anybody is invited
  let busy = false;
  let changed = false;
  let peopleKnown = false;
  let panel: ReturnType<typeof mountCollaboratorsPanel> | null = null;

  // ---- parts ------------------------------------------------------------------------------------------
  const body = el('div', 'share-sheet');
  const summary = el('p', 'share-summary');
  summary.id = 'share-summary';
  const status = el('p', 'form-hint share-status');
  status.id = 'share-status';
  status.setAttribute('role', 'status');

  const group = el('fieldset', 'share-options');
  group.append(el('legend', 'share-legend', t('share.legend')));

  interface Option { mode: ShareMode; input: HTMLInputElement; current: HTMLElement; help: HTMLElement; label: HTMLElement }
  const options3: Option[] = (['private', 'link', 'invite'] as const).map((mode) => {
    const label = el('label', 'share-option');
    label.id = `share-option-${mode}`;
    const input = el('input');
    input.type = 'radio';
    input.name = 'share-mode';
    input.value = mode;
    input.id = `share-mode-${mode}`;
    const text = el('span', 'share-option-text');
    const title = el('span', 'share-option-title', t(WORDS[mode].title));
    const current = el('span', 'share-option-current', t('share.current'));
    current.hidden = true;
    const help = el('span', 'share-option-help', t(WORDS[mode].help));
    help.id = `share-help-${mode}`;
    input.setAttribute('aria-describedby', help.id);
    const head = el('span', 'share-option-head');
    head.append(title, current);
    text.append(head, help);
    label.append(input, text);
    group.append(label);
    return { mode, input, current, help, label };
  });
  const optionOf = (mode: ShareMode): Option => options3.find((o) => o.mode === mode)!;

  // The link, shown while the link is on.
  const linkBox = el('div', 'share-link');
  linkBox.id = 'share-link';
  linkBox.hidden = true;
  const linkLabel = el('label', 'share-link-label', t('share.linkLabel'));
  linkLabel.htmlFor = 'share-link-input';
  const linkInput = el('input', 'te-link-input');
  linkInput.type = 'text';
  linkInput.readOnly = true;
  linkInput.id = 'share-link-input';
  linkInput.addEventListener('focus', () => linkInput.select());
  const copy = el('button', 'btn btn-secondary', t('share.copy'));
  copy.type = 'button';
  copy.id = 'share-copy';
  const linkRow = el('div', 'te-link-row');
  linkRow.append(linkInput, copy);
  linkBox.append(linkLabel, linkRow);

  // The explicit confirmation before a private trip gets a public link.
  const confirmBox = el('div', 'share-confirm');
  confirmBox.id = 'share-confirm';
  confirmBox.hidden = true;
  confirmBox.setAttribute('role', 'group');
  confirmBox.setAttribute('aria-labelledby', 'share-confirm-title');
  confirmBox.setAttribute('aria-describedby', 'share-confirm-body');
  const confirmTitle = el('strong', undefined, t('share.confirm.title'));
  confirmTitle.id = 'share-confirm-title';
  const confirmBody = el('p', undefined, t('share.confirm.body'));
  confirmBody.id = 'share-confirm-body';
  const keep = el('button', 'btn btn-secondary', t('share.confirm.no'));
  keep.type = 'button';
  keep.id = 'share-confirm-no';
  const turnOn = el('button', 'btn btn-primary', t('share.confirm.yes'));
  turnOn.type = 'button';
  turnOn.id = 'share-confirm-yes';
  const confirmRow = el('div', 'share-confirm-actions');
  confirmRow.append(keep, turnOn);
  confirmBox.append(confirmTitle, confirmBody, confirmRow);

  const peopleHost = el('div', 'share-people');
  peopleHost.id = 'share-people';
  peopleHost.hidden = true;

  body.append(summary, group, confirmBox, linkBox, status, peopleHost);

  const done = el('button', 'btn btn-primary', t('share.done'));
  done.type = 'button';
  done.id = 'share-done';

  // ---- rendering --------------------------------------------------------------------------------------
  // The status line is the live region and sits inside the sheet: while a modal sheet is open the page behind is inert,
  // so a live region out there would not be read.
  const say = (text: string): void => {
    status.textContent = text;
  };

  const mode = (): ShareMode => currentMode(isPublic, invited, opened);

  function render(): void {
    const m = mode();
    // Until the people are counted a private trip cannot be told from one with invitations: nothing is marked yet.
    const known = peopleKnown || isPublic;
    for (const o of options3) {
      o.input.checked = known && o.mode === m;
      o.current.hidden = !(known && o.mode === m);
      o.label.classList.toggle('is-current', known && o.mode === m);
      o.input.disabled = busy || !known;
    }
    const priv = optionOf('private');
    const blocked = invited > 0;
    priv.input.disabled = busy || blocked || !known;
    priv.input.setAttribute('aria-disabled', String(blocked));
    priv.help.textContent = blocked ? t('share.private.blocked') : t('share.private.help');
    summary.textContent = peopleKnown ? summaryText(isPublic, invited, m) : '';
    linkBox.hidden = !isPublic;
    if (isPublic) {
      if (slug) {
        linkInput.value = publicUrl(slug);
        linkRow.hidden = false;
      } else {
        linkInput.value = '';
        linkRow.hidden = true;
        status.textContent = t('share.linkMaking');
      }
    }
    peopleHost.hidden = !(m === 'invite' || invited > 0);
    group.setAttribute('aria-busy', String(busy));
  }

  function mountPanel(): void {
    if (panel) return;
    // Counting the people from the panel's own calls: after an invitation, a removal or a hand-over the sentence follows.
    const refresh = async <T>(call: Promise<T>): Promise<T> => {
      const result = await call;
      void count();
      return result;
    };
    const wrapped: CollaboratorsApi = {
      list: (id) => api.collaborators.list(id),
      invite: (id, email, role) => refresh(api.collaborators.invite(id, email, role)),
      setRole: (id, who, role) => api.collaborators.setRole(id, who, role),
      resend: (id, who) => api.collaborators.resend(id, who),
      offerTransfer: (id, who) => refresh(api.collaborators.offerTransfer(id, who)),
      cancelTransfer: (id) => refresh(api.collaborators.cancelTransfer(id)),
      remove: (id, who) => refresh(api.collaborators.remove(id, who)),
      links: api.collaborators.links,
    };
    panel = mountCollaboratorsPanel(wrapped, trip.id, () => trip.name);
    const heading = el('h3', 'te-h3 share-people-heading', t('share.people'));
    peopleHost.append(heading, panel.el);
  }

  async function count(): Promise<void> {
    try {
      const list: ApiCollaboratorList = await api.collaborators.list(trip.id);
      invited = list.collaborators.length;
      peopleKnown = true;
      if (invited > 0) opened = true;
    } catch {
      peopleKnown = true; // the panel below says it could not load the people; the link part still works
    }
    render();
  }

  // ---- changes ----------------------------------------------------------------------------------------
  async function setLink(on: boolean, after: string): Promise<boolean> {
    busy = true;
    render();
    say(t('share.saving'));
    try {
      const updated = await api.setPublic(trip.id, on);
      isPublic = updated.is_public;
      slug = updated.public_slug;
      changed = true;
      busy = false;
      render();
      say(after);
      return true;
    } catch (err) {
      busy = false;
      render();
      say(`${failureText(classifyFailure(err))} ${t('share.failed')}`);
      return false;
    }
  }

  function hideConfirm(): void {
    confirmBox.hidden = true;
  }

  async function choose(next: ShareMode): Promise<void> {
    if (busy) return;
    const was = mode();
    if (next === was) return;
    hideConfirm();
    if (next === 'link') {
      // Over-sharing: ask first, here, with the safe answer focused. Nothing is sent until "Turn on the link".
      render(); // put the radio back on the current setting
      confirmBox.hidden = false;
      keep.focus();
      // WebKit focuses the radio a tapped label belongs to AFTER the change event, taking the focus back: say it again
      // once that default action is done (a no-op where the first call already held).
      setTimeout(() => { if (!confirmBox.hidden && document.activeElement !== keep) keep.focus(); }, 0);
      return;
    }
    if (next === 'private') {
      if (isPublic) await setLink(false, t('share.done.private'));
      else {
        opened = false;
        render();
        say(t('share.done.private'));
      }
      return;
    }
    // Invite to edit
    opened = true;
    mountPanel();
    if (isPublic) {
      const ok = await setLink(false, t('share.done.invite'));
      if (!ok) opened = invited > 0;
    } else {
      render();
      say(t('share.done.inviteOpen'));
    }
    render();
  }

  for (const o of options3) o.input.addEventListener('change', () => { void choose(o.mode); });
  keep.addEventListener('click', () => {
    hideConfirm();
    optionOf(mode()).input.focus();
    say(summary.textContent ?? '');
  });
  turnOn.addEventListener('click', () => {
    hideConfirm();
    void setLink(true, t('share.done.link')).then((ok) => {
      if (ok) optionOf('link').input.focus();
      else optionOf(mode()).input.focus();
    });
  });
  copy.addEventListener('click', () => {
    void copyText(linkInput.value).then((ok) => {
      say(ok ? t('share.copied') : t('share.copyFailed'));
      if (!ok) { linkInput.focus(); linkInput.select(); }
    });
  });

  // ---- open -------------------------------------------------------------------------------------------
  const sheet = openSheet({
    title: t('share.title', { name: trip.name }),
    body,
    footer: done,
    role: 'dialog',
    opener,
    canClose: () => !busy,
    initialFocus: () => optionOf(mode()).input,
    onClose: () => {
      openShare = null;
      panel?.destroy();
      panel = null;
      if (changed) options.onChanged?.();
    },
  });
  sheet.element.id = 'share-sheet';
  openShare = sheet;
  done.addEventListener('click', () => sheet.close());

  render();
  if (!isPublic) say(t('editor.collab.loading'));
  void count().then(() => {
    if (status.textContent === t('editor.collab.loading')) say('');
    if (invited > 0 || opened) mountPanel();
    render();
  });
  return sheet;
}
