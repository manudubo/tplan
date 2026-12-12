<script module lang="ts">
  import { intlLocale, locale, t } from '@/i18n';

  /** KC 26 Account API credential metadata (subset used here). */
  export interface PasskeyCredential {
    id: string;
    type: string;
    userLabel?: string;
    createdDate?: number;
  }

  /** What the list shows: still loading, the request failed, or the passkeys. */
  export type PasskeysState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; credentials: PasskeyCredential[] };

  /** Keycloak names a passkey it was not told a name for "webauthn-passwordless 0": that is not a label a person chose. */
  const GENERATED_LABEL = /^webauthn-passwordless(\s+\d+)?$/i;

  /** A name the person did not choose becomes "Passkey", or "Passkey 2" when there are several (the date tells them apart too). */
  export function passkeyLabel(userLabel: string | undefined, position?: number): string {
    const label = userLabel?.trim() ?? '';
    if (label !== '' && !GENERATED_LABEL.test(label)) return userLabel!;
    return position === undefined ? t('profile.passkeys.default') : t('profile.passkeys.numbered', { n: position });
  }

  /** "Registered: 15 ene 2026" (day-first in Spanish, month-first in English), or '' without a valid date. */
  export function registeredLine(createdDate: number | undefined): string {
    if (!createdDate) return '';
    const d = new Date(createdDate);
    if (Number.isNaN(d.getTime())) return '';
    const date = d.toLocaleDateString(locale() === 'es' ? intlLocale() : 'en-US', { day: 'numeric', month: 'short', year: 'numeric' });
    return t('profile.passkeys.registered', { date });
  }

  /** The position shown in a generated name: only when there are several passkeys. */
  export const positionOf = (index: number, count: number): number | undefined => (count > 1 ? index + 1 : undefined);
</script>

<script lang="ts">
  let { passkeys, onDelete }: { passkeys: PasskeysState; onDelete: (credentialId: string) => void } = $props();
</script>

<!-- SEC-09: labels are user-controlled; Svelte text expressions are always text nodes, never HTML. -->
<ul class="passkey-list" id="passkey-list">
  {#if passkeys.status === 'loading'}
    <li class="loading-row">
      <div class="loading-bar" aria-hidden="true"></div>
      <span>{t('profile.passkeys.loading')}</span>
    </li>
  {:else if passkeys.status === 'error'}
    <li class="passkey-empty">{t('profile.passkeys.loadError')}</li>
  {:else if passkeys.credentials.length === 0}
    <li class="passkey-empty">{t('profile.passkeys.empty')}</li>
  {:else}
    {#each passkeys.credentials as c, i (c.id)}
      {@const created = registeredLine(c.createdDate)}
      <li class="passkey-item" data-credential-id={c.id}>
        <div class="passkey-info">
          <!-- No white space between the spans and before the button: the same text nodes as passkeyList.ts. -->
          <span class="passkey-name">{passkeyLabel(c.userLabel, positionOf(i, passkeys.credentials.length))}</span>{#if created}<span class="passkey-meta">{created}</span>{/if}
        </div><button class="btn btn-secondary" type="button" data-credential-id={c.id} data-passkey-delete
          onclick={() => { if (c.id) onDelete(c.id); }}>{t('common.delete')}</button>
      </li>
    {/each}
  {/if}
</ul>
