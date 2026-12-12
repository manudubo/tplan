<script lang="ts">
  import { mount, tick, unmount } from 'svelte';
  import { t } from '@/i18n';
  import { getUserInfo, logout, keycloak, keycloakBaseUrl, loginRedirectUri, reauthenticate, getAuthTime, accountDeleted, appPageUrl } from '@/auth/keycloak';
  import { confirmSignOut } from '@/auth/signOutGuard';
  import { deleteMyPasskey, getMe, updateMe } from '@/api/client';
  import { showToast } from '@/modules/toast';
  import { createPrefsStore } from '@/modules/passkeyCampaign';
  import { PASSWORD_BACKUP_FIELD, renderPasswordBackupCard, shouldShowPasswordBackup } from '@/modules/passwordBackup';
  import { showEmailVerification } from '@/auth/verifyEmail';
  import { cleanPersonName } from '@/modules/personName';
  import { accountDeletedUrl, isFreshSignIn, rememberDeleteReauth, takeDeleteReauth } from '@/modules/accountDelete';
  import {
    classifyPasskeyDeleteFailure, deleteBusyMessage, deleteFailedMessage, deleteGoneMessage, deleteLastMessage,
    deleteNotFreshMessage, deletedMessage, rememberDelete, takeDeleteMarker,
  } from '@/modules/passkeyDelete';
  import PasskeyList, { passkeyLabel, positionOf, registeredLine, type PasskeyCredential, type PasskeysState } from './PasskeyList.svelte';
  import PasskeyDelete, { type PasskeyDeleteUi } from './PasskeyDelete.svelte';

  const KEYCLOAK_URL = keycloakBaseUrl(import.meta.env.VITE_KEYCLOAK_URL as string | undefined);
  const KEYCLOAK_REALM = import.meta.env.VITE_KEYCLOAK_REALM as string ?? 'japan-trip';

  // --- What the page shows -------------------------------------------------------------------------
  let heading = $state(t('profile.title'));
  let headerEmail = $state('');
  let infoName = $state('—');
  let infoEmail = $state('—');
  let infoUsername = $state('—');
  /** The buttons start disabled and become usable once the session is known (as the imperative page did). */
  let ready = $state(false);
  let addBusy = $state(false);
  let exportBusy = $state(false);
  let passkeys = $state<PasskeysState>({ status: 'loading' });
  let backupOpen = $state(false);

  /** The account's address as the server has it (what the deletion asks to be typed). */
  let accountEmail = '';

  let exportBtn: HTMLButtonElement | undefined = $state();
  let deleteBtn: HTMLButtonElement | undefined = $state();
  let changeBtn: HTMLButtonElement | undefined = $state();

  // --- Status lines --------------------------------------------------------------------------------
  interface Status { message: string; type: 'success' | 'error'; hidden: boolean; alert: boolean }
  const quiet = (): Status => ({ message: '', type: 'success', hidden: true, alert: false });
  let statuses = $state<Record<'passkey' | 'export' | 'delete', Status>>({ passkey: quiet(), export: quiet(), delete: quiet() });

  function showStatus(key: keyof typeof statuses, message: string, type: 'success' | 'error'): void {
    const s = statuses[key];
    s.message = message; s.type = type; s.hidden = false;
    setTimeout(() => { s.hidden = true; }, 5000);
  }

  /** A message that stays until the next action (showStatus hides itself after 5 s; this one must be read). */
  function showLastingStatus(key: keyof typeof statuses, message: string): void {
    const s = statuses[key];
    s.message = message; s.type = 'error'; s.alert = true; s.hidden = false;
  }

  // --- Passkeys (Keycloak account REST API v1) -----------------------------------------------------
  interface CredentialTypeResponse { type: string; userCredentialMetadatas: Array<{ credential: PasskeyCredential }> }

  /** The passkeys Keycloak holds for this account right now (throws on any failure). */
  async function fetchPasskeys(): Promise<PasskeyCredential[]> {
    const res = await fetch(`${KEYCLOAK_URL}/realms/${KEYCLOAK_REALM}/account/credentials?type=webauthn-passwordless`, {
      credentials: 'include',
      headers: { Authorization: `Bearer ${keycloak.token}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const types = await res.json() as CredentialTypeResponse[];
    return types.find((c) => c.type === 'webauthn-passwordless')?.userCredentialMetadatas.map((m) => m.credential) ?? [];
  }

  async function loadPasskeys(): Promise<void> {
    try {
      passkeys = { status: 'ready', credentials: await fetchPasskeys() };
    } catch {
      passkeys = { status: 'error' };
    }
  }
  const listedPasskeys = (): PasskeyCredential[] => (passkeys.status === 'ready' ? passkeys.credentials : []);

  function registerWithKeycloak(): Promise<void> {
    return keycloak.login({ action: 'webauthn-register-passwordless', redirectUri: loginRedirectUri() });
  }

  async function registerPasskey(): Promise<void> {
    addBusy = true;
    try {
      await registerWithKeycloak();
    } catch {
      showStatus('passkey', t('profile.passkeys.registerError'), 'error');
      addBusy = false;
    }
  }

  // --- Password (PWD-OTP-01: mailbox code + new password in an in-app dialog, loaded on first use) ---
  function changePassword(): void {
    void import('@/modules/passwordChangeDialog').then((m) => m.openPasswordChangeDialog({ email: getUserInfo()?.email ?? '', opener: changeBtn ?? null }));
  }

  /** Passkey-only account: suggest a password as a backup (throttled, see modules/passwordBackup). */
  async function offerPasswordBackup(userKey: string | null, prefs: Record<string, unknown> | null): Promise<void> {
    if (!userKey) return;
    const store = createPrefsStore(userKey, prefs, (preferences) => updateMe({ preferences }), PASSWORD_BACKUP_FIELD);
    if (!(await shouldShowPasswordBackup({ store }))) return;
    backupOpen = true;
  }

  function renderBackup(holder: HTMLElement): void {
    renderPasswordBackupCard(holder, {
      start: async () => {
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        (await import('@/modules/passwordChangeDialog')).openPasswordChangeDialog({
          email: getUserInfo()?.email ?? '', mode: 'set', opener, onDone: () => { backupOpen = false; },
        });
      },
      onError: (message) => showToast(message, 'error'),
    });
  }

  // --- Export and account deletion (ACC-01); the dialogs load on first use -----------------------
  const dialogs = () => import('@/modules/accountDeleteDialog');

  function startDeleteReauth(): Promise<void> {
    rememberDeleteReauth();
    return reauthenticate(appPageUrl('profile.html'));
  }

  async function openAccountDeleteConfirm(opener: HTMLElement | null): Promise<void> {
    (await dialogs()).openDeleteConfirmDialog({
      email: accountEmail, opener, onReauth: startDeleteReauth,
      onDeleted: (pending) => {
        accountDeleted();
        window.location.replace(new URL(accountDeletedUrl('account-deleted.html', pending), window.location.href).href);
      },
    });
  }

  async function exportData(): Promise<void> {
    exportBusy = true;
    const result = await (await dialogs()).runExport();
    exportBusy = false;
    if (result.ok) showStatus('export', result.message, 'success');
    else showLastingStatus('export', result.message);
    await tick();
    exportBtn?.focus();
  }

  function openDeleteIntro(): void {
    void dialogs().then((m) => m.openDeleteIntroDialog({ opener: deleteBtn ?? null, onContinue: startDeleteReauth }));
  }

  function resumeDeleteAfterReauth(): void {
    if (!takeDeleteReauth()) return;
    if (!isFreshSignIn(getAuthTime())) { showLastingStatus('delete', t('profile.data.notFresh')); return; }
    void openAccountDeleteConfirm(deleteBtn ?? null);
  }

  function signOut(): void {
    // Changes made on this phone and not sent yet go with a sign-out (WP-11): ask first, only when there are some.
    void confirmSignOut(getUserInfo()?.id).then((go) => { if (go) void logout(new URL('index.html', window.location.href).href); });
  }

  // --- Delete one passkey (a Sheet, loaded on first use) -------------------------------------------
  let sheetOpen = false;

  async function openDeleteConfirm(credentialId: string, afterReauth = false): Promise<void> {
    if (sheetOpen) return;
    sheetOpen = true;
    const { openSheet } = await import('@/modules/sheet');
    const list = listedPasskeys();
    const index = list.findIndex((c) => c.id === credentialId);
    const c = list[index];
    const ui: PasskeyDeleteUi = $state({
      target: c ? [passkeyLabel(c.userLabel, positionOf(index, list.length)), registeredLine(c.createdDate)].filter(Boolean).join(' · ') : '',
      note: t('profile.passkeys.deleteNote'), busy: false, disabled: false, confirmLabel: t('common.delete'), guard: false,
    });
    const close = (): void => sheet.close();
    const parts = { ui, onCancel: () => { if (!ui.busy) close(); }, onConfirm: () => { void performDelete(credentialId, ui, close, afterReauth); }, onRegister: () => { registerWithKeycloak().catch(() => { /* non-fatal if KC unavailable */ }); } };
    const body = document.createElement('div');
    const footer = document.createDocumentFragment();
    // A fragment is a valid mount target at run time (its nodes move into the sheet footer); the typings ask for an Element.
    const views = [mount(PasskeyDelete, { target: body, props: { part: 'body', ...parts } }), mount(PasskeyDelete, { target: footer as unknown as Element, props: { part: 'footer', ...parts } })];
    const cancel = footer.querySelector<HTMLElement>('#passkey-delete-cancel');
    // Destructive: alertdialog, focus on Cancel (the safe choice), no backdrop dismissal (Sheet).
    const sheet = openSheet({
      title: t('profile.passkeys.deleteTitle'), body: body.firstElementChild ?? body, footer, role: 'alertdialog',
      describedBy: 'passkey-delete-note', initialFocus: () => cancel, canClose: () => !ui.busy,
      onClose: () => { sheetOpen = false; views.forEach((v) => void unmount(v)); },
    });
    sheet.element.id = 'passkey-delete-overlay';
    if (afterReauth) void performDelete(credentialId, ui, close, true); // the person already confirmed before leaving
  }

  // ID-D05: the server applies the rules (a recent sign-in, never the last passkey of an account without a password).
  async function performDelete(credentialId: string, ui: PasskeyDeleteUi, close: () => void, afterReauth: boolean): Promise<void> {
    const idle = (): void => { ui.busy = false; ui.disabled = false; ui.confirmLabel = t('common.delete'); };
    ui.busy = true; ui.disabled = true; ui.confirmLabel = t('common.deleting');
    try {
      await deleteMyPasskey(credentialId);
    } catch (err) {
      const failure = classifyPasskeyDeleteFailure(err);
      if (failure === 'reauth' && !afterReauth) {
        // A sign-in older than 5 minutes: sign in again, then finish this delete when the page comes back.
        ui.confirmLabel = t('profile.passkeys.confirming');
        rememberDelete(credentialId);
        ui.busy = false; // the page is leaving; if it comes back from the bfcache the dialog can still be closed
        reauthenticate(appPageUrl('profile.html')).catch(() => { idle(); showLastingStatus('passkey', deleteFailedMessage()); close(); });
        return;
      }
      idle();
      if (failure === 'last') { ui.note = deleteLastMessage(); ui.guard = true; return; }
      close();
      if (failure === 'gone') { showLastingStatus('passkey', deleteGoneMessage()); void loadPasskeys(); }
      else if (failure === 'busy') showLastingStatus('passkey', deleteBusyMessage());
      else if (failure === 'reauth') showLastingStatus('passkey', deleteNotFreshMessage()); // still not fresh enough
      else showLastingStatus('passkey', deleteFailedMessage());
      return;
    }
    idle();
    close();
    showStatus('passkey', deletedMessage(), 'success');
    await loadPasskeys();
  }

  /** Back from the Keycloak round trip of a passkey delete: finish it only with a sign-in that really is fresh. */
  async function resumePasskeyDeleteAfterReauth(): Promise<void> {
    const credentialId = takeDeleteMarker();
    if (credentialId === null) return;
    if (!isFreshSignIn(getAuthTime())) { showLastingStatus('passkey', deleteNotFreshMessage()); return; }
    if (!listedPasskeys().some((c) => c.id === credentialId)) { showLastingStatus('passkey', deleteGoneMessage()); return; }
    await openDeleteConfirm(credentialId, true);
  }

  // --- Start (called by main.ts once the session is known) -----------------------------------------
  export async function load(): Promise<void> {
    const info = getUserInfo();
    if (info) {
      const shown = cleanPersonName(info.name) || info.preferredUsername || '';
      heading = shown || t('profile.title');
      headerEmail = info.email ?? '';
      accountEmail = info.email ?? '';
      infoName = shown || '—';
      infoEmail = info.email || '—';
      infoUsername = info.preferredUsername || '—';
    }
    // The buttons work now, before any network wait: a click while the user record and passkeys load is not lost.
    ready = true;

    let prefs: Record<string, unknown> | null = null;
    try {
      const user = await getMe();
      prefs = user.preferences;
      if (user.email_verified === false && info) await showEmailVerification({ email: user.email || info.email || null, userKey: info.id });
      const apiName = cleanPersonName(user.name);
      if (apiName) { heading = apiName.split(' ')[0] ?? apiName; infoName = apiName; }
      if (user.email) { accountEmail = user.email; headerEmail = user.email; infoEmail = user.email; }
    } catch {
      // Non-critical
    }

    await loadPasskeys();
    void offerPasswordBackup(info?.id ?? null, prefs);
    resumeDeleteAfterReauth();
    void resumePasskeyDeleteAfterReauth();
    document.body.classList.add('ready');
  }
</script>

{#snippet status(id: string, s: Status)}
  <div {id} class={s.message ? `status-msg status-msg--${s.type}` : 'status-msg'} role={s.alert ? 'alert' : undefined} hidden={s.hidden}>{s.message}</div>
{/snippet}

<div class="page-card">
  <div class="profile-header">
    <h1 id="profile-name">{heading}</h1>
    <p id="profile-email">{headerEmail}</p>
    <!-- Sign out lives here, at the top of the account page: the phone header no longer carries it (WP-18). -->
    <div class="profile-session">
      <button id="btn-logout" class="btn btn-secondary" type="button" disabled={!ready} onclick={signOut}>{t('nav.signOut')}</button>
      <p class="profile-row-note">{t('profile.session.signOutNote')}</p>
    </div>
  </div>

  {#if backupOpen}<div {@attach renderBackup}></div>{/if}

  <section class="profile-section" aria-labelledby="section-info-title">
    <h2 class="profile-section-title" id="section-info-title">{t('profile.info.title')}</h2>
    <dl class="profile-dl">
      <dt>{t('profile.info.name')}</dt>
      <dd id="info-name">{infoName}</dd>
      <dt>{t('profile.info.email')}</dt>
      <dd id="info-email">{infoEmail}</dd>
      <dt>{t('profile.info.username')}</dt>
      <dd id="info-username">{infoUsername}</dd>
      <dt>{t('profile.info.password')}</dt>
      <dd><button id="btn-change-password" class="btn btn-secondary" type="button" disabled={!ready} bind:this={changeBtn} onclick={changePassword}>{t('profile.info.changePassword')}</button></dd>
    </dl>
  </section>

  <!-- Language and appearance: the selectors are mounted into these slots by initI18n (languageSwitch, themeSwitch). -->
  <div class="profile-section profile-language" data-language-slot>
    <h2 class="profile-section-title" id="section-language-title">{t('profile.language.title')}</h2>
    <p class="profile-note">{t('profile.language.note')}</p>
  </div>
  <div class="profile-section profile-appearance" data-theme-slot>
    <h2 class="profile-section-title" id="section-appearance-title">{t('profile.appearance.title')}</h2>
    <p class="profile-note">{t('profile.appearance.note')}</p>
  </div>

  <section class="profile-section" aria-labelledby="section-passkeys-title">
    <h2 class="profile-section-title" id="section-passkeys-title">{t('profile.passkeys.title')}</h2>
    <p class="profile-note">{t('profile.passkeys.note')}</p>
    <PasskeyList {passkeys} onDelete={(id) => { void openDeleteConfirm(id); }} />
    <button id="btn-add-passkey" class="btn btn-primary" type="button" disabled={!ready || addBusy} onclick={registerPasskey}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14" aria-hidden="true">
        <line x1="12" y1="5" x2="12" y2="19"/>
        <line x1="5" y1="12" x2="19" y2="12"/>
      </svg>
      <span>{t('profile.passkeys.add')}</span>
    </button>
    {@render status('passkey-status', statuses.passkey)}
  </section>

  <section class="profile-section" aria-labelledby="section-data-title">
    <h2 class="profile-section-title" id="section-data-title">{t('profile.data.title')}</h2>
    <div class="profile-row">
      <div>
        <span class="profile-row-label">{t('profile.data.export')}</span>
        <p class="profile-row-note">{t('profile.data.exportNote')}</p>
      </div>
      <button id="btn-export" class="btn btn-secondary" type="button" disabled={!ready || exportBusy} bind:this={exportBtn} onclick={() => { void exportData(); }}>{t('profile.data.export')}</button>
    </div>
    {@render status('export-status', statuses.export)}
    <div class="profile-row">
      <div>
        <span class="profile-row-label">{t('profile.data.delete')}</span>
        <p class="profile-row-note">{t('profile.data.deleteNote')}</p>
      </div>
      <button id="btn-delete-account" class="btn btn-danger" type="button" disabled={!ready} bind:this={deleteBtn} onclick={openDeleteIntro}>{t('profile.data.deleteButton')}</button>
    </div>
    {@render status('delete-status', statuses.delete)}
  </section>
</div>
