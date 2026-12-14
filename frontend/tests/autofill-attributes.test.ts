// Browser and password-manager autofill contract for every credential field the app renders
// itself (docs/design/PASSKEY-SIGNAL.md has the audit table; the Keycloak pages are pinned by
// tests/e2e/idp-autofill-static.spec.ts). If one of these attributes disappears, a password
// manager stops filling or offering to generate, or the SMS/e-mail code is no longer suggested.
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mountRecover, type RecoverHandle } from '@/pages/recoverView';
import { openPasswordChangeDialog } from '@/modules/passwordChangeDialog';
import { createCodeInput } from '@/modules/codeInput';
import { applyOtpAttributes, enhanceOtpInput } from '@/modules/otpInput';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, PASSWORD_RULES_ATTRIBUTE } from '@/auth/passwordRules';

const ok = { status: 202, ok: true, error: null, retryAfter: null, attemptsRemaining: null, sentTo: 'a***@b.com' };
const q = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;

function expectNewPassword(input: HTMLInputElement): void {
  expect(input.type).toBe('password');
  expect(input.getAttribute('autocomplete')).toBe('new-password');
  expect(input.getAttribute('passwordrules')).toBe(PASSWORD_RULES_ATTRIBUTE);
}

describe('autofill contract: app-rendered credential fields', () => {
  let handle: RecoverHandle | undefined;
  afterEach(() => {
    handle?.destroy();
    handle = undefined;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('passwordrules mirrors the password policy limits', () => {
    expect(PASSWORD_RULES_ATTRIBUTE).toBe(`minlength: ${MIN_PASSWORD_LENGTH}; maxlength: ${MAX_PASSWORD_LENGTH};`);
  });

  it('recover.html step 1: e-mail field is type=email, autocomplete=email, inputmode=email', () => {
    document.body.innerHTML = '<div id="root"></div>';
    handle = mountRecover(q('#root'), { prefillEmail: null }, { requestCode: vi.fn() as never, confirm: vi.fn() as never, signIn: vi.fn(), locale: 'en' });
    const email = q<HTMLInputElement>('#recover-email');
    expect(email.type).toBe('email');
    expect(email.getAttribute('autocomplete')).toBe('email');
    expect(email.inputMode).toBe('email');
    expect(email.name).toBe('email');
  });

  it('recover.html step 2: one-time-code boxes, new-password pair with passwordrules, username hint', async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const requestCode = vi.fn(async () => ok);
    handle = mountRecover(q('#root'), { prefillEmail: null }, { requestCode: requestCode as never, confirm: vi.fn() as never, signIn: vi.fn(), locale: 'en' });
    q<HTMLInputElement>('#recover-email').value = 'ana@example.com';
    q<HTMLFormElement>('form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await vi.waitFor(() => expect(handle!.step()).toBe('code'));

    const digits = Array.from(document.querySelectorAll<HTMLInputElement>('.code-input-digit'));
    expect(digits).toHaveLength(6);
    expect(digits[0]!.getAttribute('autocomplete')).toBe('one-time-code');
    for (const d of digits) expect(d.getAttribute('inputmode')).toBe('numeric');
    expectNewPassword(q('#recover-password'));
    expectNewPassword(q('#recover-confirm'));
    const hint = q<HTMLInputElement>('form input[autocomplete="username"]');
    expect(hint.value).toBe('ana@example.com');
    expect(hint.readOnly).toBe(true);
    expect(hint.hasAttribute('name')).toBe(false); // never submitted
    expect(hint.tabIndex).toBe(-1);
    expect(hint.getAttribute('aria-hidden')).toBe('true');
  });

  it('password change dialog: one-time-code + numeric, new-password pair with passwordrules, username hint', async () => {
    document.body.innerHTML = '<button id="o">x</button>';
    const request = vi.fn(async () => ({ ...ok, status: 201 }));
    openPasswordChangeDialog(
      { email: 'ana@example.com', opener: q('#o') },
      { request: request as never, confirm: vi.fn() as never, toast: vi.fn() as never, locale: 'en' },
    );
    await vi.waitFor(() => expect(q('#pwchange-resend')).toBeTruthy());
    const code = q<HTMLInputElement>('#pwchange-code');
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    expect(code.getAttribute('inputmode')).toBe('numeric');
    expectNewPassword(q('#pwchange-password'));
    expectNewPassword(q('#pwchange-confirm'));
    expect(q<HTMLInputElement>('#password-change-dialog input[autocomplete="username"]').value).toBe('ana@example.com');
    q<HTMLButtonElement>('#pwchange-cancel').click();
  });

  it('no username hint when the e-mail is unknown', async () => {
    document.body.innerHTML = '<button id="o">x</button>';
    openPasswordChangeDialog(
      { email: '', opener: q('#o') },
      { request: vi.fn(async () => ({ ...ok, status: 201 })) as never, confirm: vi.fn() as never, toast: vi.fn() as never, locale: 'en' },
    );
    await vi.waitFor(() => expect(q('#pwchange-resend')).toBeTruthy());
    expect(document.querySelector('#password-change-dialog input[autocomplete="username"]')).toBeNull();
    q<HTMLButtonElement>('#pwchange-cancel').click();
  });

  it('segmented code input (verify e-mail, recover): box 1 takes one-time-code, all boxes numeric', () => {
    const ci = createCodeInput({ idPrefix: 'c', legend: 'Code', digitLabel: (n) => `Digit ${n}` });
    const boxes = Array.from(ci.element.querySelectorAll('input'));
    expect(boxes[0]!.getAttribute('autocomplete')).toBe('one-time-code');
    expect(boxes.every((b) => b.getAttribute('inputmode') === 'numeric')).toBe(true);
    // No maxlength on the boxes: a whole-code autofill into box 1 must not be cut to one digit.
    expect(boxes.every((b) => !b.hasAttribute('maxlength'))).toBe(true);
  });

  it('single OTP field (dashboard step-up, password dialog): one-time-code, numeric, not type=number', () => {
    const input = document.createElement('input');
    applyOtpAttributes(input);
    expect(input.getAttribute('autocomplete')).toBe('one-time-code');
    expect(input.getAttribute('inputmode')).toBe('numeric');
    expect(input.type).toBe('text');
    const other = document.createElement('input');
    enhanceOtpInput(other, { onComplete: () => {} }).destroy();
    expect(other.getAttribute('autocomplete')).toBe('one-time-code');
  });
});

describe('autofill contract: sources', () => {
  const FRONTEND = path.resolve(__dirname, '..');
  const read = (rel: string) => fs.readFileSync(path.join(FRONTEND, rel), 'utf8');

  it('no HTML page switches autocomplete off on an e-mail, password or code field', () => {
    for (const file of fs.readdirSync(FRONTEND).filter((f) => f.endsWith('.html'))) {
      for (const tag of read(file).match(/<input\b[^>]*>/gi) ?? []) {
        const sensitive = /type="(password|email)"|one-time-code|name="(email|password|code|otp)/i.test(tag);
        if (sensitive) expect(tag, `${file}: ${tag}`).not.toMatch(/autocomplete="off"/i);
      }
    }
  });

  it('every source file that makes a password field also sets autocomplete new-password or current-password', () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const offenders: string[] = [];
    for (const file of walk(path.join(FRONTEND, 'src')).filter((f) => f.endsWith('.ts'))) {
      // AI-BYOK-01: the provider API key is not an account password; it must never be saved or filled
      // by the browser (autocomplete="off", docs/design/AI-ITINERARY-BYOK.md section 5).
      if (file.endsWith(path.join('pages', 'aiPlanner.ts'))) continue;
      // The same key in the editor's "Ask AI" sheet (round 3 item 2): the planner's key handling, same rule.
      if (file.endsWith(path.join('pages', 'trip-edit', 'agent', 'panel.ts'))) continue;
      const src = fs.readFileSync(file, 'utf8');
      if (/\.type = 'password'|type: 'password'/.test(src) && !/autocomplete = '(new|current)-password'|autocomplete: '(new|current)-password'/.test(src)) {
        offenders.push(path.relative(FRONTEND, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no source switches autocomplete off on a password, e-mail or code field', () => {
    for (const file of ['src/pages/recoverView.ts', 'src/modules/passwordChangeDialog.ts', 'src/auth/verifyEmail.ts', 'src/modules/otpInput.ts']) {
      expect(read(file), file).not.toMatch(/autocomplete\s*[=:]\s*['"]off['"]/);
    }
  });
});
