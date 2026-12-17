/**
 * Collaborators panel (COLLAB-01, COLLAB-02), shown to the OWNER only in the "Review and share" step.
 *
 * Invite a registered person by e-mail with a role, change a role, remove someone, send an expired invitation again,
 * and hand the trip over to an accepted member (a two-step offer: nothing changes until they accept). The server
 * answers an invitation the same way for any address, so the message here never says whether the person has an
 * account. All state is written in words (role, "Pending", "Expired", "Ownership offer sent"), never by colour alone.
 */

import '@/i18n/areas/collab';
import { formatDateTime, t as tr } from '@/i18n';
import type { ApiCollaborator, ApiTransfer, CollaboratorLimit, InviteLink, InviteLinkRole } from '@/api/client';
import type { InviteLinksApi } from '@/modules/inviteLinks';
import { ROLE_HELP, ROLE_LABEL, type CollaboratorRole } from '@/modules/collaboration';
import { OFFER_DAYS, openTransferDialog } from '@/pages/transferDialog';
import { announce, h } from '../ui/h';
import type { CollaboratorsApi } from './types';
import { withFieldAttrs } from '@/modules/formAttrs';

const ROLES: CollaboratorRole[] = ['viewer', 'editor'];

/**
 * What the person is told after "Send invitation". Identical for every address; `emailed` comes from the server's switch
 * (InviteAnswer.notice), never from the address: "we e-mailed them" or "let them know yourself".
 */
export const inviteSentText = (emailed = false): string => tr(emailed ? 'editor.collab.inviteEmailed' : 'editor.collab.inviteSent');

/**
 * What the owner is told when an invitation or a Resend fails. A 409 says which ceiling was reached when the server
 * names it (`limit`, with `maximum`): this trip's people, or the owner's pending invitations across all trips.
 */
export function inviteErrorText(status: number | undefined, code?: string, limit?: CollaboratorLimit | null): string {
  if (status === 422 && code === 'invite_self') return tr('editor.collab.errSelf');
  if (status === 409 && limit?.maximum) {
    return tr(limit.limit === 'pending_invitations' ? 'editor.collab.err409Owner' : 'editor.collab.err409Trip', { max: limit.maximum });
  }
  if (status === 409) return tr('editor.collab.err409');
  if (status === 422) return tr('editor.collab.err422');
  if (status === 429) return tr('editor.collab.err429');
  if (status === 403) return tr('editor.collab.err403');
  return tr('editor.collab.errSend');
}

/** What the owner is told when the ownership offer could not be made. */
export function transferErrorText(err: unknown): string {
  const status = statusOf(err);
  if (status === 404) return tr('transfer.err404');
  if (status === 429) return tr('transfer.err429');
  return tr('transfer.errOther');
}

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number } | null)?.status;
}

function codeOf(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

function limitOf(err: unknown): CollaboratorLimit | null {
  return (err as { collaboratorLimit?: CollaboratorLimit | null } | null)?.collaboratorLimit ?? null;
}

/** The server's ceiling of live invite links on one trip (backend INVITE_LINK_LIMITS.perTrip). */
export const LIVE_LINKS_PER_TRIP = 20;

/** What the owner is told when an invite link could not be made. */
export function linkErrorText(err: unknown): string {
  const status = statusOf(err);
  if (status === 409 && codeOf(err) === 'invite_link_limit') return tr('editor.collab.linkErrLimit', { max: LIVE_LINKS_PER_TRIP });
  if (status === 429) return tr('editor.collab.linkErr429');
  if (status === 403) return tr('editor.collab.err403');
  return tr('editor.collab.linkErr');
}

/** One live link in words: role, uses and expiry ("Can edit · 0 of 1 uses · expires 31 Dec 2026"). */
export function linkRowText(link: InviteLink): string {
  const uses = link.max_uses === null
    ? tr('editor.collab.linkUsesAny', { used: link.uses })
    : tr('editor.collab.linkUsesOf', { used: link.uses, max: link.max_uses });
  return tr('editor.collab.linkRow', { role: ROLE_LABEL[link.role], uses, date: formatDateTime(new Date(link.expires_at), { dateStyle: 'medium' }) });
}

/**
 * The invite-link part of the panel (owner only, behind VITE_FEATURE_INVITE_LINK): pick a role, "Copy invite link" makes a
 * new link and copies it (the token is shown only in that answer, so a failed copy leaves it in a field to copy by hand),
 * and the live links are listed with "Revoke". Each press makes a new link: an old one cannot be shown again.
 */
function mountLinks(links: InviteLinksApi, tripId: string, say: (text: string) => void, isDestroyed: () => boolean): HTMLElement {
  let seq = 0;
  const role = h('select', { id: 'collab-link-role', name: 'link-role', class: 'input' },
    ...ROLES.map((r) => h('option', { value: r, text: ROLE_LABEL[r] })));
  role.setAttribute('aria-label', tr('editor.collab.linkRoleLabel'));
  const copy = h('button', { type: 'button', class: 'btn btn-secondary', id: 'collab-link-copy', text: tr('editor.collab.linkCopy') });
  const field = h('input', { type: 'text', id: 'collab-link-field', readOnly: true, hidden: true, attrs: { 'aria-label': tr('editor.collab.linkField') } });
  field.classList.add('input');
  const list = h('ul', { class: 'te-collab-list', id: 'collab-link-list', attrs: { 'aria-labelledby': 'collab-link-active' } });
  const activeTitle = h('p', { class: 'form-hint', id: 'collab-link-active', text: tr('editor.collab.linkActive'), hidden: true });
  const none = h('p', { class: 'form-hint', id: 'collab-link-none', text: tr('editor.collab.linkNone'), hidden: true });
  const loadNote = h('p', { class: 'form-hint', id: 'collab-link-load', hidden: true });

  function linkRow(link: InviteLink): HTMLElement {
    const text = linkRowText(link);
    const revoke = h('button', { type: 'button', class: 'btn btn-link btn-small', text: tr('editor.collab.linkRevoke'), attrs: { 'aria-label': tr('editor.collab.linkRevokeFor', { row: text }) } });
    revoke.addEventListener('click', () => {
      revoke.disabled = true;
      links.revoke(tripId, link.id)
        .then(() => { say(tr('editor.collab.linkRevoked')); void load(); })
        .catch(() => { revoke.disabled = false; say(tr('editor.collab.linkRevokeFailed')); });
    });
    return h('li', { class: 'te-collab-row' },
      h('div', { class: 'te-collab-who' }, h('span', { text })),
      h('div', { class: 'te-collab-actions' }, revoke));
  }

  async function load(): Promise<void> {
    const mine = ++seq;
    try {
      const live = await links.list(tripId);
      if (isDestroyed() || mine !== seq) return;
      list.replaceChildren(...live.map(linkRow));
      activeTitle.hidden = live.length === 0;
      none.hidden = live.length > 0;
      loadNote.hidden = true;
    } catch {
      if (isDestroyed() || mine !== seq) return;
      loadNote.textContent = tr('editor.collab.linksLoadFailed');
      loadNote.hidden = false;
    }
  }

  copy.addEventListener('click', () => {
    copy.disabled = true;
    field.hidden = true;
    field.value = '';
    links.create(tripId, role.value as InviteLinkRole)
      .then(async (made) => {
        const url = links.url(made.token);
        if (await links.copy(url)) {
          say(tr('editor.collab.linkCopied'));
        } else {
          // Shown only now: the server keeps the token as a hash and cannot give it again.
          field.value = url;
          field.hidden = false;
          field.focus();
          field.select();
          say(tr('editor.collab.linkCopyFailed'));
        }
        void load();
      })
      .catch((err: unknown) => { say(linkErrorText(err)); })
      .finally(() => { copy.disabled = false; });
  });

  void load();
  return h('div', { class: 'te-collab-links', id: 'collab-links' },
    h('h4', { class: 'te-h3', id: 'collab-link-title', text: tr('editor.collab.linkTitle') }),
    h('p', { class: 'form-hint', id: 'collab-link-intro', text: tr('editor.collab.linkIntro') }),
    h('div', { class: 'te-collab-invite' }, role, copy),
    field, loadNote, activeTitle, none, list);
}

export interface MountedPanel {
  el: HTMLElement;
  destroy(): void;
}

export function mountCollaboratorsPanel(api: CollaboratorsApi, tripId: string, tripName: () => string = () => ''): MountedPanel {
  let destroyed = false;
  let transfer: ApiTransfer | null = null;
  /** Counts list requests: only the newest answer is drawn, so a slow older one never puts the old list back. */
  let loadSeq = 0;

  const list = h('ul', { class: 'te-collab-list', id: 'collab-list' });
  const empty = h('p', { class: 'form-hint', id: 'collab-empty', text: tr('editor.collab.empty'), hidden: true });
  const loadNote = h('p', { class: 'form-hint', id: 'collab-load', text: tr('editor.collab.loading'), attrs: { role: 'status' } });
  const retry = h('button', { type: 'button', class: 'btn btn-secondary btn-small', id: 'collab-retry', text: tr('common.tryAgain'), hidden: true });
  const status = h('p', { class: 'form-hint', id: 'collab-status', attrs: { role: 'status' } });
  const transferNote = h('p', { class: 'form-hint', id: 'collab-transfer-note', hidden: true });

  const email = withFieldAttrs(h('input', { type: 'email', id: 'collab-email', name: 'email', required: true, maxLength: 255, placeholder: 'name@example.com' }), 'email');
  const role = h('select', { id: 'collab-role', name: 'role', class: 'input' },
    ...ROLES.map((r) => h('option', { value: r, text: ROLE_LABEL[r] })));
  const roleHelp = h('p', { class: 'form-hint', id: 'collab-role-help' });
  role.setAttribute('aria-describedby', 'collab-role-help');
  const send = h('button', { type: 'submit', class: 'btn btn-primary', id: 'collab-send', text: tr('editor.collab.send') });

  role.setAttribute('aria-label', tr('editor.collab.roleLabel'));
  // One gesture: address, role and the button on one row; the chosen role is explained once, under it.
  const form = h('form', { class: 'te-collab-form', id: 'collab-form', attrs: { novalidate: true } },
    h('label', { class: 'sr-only', htmlFor: 'collab-email', text: tr('editor.collab.emailLabel') }),
    h('div', { class: 'te-collab-invite' }, email, role, send),
    roleHelp);

  const syncHelp = (): void => { roleHelp.textContent = ROLE_HELP[role.value as CollaboratorRole]; };
  role.addEventListener('change', syncHelp);
  syncHelp();

  function say(text: string): void {
    status.textContent = text;
    announce(text);
  }

  /** The confirm dialog of an ownership offer: what changes, in words, before the one button that sends it. */
  function offerOwnership(c: ApiCollaborator, opener: HTMLElement): void {
    if (c.id === undefined) return;
    const id = c.id;
    const who = c.name || tr('editor.collab.thisPerson');
    openTransferDialog({
      title: tr('transfer.offerTitle', { trip: tripName() || tr('editor.collab.thisTrip'), who }),
      lead: [tr('transfer.offerLead', { who, days: OFFER_DAYS })],
      consequencesTitle: tr('transfer.ifAccepts', { who }),
      consequences: [
        tr('transfer.c.roles', { who }),
        tr('transfer.c.private', { who }),
        tr('transfer.c.links', { who }),
        tr('transfer.c.invites'),
        tr('transfer.c.delete', { who }),
      ],
      confirmLabel: tr('transfer.offerConfirm'),
      busyLabel: tr('transfer.offerBusy'),
      onConfirm: () => api.offerTransfer(tripId, id),
      errorText: transferErrorText,
      onDone: () => { say(tr('transfer.offered', { who })); void load(); },
      opener,
    });
  }

  function row(c: ApiCollaborator): HTMLElement {
    const who = c.name || c.email || tr('editor.collab.thisPerson');
    const roleSelect = h('select', { class: 'input te-collab-role', attrs: { 'aria-label': tr('editor.collab.roleOf', { who }) } },
      ...ROLES.map((r) => h('option', { value: r, text: ROLE_LABEL[r] })));
    roleSelect.value = c.role;
    roleSelect.addEventListener('change', () => {
      const next = roleSelect.value as CollaboratorRole;
      if (c.id === undefined) return;
      roleSelect.disabled = true;
      api.setRole(tripId, c.id, next)
        .then(() => { c.role = next; say(tr('editor.collab.nowRole', { who, role: ROLE_LABEL[next] })); })
        .catch(() => { roleSelect.value = c.role; say(tr('editor.collab.roleFailed', { who })); })
        .finally(() => { roleSelect.disabled = false; });
    });

    const remove = h('button', { type: 'button', class: 'btn btn-link btn-small te-collab-remove', text: tr('editor.common.remove'), attrs: { 'aria-label': tr('editor.collab.removeFromTrip', { who }) } });
    remove.addEventListener('click', () => {
      if (c.id === undefined) return;
      remove.disabled = true;
      api.remove(tripId, c.id)
        .then(() => { say(tr('editor.collab.removed', { who })); void load(); })
        .catch(() => { remove.disabled = false; say(tr('editor.collab.removeFailed', { who })); });
    });

    const pending = c.status === 'pending';
    const expired = pending && c.expired === true;
    // Only what needs attention is tagged: an accepted member is the plain row, the role select already says what they are.
    const state = pending ? h('span', { class: 'te-collab-state', text: expired ? tr('editor.collab.expired') : tr('editor.collab.pending') }) : null;
    state?.classList.add('te-tag', 'te-tag--warn');
    const expiry = pending && !expired && c.expires_at
      ? h('span', { class: 'te-collab-email', text: tr('editor.collab.expiresOn', { date: formatDateTime(new Date(c.expires_at), { dateStyle: 'medium' }) }) })
      : null;

    // An expired invitation can be sent again (same role, same person). A live one needs nothing.
    const resend = expired
      ? h('button', { type: 'button', class: 'btn btn-secondary btn-small', text: tr('editor.collab.resend'), attrs: { 'aria-label': tr('editor.collab.resendFor', { who }) } })
      : null;
    resend?.addEventListener('click', () => {
      if (c.id === undefined) return;
      resend.disabled = true;
      api.resend(tripId, c.id)
        .then(() => { say(tr('editor.collab.resent', { who })); void load(); })
        .catch((err: unknown) => { resend.disabled = false; say(inviteErrorText(statusOf(err), codeOf(err), limitOf(err))); });
    });

    // Ownership: only to somebody who already accepted. The row of the person an offer is open for says so in words.
    const isRecipient = transfer !== null && transfer.collaborator_id === c.id;
    const offerTag = isRecipient
      ? h('span', { class: 'te-collab-state', text: transfer!.expired ? tr('transfer.expiredTag') : tr('transfer.pendingTag') })
      : null;
    offerTag?.classList.add('te-tag', 'te-tag--warn');
    let offer: HTMLButtonElement | null = null;
    let withdraw: HTMLButtonElement | null = null;
    if (c.status === 'accepted' && c.id !== undefined) {
      if (!isRecipient || transfer!.expired) {
        offer = h('button', {
          type: 'button',
          class: 'btn btn-link btn-small',
          text: isRecipient ? tr('transfer.offerAgain') : tr('transfer.offer'),
          attrs: { 'aria-label': tr('transfer.offerFor', { who }) },
        });
        const trigger = offer;
        offer.addEventListener('click', () => offerOwnership(c, trigger));
      }
      if (isRecipient) {
        withdraw = h('button', { type: 'button', class: 'btn btn-link btn-small', text: tr('transfer.withdraw'), attrs: { 'aria-label': tr('transfer.withdrawFor', { who }) } });
        const button = withdraw;
        withdraw.addEventListener('click', () => {
          button.disabled = true;
          api.cancelTransfer(tripId)
            .then(() => { say(tr('transfer.withdrawn', { who })); void load(); })
            .catch(() => { button.disabled = false; say(tr('transfer.withdrawFailed', { who })); });
        });
      }
    }

    return h('li', { class: 'te-collab-row' },
      h('div', { class: 'te-collab-who' },
        h('strong', { text: c.name }),
        c.email ? h('span', { class: 'te-collab-email', text: c.email }) : null,
        state,
        offerTag,
        expiry),
      h('div', { class: 'te-collab-actions' }, roleSelect, resend, offer, withdraw, remove));
  }

  async function load(): Promise<void> {
    const mine = ++loadSeq;
    loadNote.textContent = tr('editor.collab.loading');
    loadNote.hidden = false;
    retry.hidden = true;
    // While the list is being fetched the line "Nobody else is on this trip yet" is not known to be true (an
    // invitation may have just been made), so it is not shown.
    empty.hidden = true;
    try {
      const data = await api.list(tripId);
      if (destroyed || mine !== loadSeq) return;
      transfer = data.transfer ?? null;
      list.replaceChildren(...data.collaborators.map(row));
      empty.hidden = data.collaborators.length > 0;
      transferNote.hidden = transfer === null || transfer.expired;
      if (!transferNote.hidden) transferNote.textContent = tr('transfer.pendingNote', { who: transfer!.to_name });
      loadNote.hidden = true;
    } catch {
      if (destroyed || mine !== loadSeq) return;
      loadNote.textContent = tr('editor.collab.loadFailed');
      retry.hidden = false;
    }
  }
  retry.addEventListener('click', () => void load());

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const address = email.value.trim();
    if (!address) {
      email.setAttribute('aria-invalid', 'true');
      say(tr('editor.collab.enterEmail'));
      email.focus();
      return;
    }
    email.removeAttribute('aria-invalid');
    send.disabled = true;
    api.invite(tripId, address, role.value as CollaboratorRole)
      .then((answer) => { email.value = ''; say(inviteSentText(answer?.notice === 'email')); void load(); })
      .catch((err: unknown) => { say(inviteErrorText(statusOf(err), codeOf(err), limitOf(err))); })
      .finally(() => { send.disabled = false; });
  });

  const el = h('section', { class: 'te-collab te-card', id: 'collaborators-panel', attrs: { 'aria-labelledby': 'collab-title' } },
    h('h3', { class: 'te-h3', id: 'collab-title', text: tr('editor.collab.title') }),
    h('p', { class: 'form-hint', text: tr('editor.collab.intro') }),
    form, status, loadNote, retry, empty, list, transferNote,
    api.links ? mountLinks(api.links, tripId, say, () => destroyed) : null);

  void load();

  return { el, destroy() { destroyed = true; } };
}
