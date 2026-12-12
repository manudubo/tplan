/**
 * The Svelte profile view against the current page: the same elements (ids, classes, disabled state) before and after
 * the session is known, the same passkey list as modules/passkeyList.ts renders, and the status line of a failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const login = vi.fn();
vi.mock('@/auth/keycloak', () => ({
  getUserInfo: () => ({ id: 'u1', name: 'Ana Pérez', email: 'ana@example.com', preferredUsername: 'ana' }),
  logout: vi.fn(), keycloak: { token: 't', login }, keycloakBaseUrl: () => 'http://kc', loginRedirectUri: () => 'http://app/profile.html',
  reauthenticate: vi.fn(), getAuthTime: () => 0, accountDeleted: vi.fn(), appPageUrl: (p: string) => p,
}));
const deleteMyPasskey = vi.fn();
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  getMe: vi.fn(async () => ({ name: 'Ana Pérez', email: 'ana@example.com', email_verified: true, preferences: {} })),
  updateMe: vi.fn(), deleteMyPasskey,
}));
vi.mock('@/modules/passwordBackup', () => ({ PASSWORD_BACKUP_FIELD: 'x', renderPasswordBackupCard: vi.fn(), shouldShowPasswordBackup: async () => false }));
vi.mock('@/auth/signOutGuard', () => ({ confirmSignOut: async () => false }));
vi.mock('@/auth/verifyEmail', () => ({ showEmailVerification: vi.fn() }));

const credentials = [
  { id: 'a', type: 'webauthn-passwordless', userLabel: 'webauthn-passwordless 0', createdDate: Date.UTC(2026, 0, 15) },
  { id: 'b', type: 'webauthn-passwordless', userLabel: 'Pixel <b>7</b>', createdDate: Date.UTC(2026, 5, 2) },
];

await import('@/i18n/areas/profile');
const { default: Profile } = await import('../src/Profile.svelte');
const { renderPasskeyList } = await import('@/modules/passkeyList');

/** The page card of the current profile.html, as the reference. */
function currentCard(): HTMLElement {
  const html = readFileSync(resolve(__dirname, '../../../frontend/profile.html'), 'utf8');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.querySelector('main .page-card') as HTMLElement;
}
const shape = (root: Element): string[] =>
  Array.from(root.querySelectorAll('[id], button, h1, h2, dl, ul, section')).map((el) =>
    `${el.tagName.toLowerCase()}#${el.id}.${el.className}${el instanceof HTMLButtonElement && el.disabled ? '[disabled]' : ''}`);
/** Markup without Svelte's comment anchors and with attributes in one order (Svelte sets dynamic ones last). */
function normalised(root: Element): string {
  const copy = root.cloneNode(true) as Element;
  for (const el of [copy, ...Array.from(copy.querySelectorAll('*'))]) {
    const attrs = Array.from(el.attributes).map((a) => [a.name, a.value] as const).sort(([a], [b]) => a.localeCompare(b));
    attrs.forEach(([name]) => el.removeAttribute(name));
    attrs.forEach(([name, value]) => el.setAttribute(name, value));
  }
  return copy.innerHTML.replace(/<!--[^]*?-->/g, '');
}

let target: HTMLElement;
let view: ReturnType<typeof mount> & { load: () => Promise<void> };

beforeEach(() => {
  target = document.createElement('main');
  document.body.append(target);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([{ type: 'webauthn-passwordless', userCredentialMetadatas: credentials.map((credential) => ({ credential })) }]))));
  view = mount(Profile, { target }) as typeof view;
  flushSync();
});
afterEach(() => { void unmount(view); target.remove(); vi.unstubAllGlobals(); });

describe('Svelte profile view (spike)', () => {
  it('renders the same elements as profile.html before the session is known (buttons disabled, list loading)', () => {
    expect(shape(target)).toEqual(shape(currentCard()));
    expect(target.querySelector('#passkey-list .loading-row')).not.toBeNull();
  });

  it('fills the account, enables the actions and lists the passkeys exactly as passkeyList.ts does', async () => {
    await view.load();
    flushSync();
    expect(target.querySelector('#profile-name')?.textContent).toBe('Ana');
    expect(target.querySelector('#info-username')?.textContent).toBe('ana');
    for (const id of ['btn-logout', 'btn-change-password', 'btn-add-passkey', 'btn-export', 'btn-delete-account']) {
      expect((target.querySelector(`#${id}`) as HTMLButtonElement).disabled, id).toBe(false);
    }
    const reference = document.createElement('ul');
    renderPasskeyList(reference, credentials, () => {});
    expect(normalised(target.querySelector('#passkey-list')!)).toBe(normalised(reference));
    expect(target.querySelector('.passkey-name b')).toBeNull(); // SEC-09: a label is text, never HTML
  });

  it('says so when the passkey registration cannot start, and gives the button back', async () => {
    await view.load();
    login.mockRejectedValueOnce(new Error('offline'));
    (target.querySelector('#btn-add-passkey') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(target.querySelector('#passkey-status')?.hasAttribute('hidden')).toBe(false));
    expect(target.querySelector('#passkey-status')?.className).toBe('status-msg status-msg--error');
    expect((target.querySelector('#btn-add-passkey') as HTMLButtonElement).disabled).toBe(false);
  });

  it('opens the delete sheet (body and footer mounted into the shared Sheet) and guards the last passkey', async () => {
    const { ApiError } = await import('@/api/client');
    await view.load();
    (target.querySelector('[data-passkey-delete][data-credential-id="b"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('passkey-delete-overlay')).not.toBeNull());
    const sheet = document.getElementById('passkey-delete-overlay')!;
    expect(sheet.querySelector('#passkey-delete-target')?.textContent).toBe('Pixel <b>7</b> · Registered: Jun 2, 2026');
    expect(document.activeElement?.id).toBe('passkey-delete-cancel'); // destructive: focus on the safe choice
    deleteMyPasskey.mockRejectedValueOnce(new ApiError(409, 'last_passkey'));
    (sheet.querySelector('#passkey-delete-confirm') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(sheet.querySelector('[data-passkey-guard]')).not.toBeNull());
    expect(sheet.querySelector('#passkey-delete-note')?.textContent).toBe('You must register another passkey on another device before deleting this one.');
    expect((sheet.querySelector('#passkey-delete-confirm') as HTMLButtonElement).hidden).toBe(true);
    expect(document.activeElement?.hasAttribute('data-passkey-guard')).toBe(true);
    (sheet.querySelector('#passkey-delete-cancel') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('passkey-delete-overlay')).toBeNull());
  });
});
