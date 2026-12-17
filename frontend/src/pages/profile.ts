import '@/modules/formNormalizationInit';
import '@/i18n/areas/profile';
import { initI18n, t } from '@/i18n';
import '@/styles/core.css';
import '@/styles/auth-ui.css';
import '@/styles/account.css';
import '@/components/Navbar';
import '@/components/SearchBar';

import { initTheme } from '@/modules/theme';
import { mountCommandPalette } from '@/modules/commandPalette/launcher';
import { initOfflineBanner } from '@/modules/offlineBanner';
import {
  getUserInfo,
  logout,
  keycloak,
  keycloakBaseUrl,
  loginRedirectUri,
  reauthenticate,
  getAuthTime,
  accountDeleted,
  appPageUrl,
} from '@/auth/keycloak';
import { watchAuth, showAuthUnavailableState, clearAuthUnavailableState } from '@/auth/authStatusUI';
import { confirmSignOut } from '@/auth/signOutGuard';
import { deleteMyPasskey, getMe, listMyPasskeyIds, updateMe } from '@/api/client';
import { installGlobalErrorHandler, showToast } from '@/modules/toast';
import { createPrefsStore } from '@/modules/passkeyCampaign';
import { passkeyListFromBackend, readAccountPasskeys } from '@/modules/passkeySource';
import { PASSWORD_BACKUP_FIELD, renderPasswordBackupCard, shouldShowPasswordBackup } from '@/modules/passwordBackup';
import { showEmailVerification } from '@/auth/verifyEmail';
import { cleanPersonName } from '@/modules/personName';
import { showUsernameRow } from '@/modules/profileUsername';
import { deletionAcrValues, stepUpLoginOptions } from '@/modules/stepUpFlag';
import { isPasskeySignalEnabled } from '@/modules/passkeySignalFlag';
import {
  accountDeletedUrl,
  isFreshSignIn,
  rememberDeleteReauth,
  takeDeleteReauth,
} from '@/modules/accountDelete';
import {
  renderPasskeyList,
  renderPasskeyListError,
  type PasskeyCredential,
} from '@/modules/passkeyList';
import {
  classifyPasskeyDeleteFailure,
  deleteBusyMessage,
  deleteFailedMessage,
  deleteGoneMessage,
  deleteLastMessage,
  deleteNotFreshMessage,
  deleteStepUpMessage,
  deletedMessage,
  rememberDelete,
  takeDeleteMarker,
} from '@/modules/passkeyDelete';

const KEYCLOAK_URL = keycloakBaseUrl(import.meta.env.VITE_KEYCLOAK_URL as string | undefined);
const KEYCLOAK_REALM = import.meta.env.VITE_KEYCLOAK_REALM as string ?? 'japan-trip';

/** The ids of the passkeys the page listed last (a courtesy for resuming a delete; the server decides). */
let listedPasskeyIds: string[] = [];
/** The account's address as the server has it (what the deletion asks to be typed). */
let accountEmail = '';

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function setText(id: string, text: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function showStatus(
  id: string,
  message: string,
  type: 'success' | 'error',
): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = message;
  el.className = `status-msg status-msg--${type}`;
  el.removeAttribute('hidden');
  setTimeout(() => el.setAttribute('hidden', ''), 5000);
}

// ---------------------------------------------------------------------------
// Passkeys (the backend when it serves the list, else Keycloak's account REST API v1)
// ---------------------------------------------------------------------------

// KC 26 Account API returns credential types with nested userCredentialMetadatas
interface CredentialTypeResponse {
  type: string;
  userCredentialMetadatas: Array<{ credential: PasskeyCredential }>;
}

/**
 * The passkeys of this account right now (throws on any failure): from the backend when it serves the list (IDP-03 v2,
 * PASSKEYS_FROM_BACKEND), else from Keycloak's Account REST API.
 */
function fetchPasskeys(): Promise<PasskeyCredential[]> {
  return readAccountPasskeys(fetchPasskeysFromKeycloak);
}

/** The passkeys Keycloak's Account REST API lists for this account (throws on any failure). */
async function fetchPasskeysFromKeycloak(): Promise<PasskeyCredential[]> {
  const token = keycloak.token;
  const res = await fetch(
    `${KEYCLOAK_URL}/realms/${KEYCLOAK_REALM}/account/credentials?type=webauthn-passwordless`,
    {
      credentials: 'include',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    },
  );

  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const credentialTypes: CredentialTypeResponse[] = await res.json() as CredentialTypeResponse[];
  const passkeyType = credentialTypes.find((c) => c.type === 'webauthn-passwordless');
  return passkeyType?.userCredentialMetadatas.map((m) => m.credential) ?? [];
}

/** A message that stays until the next action (showStatus hides itself after 5 s; this one must be read). */
function showLastingStatus(id: string, message: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = message;
  el.className = 'status-msg status-msg--error';
  el.setAttribute('role', 'alert');
  el.removeAttribute('hidden');
}

/**
 * Roadmap 02, behind VITE_PASSKEY_SIGNAL: the passkey manager learns the current names (sent again only when they
 * changed) and, when the list on screen is the backend's (PASSKEYS_FROM_BACKEND), the complete list of accepted ids.
 * Never awaited, never shown: any failure (no Signal API, 404, network) leaves the page as it was.
 */
function signalPasskeyDetails(count: number): void {
  const info = getUserInfo();
  if (!info) return;
  const fromBackend = passkeyListFromBackend() === true;
  void import('@/modules/passkeySignal')
    .then(async (m) => {
      m.signalCurrentUserDetails({ id: info.id, username: info.preferredUsername || info.email, displayName: info.name }, count, KEYCLOAK_URL);
      if (fromBackend) m.signalAllAcceptedCredentials(await listMyPasskeyIds(), count, info.id, KEYCLOAK_URL);
    })
    .catch(() => {});
}

/** Roadmap 02: the backend deleted a passkey; its WebAuthn id goes to the manager as unknown (never awaited). */
function signalDeletedPasskey(credentialId: string | undefined): void {
  if (!isPasskeySignalEnabled() || !credentialId) return;
  void import('@/modules/passkeySignal')
    .then((m) => m.signalUnknownCredential(credentialId, KEYCLOAK_URL))
    .catch(() => {});
}

async function loadPasskeys(): Promise<void> {
  const list = document.getElementById('passkey-list');
  if (!list) return;

  try {
    const credentials = await fetchPasskeys();
    listedPasskeyIds = credentials.map((c) => c.id);
    if (isPasskeySignalEnabled() && credentials.length > 0) signalPasskeyDetails(credentials.length);

    // SEC-09: labels are user-controlled — rendered via textContent only.
    renderPasskeyList(list, credentials, (id) => { void openDeleteConfirm(id); });
  } catch {
    renderPasskeyListError(list);
  }
}

async function registerPasskey(): Promise<void> {
  const btn = document.getElementById('btn-add-passkey') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;

  try {
    await keycloak.login({
      action: 'webauthn-register-passwordless',
      redirectUri: loginRedirectUri(),
    });
  } catch {
    showStatus('passkey-status', t('profile.passkeys.registerError'), 'error');
    if (btn) btn.disabled = false;
  }
}

/** Passkey-only account: suggest a password as a backup (throttled, see modules/passwordBackup). */
async function offerPasswordBackup(userKey: string | null, accountPrefs: Record<string, unknown> | null): Promise<void> {
  const card = document.querySelector<HTMLElement>('main .page-card');
  if (!userKey || !card) return;
  const store = createPrefsStore(userKey, accountPrefs, (preferences) => updateMe({ preferences }), PASSWORD_BACKUP_FIELD);
  if (!(await shouldShowPasswordBackup({ store }))) return;
  const header = card.querySelector('.profile-header');
  const holder = document.createElement('div');
  header?.after(holder);
  renderPasswordBackupCard(holder, {
    // PWD-OTP-01: a mailbox code first, in the app; no Keycloak UPDATE_PASSWORD page.
    start: async () => {
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      (await import('@/modules/passwordChangeDialog')).openPasswordChangeDialog({
        email: getUserInfo()?.email ?? '',
        mode: 'set',
        opener,
        onDone: () => holder.remove(),
      });
    },
    onError: (message) => showToast(message, 'error'),
  });
}

/** PWD-OTP-01: proactive change = mailbox code + new password in an in-app dialog (server enforced). */
function changePassword(): void {
  const btn = document.getElementById('btn-change-password') as HTMLButtonElement | null;
  // The dialog loads on first use: most visits to the profile never open it (bundle budget).
  void import('@/modules/passwordChangeDialog').then((m) => m.openPasswordChangeDialog({
    email: getUserInfo()?.email ?? '',
    opener: btn,
  }));
}

// ---------------------------------------------------------------------------
// Export and account deletion (ACC-01)
// ---------------------------------------------------------------------------

/**
 * Send the person to Keycloak to sign in again; the marker lets the page continue when it comes back. With
 * VITE_STEPUP_ACR the sign-in asks for the level the server named (`acrValues`, from its 403 step_up_required) or,
 * before it has said anything, the passkey when the profile listed one and a fresh password otherwise.
 */
function startDeleteReauth(acrValues?: string): Promise<void> {
  rememberDeleteReauth();
  return reauthenticate(appPageUrl('profile.html'), stepUpLoginOptions(undefined, acrValues ?? deletionAcrValues(listedPasskeyIds.length)));
}

// The dialogs load on first use: most visits to the profile never open them (bundle budget).
const dialogs = () => import('@/modules/accountDeleteDialog');

async function openAccountDeleteConfirm(opener: HTMLElement | null): Promise<void> {
  (await dialogs()).openDeleteConfirmDialog({
    email: accountEmail,
    opener,
    onReauth: (acrValues) => startDeleteReauth(acrValues),
    onDeleted: (pending) => {
      accountDeleted();
      window.location.replace(new URL(accountDeletedUrl('account-deleted.html', pending), window.location.href).href);
    },
  });
}

async function exportData(): Promise<void> {
  const btn = document.getElementById('btn-export') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  const result = await (await dialogs()).runExport();
  if (btn) btn.disabled = false;
  if (result.ok) showStatus('export-status', result.message, 'success');
  else showLastingStatus('export-status', result.message);
  btn?.focus();
}

/** Back from the Keycloak round trip of a deletion: continue only with a sign-in that really is fresh. */
function resumeDeleteAfterReauth(): void {
  if (!takeDeleteReauth()) return;
  if (!isFreshSignIn(getAuthTime())) {
    showLastingStatus('delete-status', t('profile.data.notFresh'));
    return;
  }
  void openAccountDeleteConfirm(document.getElementById('btn-delete-account'));
}

// ---------------------------------------------------------------------------
// Delete passkey dialog (a Sheet, loaded on first use: most visits to the profile never open it)
// ---------------------------------------------------------------------------

/** True while DELETE runs (or the sign-in round trip it needs): the dialog must stay open to say what happened. */
let passkeyDeleteBusy = false;

async function openDeleteConfirm(credentialId: string, afterReauth = false): Promise<void> {
  if (document.getElementById('passkey-delete-overlay')) return;
  const { openSheet } = await import('@/modules/sheet');
  if (document.getElementById('passkey-delete-overlay')) return;

  // Say which passkey: its name and date as the list shows them (textContent only).
  const row = Array.from(document.querySelectorAll<HTMLElement>('#passkey-list [data-credential-id]')).find((el) => el.dataset['credentialId'] === credentialId && el.tagName === 'LI');
  const target = document.createElement('p');
  target.className = 'passkey-delete-target';
  target.id = 'passkey-delete-target';
  target.textContent = [row?.querySelector('.passkey-name')?.textContent, row?.querySelector('.passkey-meta')?.textContent].filter(Boolean).join(' · ');
  target.hidden = target.textContent === '';
  const note = document.createElement('p');
  note.id = 'passkey-delete-note';
  note.textContent = t('profile.passkeys.deleteNote');
  const body = document.createElement('div');
  body.append(target, note);

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-secondary';
  cancel.id = 'passkey-delete-cancel';
  cancel.textContent = t('common.cancel');
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'btn btn-danger';
  confirm.id = 'passkey-delete-confirm';
  confirm.textContent = t('common.delete');
  const footer = document.createDocumentFragment();
  footer.append(cancel, confirm);

  // Destructive: alertdialog, focus on Cancel (the safe choice), no backdrop dismissal (Sheet).
  const sheet = openSheet({
    title: t('profile.passkeys.deleteTitle'),
    body,
    footer,
    role: 'alertdialog',
    describedBy: note.id,
    initialFocus: () => cancel,
    canClose: () => !passkeyDeleteBusy,
  });
  sheet.element.id = 'passkey-delete-overlay';

  cancel.addEventListener('click', () => { if (!passkeyDeleteBusy) sheet.close(); });

  // ID-D05: the server applies the rules (a recent sign-in, never the last passkey of an account without a password).
  // The page only sends the request and says what happened.
  confirm.addEventListener('click', () => {
    void performDelete(credentialId, { note, confirm, close: () => sheet.close() }, afterReauth);
  });
}

interface DeleteUi {
  note: HTMLElement;
  confirm: HTMLButtonElement;
  close: () => void;
}

async function performDelete(credentialId: string, ui: DeleteUi, afterReauth = false): Promise<void> {
  const idle = (): void => {
    passkeyDeleteBusy = false;
    ui.confirm.disabled = false;
    ui.confirm.textContent = t('common.delete');
  };
  passkeyDeleteBusy = true;
  ui.confirm.disabled = true;
  ui.confirm.textContent = t('common.deleting');
  try {
    const deleted = await deleteMyPasskey(credentialId);
    signalDeletedPasskey(deleted?.credentialId);
  } catch (err) {
    const failure = classifyPasskeyDeleteFailure(err);
    if ((failure === 'reauth' && !afterReauth) || (failure === 'stepup' && !afterReauth)) {
      // A sign-in older than 5 minutes (or, with VITE_STEPUP_ACR, without the passkey step): sign in again, then finish
      // this delete when the page comes back. With the switch on the sign-in asks for the passkey (acr 2) either way,
      // since the server wants both before a passkey goes; off, stepUpLoginOptions() adds nothing.
      ui.confirm.textContent = t('profile.passkeys.confirming');
      rememberDelete(credentialId);
      passkeyDeleteBusy = false; // the page is leaving; if it comes back from the bfcache the dialog can still be closed
      reauthenticate(appPageUrl('profile.html'), stepUpLoginOptions()).catch(() => {
        idle();
        showLastingStatus('passkey-status', deleteFailedMessage());
        ui.close();
      });
      return;
    }
    idle();
    if (failure === 'last') {
      showLastGuard(ui);
      return;
    }
    ui.close();
    if (failure === 'gone') {
      showLastingStatus('passkey-status', deleteGoneMessage());
      void loadPasskeys();
    } else if (failure === 'busy') {
      showLastingStatus('passkey-status', deleteBusyMessage());
    } else if (failure === 'reauth') {
      showLastingStatus('passkey-status', deleteNotFreshMessage()); // came back signed in and the server still wants a newer one
    } else if (failure === 'stepup') {
      showLastingStatus('passkey-status', deleteStepUpMessage()); // came back without the passkey step
    } else {
      showLastingStatus('passkey-status', deleteFailedMessage());
    }
    return;
  }
  idle();
  ui.close();
  showStatus('passkey-status', deletedMessage(), 'success');
  await loadPasskeys();
}

/** Back from the Keycloak round trip of a passkey delete: finish it only with a sign-in that really is fresh. */
async function resumePasskeyDeleteAfterReauth(): Promise<void> {
  const credentialId = takeDeleteMarker();
  if (credentialId === null) return;
  if (!isFreshSignIn(getAuthTime())) {
    showLastingStatus('passkey-status', deleteNotFreshMessage());
    return;
  }
  if (!listedPasskeyIds.includes(credentialId)) {
    showLastingStatus('passkey-status', deleteGoneMessage());
    return;
  }
  await openDeleteConfirm(credentialId, true);
  document.getElementById('passkey-delete-confirm')?.click(); // the person already confirmed before leaving
}

/** D-17/D-18: last credential guard: hide Delete, offer to register another passkey first. */
function showLastGuard(ui: DeleteUi): void {
  ui.note.textContent = deleteLastMessage();
  ui.confirm.setAttribute('hidden', '');
  if (ui.confirm.parentNode?.querySelector('[data-passkey-guard]')) return;

  const guardBtn = document.createElement('button');
  guardBtn.type = 'button';
  guardBtn.className = 'btn btn-primary';
  guardBtn.setAttribute('data-passkey-guard', '');
  guardBtn.textContent = t('profile.passkeys.registerFirst');
  ui.confirm.parentNode?.insertBefore(guardBtn, ui.confirm);
  guardBtn.focus(); // the Delete button that had focus is hidden now

  // D-19: same AIA call as registerPasskey()
  guardBtn.addEventListener('click', () => {
    keycloak.login({
      action: 'webauthn-register-passwordless',
      redirectUri: loginRedirectUri(),
    }).catch(() => { /* non-fatal if KC unavailable */ });
  }, { once: true });
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function init(): void {
  initI18n();
  initTheme();
  mountCommandPalette();
  initOfflineBanner();
  installGlobalErrorHandler();

  // Bounded auth check. Signed out -> landing; Keycloak unreachable -> retryable error state
  // (it used to bounce to the landing as if signed out); late sign-in -> load once.
  let loaded = false;
  watchAuth({
    authenticated: () => {
      clearAuthUnavailableState();
      if (loaded) return;
      loaded = true;
      void loadProfile();
    },
    anonymous: () => {
      window.location.replace(new URL('index.html', window.location.href).href);
    },
    unavailable: () => {
      if (!loaded) showAuthUnavailableState();
    },
  });
}

function wireActions(): void {
  const add = document.getElementById('btn-add-passkey') as HTMLButtonElement | null;
  const change = document.getElementById('btn-change-password') as HTMLButtonElement | null;
  add?.addEventListener('click', registerPasskey);
  const exportBtn = document.getElementById('btn-export') as HTMLButtonElement | null;
  const deleteBtn = document.getElementById('btn-delete-account') as HTMLButtonElement | null;
  exportBtn?.addEventListener('click', () => { void exportData(); });
  deleteBtn?.addEventListener('click', () => {
    void dialogs().then((m) => m.openDeleteIntroDialog({ opener: deleteBtn, onContinue: () => startDeleteReauth() }));
  });
  if (exportBtn) exportBtn.disabled = false;
  if (deleteBtn) deleteBtn.disabled = false;
  change?.addEventListener('click', changePassword);
  // Starts disabled like the buttons above: before this runs there is no listener, so a tap on an enabled button did nothing
  // (and the unsent-changes question below was never asked). Enabled once wired.
  const logoutBtn = document.getElementById('btn-logout') as HTMLButtonElement | null;
  logoutBtn?.addEventListener('click', () => {
    // Changes made on this phone and not sent yet go with a sign-out (WP-11): ask first, only when there are some.
    void confirmSignOut(getUserInfo()?.id).then((go) => {
      if (go) void logout(new URL('index.html', window.location.href).href);
    });
  });
  if (logoutBtn) logoutBtn.disabled = false;
  if (add) add.disabled = false;
  if (change) change.disabled = false;
}

async function loadProfile(): Promise<void> {
  // Fill header info from token (fast)
  const info = getUserInfo();
  if (info) {
    // R-01 / UX-06: the e-mail once (under the title), never as a stand-in for the name or the username.
    const name = cleanPersonName(info.name);
    setText('profile-name', name || t('profile.title'));
    setText('profile-email', info.email);
    accountEmail = info.email ?? '';
    setText('info-name', name || t('profile.info.noName'));
    showUsernameRow(info.preferredUsername, info.email);
  }

  // Wire the buttons now, before any network wait: the name and e-mail above are already on screen, and a click
  // that lands while the user record and passkeys load must not be lost. They start disabled (profile.html) and
  // become usable here, once their handlers exist.
  wireActions();

  // Try to enrich name from API user record
  let accountPrefs: Record<string, unknown> | null = null;
  try {
    const user = await getMe();
    accountPrefs = user.preferences;
    if (user.email_verified === false && info) {
      await showEmailVerification({ email: user.email || info.email || null, userKey: info.id });
    }
    const apiName = cleanPersonName(user.name);
    if (apiName) {
      setText('profile-name', apiName.split(' ')[0] ?? apiName);
      setText('info-name', apiName);
    }
    if (user.email) {
      accountEmail = user.email;
      setText('profile-email', user.email);
      showUsernameRow(info?.preferredUsername, user.email);
    }
  } catch {
    // Non-critical
  }

  // Load passkeys
  await loadPasskeys();
  void offerPasswordBackup(info?.id ?? null, accountPrefs);
  resumeDeleteAfterReauth();
  void resumePasskeyDeleteAfterReauth();

  document.body.classList.add('ready');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
