/**
 * The owner's invite links (docs/design/INVITATIONS.md), as the share dialog's people panel uses them. Shown only with
 * VITE_FEATURE_INVITE_LINK (inviteLinkFlag.ts); the editor and the share sheet pass `inviteLinksApi()` to the panel.
 */
import { createInviteLink, listInviteLinks, revokeInviteLink, type InviteLink, type InviteLinkRole, type NewInviteLink } from '@/api/client';
import { appPageUrl } from '@/auth/keycloak';
import { copyText } from '@/modules/share';
import { isInviteLinkEnabled } from './inviteLinkFlag';
import { JOIN_PARAM } from './inviteJoinToken';

export interface InviteLinksApi {
  list(tripId: string): Promise<InviteLink[]>;
  create(tripId: string, role: InviteLinkRole): Promise<NewInviteLink>;
  revoke(tripId: string, linkId: number): Promise<void>;
  /** The address to hand out for a token. */
  url(token: string): string;
  copy(text: string): Promise<boolean>;
}

/**
 * dashboard.html?join=<token>: a query, not a fragment, so the sign-in's return address keeps it (auth/keycloak.ts
 * loginRedirectUri drops a fragment). The dashboard moves it out of the address at once (inviteJoinToken.ts).
 */
export function inviteLinkUrl(token: string, base: string = appPageUrl('dashboard.html')): string {
  const url = new URL(base);
  url.searchParams.set(JOIN_PARAM, token);
  return url.toString();
}

export const realInviteLinksApi: InviteLinksApi = {
  list: listInviteLinks,
  create: createInviteLink,
  revoke: revokeInviteLink,
  url: (token) => inviteLinkUrl(token),
  copy: copyText,
};

/** The links part of the people panel, or undefined when the switch is off (the panel is then as it always was). */
export function inviteLinksApi(enabled: boolean = isInviteLinkEnabled()): InviteLinksApi | undefined {
  return enabled ? realInviteLinksApi : undefined;
}
