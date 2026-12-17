// Invite links (docs/design/INVITATIONS.md): the owner's part in the share dialog behind VITE_FEATURE_INVITE_LINK (off by
// default), and the dashboard's part that turns `?join=<token>` into a membership once the person is signed in.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isInviteLinkEnabled } from '@/modules/inviteLinkFlag';
import { inviteLinkUrl, inviteLinksApi } from '@/modules/inviteLinks';
import { captureJoinToken, PENDING_JOIN_KEY, PENDING_JOIN_MAX_MS, takePendingJoin } from '@/modules/inviteJoinToken';
import { joinedText, joinErrorText, runJoin, signedOutJoinText } from '@/modules/inviteJoin';
import { linkErrorText, linkRowText, mountCollaboratorsPanel } from '@/pages/trip-edit/views/collaboratorsPanel';
import type { CollaboratorsApi } from '@/pages/trip-edit/views/types';
import type { InviteLink } from '@/api/client';
import type { InviteLinksApi } from '@/modules/inviteLinks';

const TOKEN = 'abcDEF0123456789_-abcDEF0123456789_-abcDEF0';
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);

beforeEach(() => {
  document.body.innerHTML = '';
  sessionStorage.clear();
});

describe('the switch', () => {
  it('is opt-in: true, 1, on, yes', () => {
    for (const v of ['true', '1', 'on', 'YES', ' true ']) expect(isInviteLinkEnabled(v)).toBe(true);
    for (const v of [undefined, '', 'false', '0', 'off', 'enabled']) expect(isInviteLinkEnabled(v)).toBe(false);
    expect(inviteLinksApi(false)).toBeUndefined();
    expect(inviteLinksApi(true)).toBeDefined();
  });

  it('is declared like the others (default off), at the end of each list', () => {
    const read = (p: string): string => readFileSync(resolve(__dirname, '../..', p), 'utf8');
    expect(read('frontend/build/optionalEnv.ts')).toContain("'VITE_FEATURE_INVITE_LINK',");
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_FEATURE_INVITE_LINK=/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_INVITE_LINK=${VITE_FEATURE_INVITE_LINK}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_INVITE_LINK: ${FEATURE_INVITE_LINK:-false}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_INVITE_LINK=false$/m);
    expect(read('docs/SELF-HOSTING.md')).toContain('FEATURE_INVITE_LINK');
  });
});

describe('the link address', () => {
  it('is the dashboard with ?join= (a query, so the sign-in return keeps it)', () => {
    expect(inviteLinkUrl(TOKEN, 'https://app.example/dashboard.html')).toBe(`https://app.example/dashboard.html?join=${TOKEN}`);
  });
});

describe('a token in the address (dashboard)', () => {
  function fakeWindow(href: string) {
    const history = { state: { s: 1 }, replaceState: vi.fn((_s: unknown, _t: string, url: string) => { loc.href = url; }) };
    const loc = { href };
    return { location: loc as unknown as Location, history: history as unknown as History, sessionStorage, history_: history };
  }

  it('leaves the address at once and waits in this tab', () => {
    const w = fakeWindow(`https://app.example/dashboard.html?join=${TOKEN}&x=1`);
    expect(captureJoinToken(w, 1000)).toBe(true);
    expect(w.location.href).toBe('https://app.example/dashboard.html?x=1');
    expect(w.history_.replaceState).toHaveBeenCalledWith({ s: 1 }, '', 'https://app.example/dashboard.html?x=1');
    // Back from the sign-in at Keycloak: the address has no token, the tab still has it.
    expect(captureJoinToken(fakeWindow('https://app.example/dashboard.html'), 2000)).toBe(true);
    expect(takePendingJoin(sessionStorage, 3000)).toBe(TOKEN);
    // Taken once.
    expect(takePendingJoin(sessionStorage, 3000)).toBeNull();
    expect(sessionStorage.getItem(PENDING_JOIN_KEY)).toBeNull();
  });

  it('drops a malformed token from the address without keeping it', () => {
    const w = fakeWindow('https://app.example/dashboard.html?join=%3Cscript%3E');
    expect(captureJoinToken(w, 1000)).toBe(false);
    expect(w.location.href).toBe('https://app.example/dashboard.html');
    expect(sessionStorage.getItem(PENDING_JOIN_KEY)).toBeNull();
  });

  it('forgets a token after an hour', () => {
    captureJoinToken(fakeWindow(`https://app.example/dashboard.html?join=${TOKEN}`), 1000);
    expect(takePendingJoin(sessionStorage, 1000 + PENDING_JOIN_MAX_MS + 1)).toBeNull();
  });

  it('does nothing on a dashboard without a token', () => {
    const w = fakeWindow('https://app.example/dashboard.html');
    expect(captureJoinToken(w, 1000)).toBe(false);
    expect(w.history_.replaceState).not.toHaveBeenCalled();
  });
});

describe('joining', () => {
  it('opens the trip when it worked, and says so', async () => {
    const say = vi.fn();
    const open = vi.fn();
    expect(await runJoin(TOKEN, { join: async () => ({ trip_id: 42, role: 'editor', joined: true }), say, open })).toBe(true);
    expect(open).toHaveBeenCalledWith(42);
    expect(say).toHaveBeenCalledWith('You joined the trip. You can edit it.', 'success');
    expect(joinedText({ trip_id: 1, role: 'viewer', joined: true })).toBe('You joined the trip. You can view it.');
    expect(joinedText({ trip_id: 1, role: 'owner', joined: false })).toBe('You were already on this trip.');
  });

  it('says clearly why a link no longer works, and stays on the dashboard', async () => {
    const say = vi.fn();
    const open = vi.fn();
    const gone = (reason: string) => Object.assign(new Error('x'), { status: 410, code: 'invite_link_gone', reason });
    expect(await runJoin(TOKEN, { join: async () => { throw gone('revoked'); }, say, open })).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledWith(expect.stringMatching(/revoked\. Ask whoever sent it for a new one/), 'error');
    expect(joinErrorText(gone('expired'))).toMatch(/has expired/);
    expect(joinErrorText(gone('used_up'))).toMatch(/already used/);
    expect(joinErrorText({ status: 404, code: 'not_found' })).toMatch(/does not exist/);
    expect(joinErrorText({ status: 409, code: 'collaborator_limit' })).toMatch(/most people/);
    expect(joinErrorText({ status: 429, code: 'rate_limited' })).toMatch(/Too many tries/);
    expect(joinErrorText(new TypeError('Failed to fetch'))).toMatch(/Check your connection/);
    expect(signedOutJoinText()).toBe('You were invited to a trip. Sign in or create your account to join.');
  });
});

describe('the share dialog, owner side', () => {
  const live: InviteLink[] = [
    { id: 3, role: 'editor', max_uses: 1, uses: 0, created_at: '2026-12-17T10:00:00Z', expires_at: '2026-12-31T10:00:00Z' },
    { id: 2, role: 'viewer', max_uses: null, uses: 4, created_at: '2026-12-16T10:00:00Z', expires_at: '2026-12-30T10:00:00Z' },
  ];
  function people(links?: InviteLinksApi): CollaboratorsApi {
    return {
      list: vi.fn(async () => ({ role: 'owner' as const, owner_name: 'Me', collaborators: [] })),
      invite: vi.fn(async () => {}),
      setRole: vi.fn(async () => {}),
      resend: vi.fn(async () => {}),
      offerTransfer: vi.fn(async () => {}),
      cancelTransfer: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      ...(links ? { links } : {}),
    };
  }
  function links(over: Partial<InviteLinksApi> = {}): InviteLinksApi {
    return {
      list: vi.fn(async () => live.map((l) => ({ ...l }))),
      create: vi.fn(async (_t: string, role: 'editor' | 'viewer') => ({ ...live[0]!, id: 9, role, token: TOKEN })),
      revoke: vi.fn(async () => {}),
      url: (token: string) => `https://app.example/dashboard.html?join=${token}`,
      copy: vi.fn(async () => true),
      ...over,
    };
  }

  it('with the switch off the panel has no links part', async () => {
    document.body.append(mountCollaboratorsPanel(people(), '7').el);
    await flush();
    expect($('#collab-links')).toBeNull();
    expect(document.body.textContent).not.toMatch(/invite link/i);
  });

  it('lists the live links in words (role, uses, expiry), never a token', async () => {
    const api = links();
    document.body.append(mountCollaboratorsPanel(people(api), '7').el);
    await flush();
    expect($('#collab-link-title')!.textContent).toBe('Invite link');
    const rows = [...document.querySelectorAll('#collab-link-list li')].map((li) => li.textContent);
    expect(rows[0]).toMatch(/^Editor · 0 of 1 uses · expires /);
    expect(rows[1]).toMatch(/^Viewer · 4 uses, no limit · expires /);
    expect($('#collab-link-none')!.hidden).toBe(true);
    expect(linkRowText(live[0]!)).toMatch(/Dec 31, 2026|31 Dec 2026/);
  });

  it('"Copy invite link" makes a link with the chosen role, copies its address and says so', async () => {
    const api = links();
    document.body.append(mountCollaboratorsPanel(people(api), '7').el);
    await flush();
    const role = $<HTMLSelectElement>('#collab-link-role')!;
    expect(role.value).toBe('viewer');
    role.value = 'editor';
    $<HTMLButtonElement>('#collab-link-copy')!.click();
    await flush();
    expect(api.create).toHaveBeenCalledWith('7', 'editor');
    expect(api.copy).toHaveBeenCalledWith(`https://app.example/dashboard.html?join=${TOKEN}`);
    expect($('#collab-status')!.textContent).toBe('Link copied. Send it only to the people you want on the trip.');
    expect($<HTMLInputElement>('#collab-link-field')!.hidden).toBe(true);
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('when the copy fails, the address stays in a field to copy by hand (it is shown only now)', async () => {
    const api = links({ copy: vi.fn(async () => false) });
    document.body.append(mountCollaboratorsPanel(people(api), '7').el);
    await flush();
    $<HTMLButtonElement>('#collab-link-copy')!.click();
    await flush();
    const field = $<HTMLInputElement>('#collab-link-field')!;
    expect(field.hidden).toBe(false);
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe(`https://app.example/dashboard.html?join=${TOKEN}`);
    expect($('#collab-status')!.textContent).toMatch(/copy it by hand: it is shown only now/);
  });

  it('"Revoke" revokes that link and reloads the list', async () => {
    const api = links();
    document.body.append(mountCollaboratorsPanel(people(api), '7').el);
    await flush();
    const revoke = document.querySelector<HTMLButtonElement>('#collab-link-list li button')!;
    expect(revoke.textContent).toBe('Revoke');
    expect(revoke.getAttribute('aria-label')).toMatch(/^Revoke the link \(Editor · 0 of 1 uses/);
    revoke.click();
    await flush();
    expect(api.revoke).toHaveBeenCalledWith('7', 3);
    expect($('#collab-status')!.textContent).toBe('Link revoked. It no longer lets anyone in.');
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('says why a link could not be made', async () => {
    expect(linkErrorText({ status: 409, code: 'invite_link_limit' })).toBe('There are already 20 live links. Revoke one to make another.');
    expect(linkErrorText({ status: 429 })).toMatch(/many links/);
    expect(linkErrorText({ status: 403 })).toMatch(/Only the owner/);
    expect(linkErrorText(new TypeError('offline'))).toMatch(/Could not make the link/);
    const api = links({ create: vi.fn(async () => { throw Object.assign(new Error('x'), { status: 409, code: 'invite_link_limit' }); }) });
    document.body.append(mountCollaboratorsPanel(people(api), '7').el);
    await flush();
    $<HTMLButtonElement>('#collab-link-copy')!.click();
    await flush();
    expect($('#collab-status')!.textContent).toMatch(/Revoke one to make another/);
    expect(api.copy).not.toHaveBeenCalled();
  });

  it('an empty list says there are no live links', async () => {
    document.body.append(mountCollaboratorsPanel(people(links({ list: vi.fn(async () => []) })), '7').el);
    await flush();
    expect($('#collab-link-none')!.hidden).toBe(false);
    expect($('#collab-link-active')!.hidden).toBe(true);
  });
});
