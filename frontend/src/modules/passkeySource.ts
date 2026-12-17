/**
 * Where the profile page reads the account's passkeys from (IDP-03 v2, docs/security/api-audience-and-scopes.md).
 *
 * With the v2 account roles the SPA token keeps view-profile only, so the list is read by the backend
 * (GET /users/me/passkeys) when the backend serves it, and from Keycloak's Account REST API otherwise. The backend says
 * whether it serves it: a 404 (PASSKEYS_FROM_BACKEND off, the default) means "read Keycloak", and is remembered for the
 * rest of the page so the list is not asked twice on every refresh. Any other failure of either source throws, and the
 * page shows its list error.
 */
import { listMyPasskeys, type ApiPasskey } from '@/api/client';
import type { PasskeyCredential } from './passkeyList';

/** null: not asked yet; false: the backend answered 404 on this page. */
let backendServesList: boolean | null = null;

function fromApi(p: ApiPasskey): PasskeyCredential {
  return {
    id: p.id,
    type: p.type,
    ...(p.userLabel !== null ? { userLabel: p.userLabel } : {}),
    ...(p.createdDate !== null ? { createdDate: p.createdDate } : {}),
  };
}

export async function readAccountPasskeys(
  readKeycloak: () => Promise<PasskeyCredential[]>,
  readBackend: () => Promise<ApiPasskey[] | null> = listMyPasskeys,
): Promise<PasskeyCredential[]> {
  if (backendServesList !== false) {
    const list = await readBackend();
    if (list !== null) {
      backendServesList = true;
      return list.map(fromApi);
    }
    backendServesList = false;
  }
  return readKeycloak();
}

/**
 * Did the last list come from the backend (true), from Keycloak (false), or was none read yet (null)? Roadmap 02 asks the
 * backend for the WebAuthn ids only when the list on screen is the backend's, so both describe the same credentials.
 */
export function passkeyListFromBackend(): boolean | null {
  return backendServesList;
}

export function __resetPasskeySourceForTests(): void {
  backendServesList = null;
}
