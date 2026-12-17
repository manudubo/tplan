// Invitations that reach people (docs/design/INVITATIONS.md): when the server e-mails invited addresses (its switch
// INVITE_EMAIL_ENABLED, said as `notice: 'email'` in the 202), the owner is told "we e-mailed them"; otherwise the
// sentence of before ("let them know yourself"). The notice comes from the server's switch only, never from the address.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('mock-token'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  login: vi.fn().mockResolvedValue(undefined),
  revalidateSession: vi.fn().mockResolvedValue(true),
  expireSession: vi.fn(),
  getAuthStatus: vi.fn().mockReturnValue('authenticated'),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));

import { setLocale } from '@/i18n/locale';
import { inviteSentText, mountCollaboratorsPanel } from '@/pages/trip-edit/views/collaboratorsPanel';
import type { CollaboratorsApi } from '@/pages/trip-edit/views/types';

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { vi.restoreAllMocks(); setLocale('en'); });

function api(invite: CollaboratorsApi['invite']): CollaboratorsApi {
  return {
    list: vi.fn(async () => ({ role: 'owner' as const, owner_name: 'Me', collaborators: [] })),
    invite,
    setRole: vi.fn(async () => {}),
    resend: vi.fn(async () => {}),
    offerTransfer: vi.fn(async () => {}),
    cancelTransfer: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  };
}

async function sendInvite(a: CollaboratorsApi): Promise<string> {
  document.body.append(mountCollaboratorsPanel(a, '7').el);
  await flush();
  (document.getElementById('collab-email') as HTMLInputElement).value = 'friend@example.com';
  document.getElementById('collab-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  return document.getElementById('collab-status')!.textContent ?? '';
}

describe('what the owner is told after inviting', () => {
  it('says the address was e-mailed when the server says so', async () => {
    const said = await sendInvite(api(vi.fn(async () => ({ notice: 'email' as const }))));
    expect(said).toBe(inviteSentText(true));
    expect(said).toMatch(/We e-mailed that address/);
    expect(said).not.toMatch(/let them know yourself/);
  });

  it('keeps "let them know yourself" when the server does not e-mail, or answers nothing (older server)', async () => {
    expect(await sendInvite(api(vi.fn(async () => ({ notice: 'none' as const }))))).toBe(inviteSentText(false));
    document.body.innerHTML = '';
    expect(await sendInvite(api(vi.fn(async () => {})))).toMatch(/let them know yourself/);
  });

  it('in Spanish, with voseo, short and without saying whether the person has an account', () => {
    setLocale('es');
    const s = inviteSentText(true);
    expect(s).toMatch(/^Invitación enviada\. Le mandamos un e-mail a esa dirección\./);
    expect(s).toMatch(/Si tiene cuenta, la ve en su panel; si no, cuando se registre/);
    expect(s).not.toMatch(/avisale vos/);
    expect(inviteSentText(false)).toMatch(/avisale vos/);
  });
});

describe('the API client reads the notice', () => {
  it('maps the 202 data, and an older server without data to "none"', async () => {
    const fetchMock = vi.spyOn(global, 'fetch');
    vi.resetModules();
    const client = await import('@/api/client');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, message: 'x', data: { notice: 'email' } }), { status: 202 }));
    expect(await client.inviteCollaborator('9', 'a@example.com', 'viewer')).toEqual({ notice: 'email' });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, message: 'x' }), { status: 202 }));
    expect(await client.inviteCollaborator('9', 'a@example.com', 'viewer')).toEqual({ notice: 'none' });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { notice: 'surprise' } }), { status: 202 }));
    expect(await client.inviteCollaborator('9', 'a@example.com', 'viewer')).toEqual({ notice: 'none' });
  });
});
