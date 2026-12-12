<script module lang="ts">
  /** What the delete-passkey sheet shows; a $state object shared by its two parts (body and footer). */
  export interface PasskeyDeleteUi {
    target: string;
    note: string;
    /** True while DELETE runs: the sheet refuses to close. */
    busy: boolean;
    disabled: boolean;
    confirmLabel: string;
    /** D-17/D-18: the last passkey of an account without a password; Delete hides, Register another shows. */
    guard: boolean;
  }
</script>

<script lang="ts">
  import { t } from '@/i18n';

  // The sheet (modules/sheet.ts) takes a body and a footer: this component is mounted once for each part.
  let { part, ui, onCancel, onConfirm, onRegister }: {
    part: 'body' | 'footer';
    ui: PasskeyDeleteUi;
    onCancel: () => void;
    onConfirm: () => void;
    onRegister: () => void;
  } = $props();

  let registered = false;
</script>

{#if part === 'body'}
  <div>
    <p class="passkey-delete-target" id="passkey-delete-target" hidden={ui.target === ''}>{ui.target}</p>
    <p id="passkey-delete-note">{ui.note}</p>
  </div>
{:else}
  <button type="button" class="btn btn-secondary" id="passkey-delete-cancel" onclick={onCancel}>{t('common.cancel')}</button>
  {#if ui.guard}
    <!-- D-19: same AIA call as Add passkey; the Delete button that had focus is hidden now. -->
    <button type="button" class="btn btn-primary" data-passkey-guard {@attach (el) => el.focus()}
      onclick={() => { if (!registered) { registered = true; onRegister(); } }}>{t('profile.passkeys.registerFirst')}</button>
  {/if}
  <button type="button" class="btn btn-danger" id="passkey-delete-confirm" disabled={ui.disabled} hidden={ui.guard} onclick={onConfirm}>{ui.confirmLabel}</button>
{/if}
