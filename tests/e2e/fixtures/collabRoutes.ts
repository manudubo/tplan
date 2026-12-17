/**
 * The collaboration writes both fake backends share (COLLAB-01 / COLLAB-02): invite, change role, remove, resend, leave,
 * answer an invitation, and the invite links (0040). They answer like backend/src/routes/trips.ts (status and envelope) and keep no state: the lists
 * the dashboard and the editor read stay whatever the spec passed to `mockApi` (`sharedTrips`, `invitations`).
 *
 * `null` means "not a collaboration route": the caller goes on to its own routing and, if nothing matches, to the
 * `mock_unmodelled` guard. A verb the real route does not have is NOT answered here, so it reaches that guard too.
 */

export interface CollabAnswer {
  status: number;
  body: unknown;
}

/** What every invitation attempt answers, whoever the address belongs to (backend INVITATION_ACCEPTED_MESSAGE). */
export const INVITATION_ACCEPTED_MESSAGE = 'If that person has an account, they will see the invitation.';

const ok = (data?: unknown, message?: string): CollabAnswer => ({
  status: 200,
  body: { success: true, ...(data === undefined ? {} : { data }), ...(message === undefined ? {} : { message }) },
});

/** What GET /trips/invitations/settings serves: nothing blocked. A spec that needs a block passes its own. */
export const NO_BLOCKS = { block_all: false, email_notifications: true, owners: [] as Array<{ id: number; name: string; created_at: string }> };

/** `path` is the API path without the `/api` prefix, e.g. `/trips/5/collaborators/2/resend`. */
export function collabRoute(
  method: string,
  path: string,
  body: Record<string, unknown> = {},
  // email_notifications is optional, like MockApiOptions.invitationBlocks: a spec may leave it out of its fixture.
  state: { blocks?: Omit<typeof NO_BLOCKS, 'email_notifications'> & { email_notifications?: boolean }; transfers?: unknown[] } = {},
): CollabAnswer | null {
  const m = (re: RegExp) => re.exec(path);

  // ---- the owner's side: /trips/:tripId/collaborators ---------------------------------------------------------
  if (m(/^\/trips\/\d+\/collaborators$/) && method === 'POST') {
    const email = body['email'];
    const role = body['role'];
    if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim()) || (role !== 'viewer' && role !== 'editor')) {
      return { status: 422, body: { success: false, error: 'Validation failed', code: 'validation_failed' } };
    }
    // `notice` is the server's switch INVITE_EMAIL_ENABLED (off by default), never something about the address.
    return { status: 202, body: { success: true, message: INVITATION_ACCEPTED_MESSAGE, data: { notice: 'none' } } };
  }
  if (m(/^\/trips\/\d+\/collaborators\/(\d+)$/)) {
    if (method === 'PATCH') {
      const role = body['role'];
      if (role !== 'viewer' && role !== 'editor') return { status: 422, body: { success: false, error: 'Validation failed', code: 'validation_failed' } };
      return ok({ id: Number(m(/(\d+)$/)![1]), role, status: 'accepted' });
    }
    if (method === 'DELETE') return ok(undefined, 'Collaborator removed');
  }
  if (m(/^\/trips\/\d+\/collaborators\/\d+\/resend$/) && method === 'POST') {
    return ok({ expires_at: '2026-12-01T00:00:00.000Z' });
  }
  if (m(/^\/trips\/\d+\/membership$/) && method === 'DELETE') return ok(undefined, 'You left the trip');

  // ---- the invitee's side: /trips/invitations/:id/(accept|decline) ----------------------------------------------
  const answer = m(/^\/trips\/invitations\/(\d+)\/(accept|decline)$/);
  if (answer && method === 'POST') {
    return answer[2] === 'accept' ? ok({ trip_id: 1, role: 'viewer' }) : ok(undefined, 'Invitation declined');
  }

  // ---- "stop inviting me" (COLLAB-02) -------------------------------------------------------------------------------
  if (m(/^\/trips\/invitations\/\d+\/block$/) && method === 'POST') return ok(undefined, 'Invitations from this owner are blocked');
  if (m(/^\/trips\/invitations\/settings$/)) {
    if (method === 'GET') return ok(state.blocks ?? NO_BLOCKS);
    if (method === 'PUT') {
      const keys = Object.keys(body);
      const allowed = keys.every((k) => (k === 'block_all' || k === 'email_notifications') && typeof body[k] === 'boolean');
      if (keys.length === 0 || !allowed) {
        return { status: 422, body: { success: false, error: 'Validation failed', code: 'validation_failed' } };
      }
      return ok({ ...(state.blocks ?? NO_BLOCKS), ...body });
    }
  }
  if (m(/^\/trips\/invitations\/blocks\/\d+$/) && method === 'DELETE') return ok(undefined, 'Block removed');

  // ---- ownership transfer (COLLAB-02) -------------------------------------------------------------------------------
  if (m(/^\/trips\/transfers$/) && method === 'GET') return ok(state.transfers ?? []);
  const offerAnswer = m(/^\/trips\/transfers\/\d+\/(accept|decline)$/);
  if (offerAnswer && method === 'POST') return offerAnswer[1] === 'accept' ? ok({ trip_id: 1 }) : ok(undefined, 'Offer declined');
  if (m(/^\/trips\/\d+\/transfer$/)) {
    if (method === 'POST') {
      const id = body['collaborator_id'];
      if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
        return { status: 422, body: { success: false, error: 'Validation failed', code: 'validation_failed' } };
      }
      return { status: 201, body: { success: true, data: { expires_at: '2026-12-01T00:00:00.000Z' } } };
    }
    if (method === 'DELETE') return ok(undefined, 'Offer withdrawn');
  }

  // ---- invite links (docs/design/INVITATIONS.md, routes/invite-links.ts) ----------------------------------------------
  // Stateless like the rest: the list is empty, a made link carries FAKE_INVITE_TOKEN, and the outcome of a join is chosen
  // by the token's first word (FAKE_JOIN_TOKENS), so a spec can open each answer the real route gives.
  if (m(/^\/trips\/\d+\/invite-links$/)) {
    if (method === 'GET') return ok([]);
    if (method === 'POST') {
      const role = body['role'];
      const extra = Object.keys(body).filter((k) => k !== 'role' && k !== 'max_uses' && k !== 'expires_in_days');
      if ((role !== 'viewer' && role !== 'editor') || extra.length > 0) {
        return { status: 422, body: { success: false, error: 'Validation failed', code: 'validation_failed' } };
      }
      const link = {
        id: 1,
        role,
        max_uses: role === 'editor' ? 1 : null,
        uses: 0,
        created_at: '2026-12-17T12:00:00.000Z',
        expires_at: '2026-12-31T12:00:00.000Z',
        token: FAKE_INVITE_TOKEN,
      };
      return { status: 201, body: { success: true, data: link } };
    }
  }
  if (m(/^\/trips\/\d+\/invite-links\/\d+$/) && method === 'DELETE') return ok(undefined, 'Invite link revoked');
  if (m(/^\/trips\/invitations\/link$/) && method === 'POST') {
    const token = body['token'];
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || Object.keys(body).length !== 1) {
      return { status: 422, body: { success: false, error: 'Validation failed', code: 'validation_failed' } };
    }
    if (token.startsWith(FAKE_JOIN_TOKENS.missing.slice(0, 7))) return { status: 404, body: { success: false, error: 'Invite link not found', code: 'not_found' } };
    for (const reason of ['expired', 'revoked', 'used_up'] as const) {
      if (token.startsWith(FAKE_JOIN_TOKENS[reason].slice(0, 7))) {
        return { status: 410, body: { success: false, error: 'This invite link is no longer valid.', code: 'invite_link_gone', reason } };
      }
    }
    return ok({ trip_id: 1, role: 'editor', joined: true });
  }
  return null;
}

/** The token every invite link made in the fake carries (43 characters, like the real ones). */
export const FAKE_INVITE_TOKEN = 'e2eInvite'.padEnd(43, 'A');

/** Tokens whose join answers each refusal of the real route; any other well-formed token joins trip 1 as editor. */
export const FAKE_JOIN_TOKENS = {
  missing: 'MISSING'.padEnd(43, 'x'),
  expired: 'EXPIRED'.padEnd(43, 'x'),
  revoked: 'REVOKED'.padEnd(43, 'x'),
  used_up: 'USEDUPX'.padEnd(43, 'x'),
} as const;
