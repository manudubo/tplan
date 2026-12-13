// An invitation refused by a ceiling is a 409 `collaborator_limit` with `limit` (which ceiling) and `maximum`. The owner
// is told which one in es and en: this trip's people, or their pending invitations across ALL their trips (20). Before,
// both read the same sentence and the owner could not tell that the block came from other trips.
import { describe, it, expect, vi, afterEach } from 'vitest';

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
import { collaboratorLimitOf } from '@/api/client';
import { inviteErrorText } from '@/pages/trip-edit/views/collaboratorsPanel';

afterEach(() => { vi.restoreAllMocks(); setLocale('en'); });

describe('the API client keeps which invitation ceiling was reached', () => {
  it('reads limit and maximum from a 409 collaborator_limit', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      type: 'about:blank', title: 'Conflict', status: 409, code: 'collaborator_limit', error: 'Invitation limit reached',
      limit: 'pending_invitations', maximum: 20,
    }), { status: 409, headers: { 'Content-Type': 'application/problem+json' } }));
    vi.resetModules();
    const client = await import('@/api/client');
    await expect(client.inviteCollaborator('9', 'a@example.com', 'viewer')).rejects.toMatchObject({
      status: 409, code: 'collaborator_limit', collaboratorLimit: { limit: 'pending_invitations', maximum: 20 },
    });
  });

  it('trusts nothing malformed and nothing of another code', () => {
    expect(collaboratorLimitOf({ code: 'collaborator_limit', limit: 'everything', maximum: 3 })).toBeNull();
    expect(collaboratorLimitOf({ code: 'conflict', limit: 'trip_members', maximum: 10 })).toBeNull();
    expect(collaboratorLimitOf({ code: 'collaborator_limit', limit: 'trip_members', maximum: '10' })).toEqual({ limit: 'trip_members', maximum: null });
    expect(collaboratorLimitOf(null)).toBeNull();
  });
});

describe('the owner is told which ceiling', () => {
  it('Spanish: the trip, or all the trips', () => {
    setLocale('es');
    expect(inviteErrorText(409, 'collaborator_limit', { limit: 'pending_invitations', maximum: 20 }))
      .toBe('Tenés 20 invitaciones pendientes entre todos tus viajes, el máximo. Esperá las respuestas o quitá una invitación pendiente para enviar otra.');
    expect(inviteErrorText(409, 'collaborator_limit', { limit: 'trip_members', maximum: 10 }))
      .toBe('Este viaje llegó al límite de 10 personas e invitaciones pendientes. Quitá a alguien para invitar a otra persona.');
  });

  it('English, and the general sentence when the server names no ceiling', () => {
    expect(inviteErrorText(409, 'collaborator_limit', { limit: 'pending_invitations', maximum: 20 })).toMatch(/20 pending invitations across all your trips/);
    expect(inviteErrorText(409, 'collaborator_limit', { limit: 'trip_members', maximum: 10 })).toMatch(/This trip has reached its limit of 10/);
    expect(inviteErrorText(409, 'collaborator_limit', { limit: 'trip_members', maximum: null })).toMatch(/This trip, or your account/);
    expect(inviteErrorText(409)).toMatch(/This trip, or your account/);
  });
});
