// Passkey-first sign-in for the japan-trip login theme (docs/design/PASSKEY-FIRST-LOGIN.md).
// Loaded as a module on every login page (template.ftl); it looks at the page it finds:
//
//  * every page with Keycloak's passkey form (#webauth, sign-in) or the enrolment form
//    (#register): remember in this browser that a passkey was used here (passkey-device.js)
//    and which one (passkey-last.js: the prompt then asks for that passkey and does not list
//    every provider's passkeys, docs/design/PASSKEY-CHOOSER.md);
//  * the username page (#jp-passkey, rendered by passkeys.ftl):
//      - a browser that used a passkey here before gets the passkey prompt at once, with no
//        username typed, once per login attempt, and can cancel into the normal form;
//      - every other browser gets the normal form, passkeys in the autofill list of the
//        e-mail field (conditional UI) and a "Sign in with a passkey" button.
//
// Everything is progressive enhancement: the server renders the plain form, the passkey panel
// is `hidden` until this module decides to show it, and any failure here falls back to the form.

import {
  classifyCredentialError,
  createDeviceMemory,
  createTabGate,
  decideAutoPrompt,
  isFreshNavigation,
  safeStorage,
  supportsImmediateMediation,
  tabIdOf,
} from './passkey-device.js';
import { createLastCredential, lacksUserHandle, toAllowCredential } from './passkey-last.js';
import { createPostedAssertion, signalIfRejected } from './passkey-signal.js';
import { assertionToFields, buildRequestOptions, readServerParams } from './passkey-webauthn.js';

const FIELD_IDS = ['clientDataJSON', 'authenticatorData', 'signature', 'credentialId', 'userHandle'];

/**
 * @param {object} env
 * @param {Document} env.document
 * @param {Window} env.window
 * @param {Navigator} [env.navigator]
 * @param {Storage|null} [env.storage]         localStorage (default: the window's, if usable)
 * @param {Storage|null} [env.sessionStorage]  sessionStorage (default: the window's, if usable)
 * @param {() => number} [env.now]
 */
export function init(env) {
  const doc = env.document;
  const win = env.window;
  const nav = env.navigator ?? win.navigator;
  const storage = env.storage === undefined ? safeStorage(win, 'localStorage') : env.storage;
  const sessionStore = env.sessionStorage === undefined ? safeStorage(win, 'sessionStorage') : env.sessionStorage;
  const memory = createDeviceMemory({ storage, realm: doc.body?.dataset?.realm, now: env.now });

  const last = createLastCredential({ storage, realm: doc.body?.dataset?.realm, now: env.now });

  const posted = createPostedAssertion(sessionStore);

  hookMarker(doc, memory, last, posted);
  reportUnknownCredential(doc, win, posted);

  const data = doc.getElementById('jp-passkey');
  if (!data) return;
  try {
    startLoginPage({ doc, win, nav, memory, last, sessionStore, data });
  } catch (error) {
    // Never leave the user without a form because of a bug here.
    console.error('passkey-first:', error);
    revealForm(doc);
  }
}

/** The one place that says "this browser has a passkey for this realm". */
function hookMarker(doc, memory, last, posted) {
  const value = (id) => doc.getElementById(id)?.value ?? '';
  doc.getElementById('webauth')?.addEventListener('submit', () => {
    if (value('credentialId') && !value('error')) {
      memory.remember();
      last.remember(value('credentialId'));
      // Kept for one page: if the server answers "unknown passkey", the device is told (passkey-signal.js).
      posted.remember(value('credentialId'), doc.getElementById('jp-passkey')?.dataset?.rpId);
    }
  });
  doc.getElementById('register')?.addEventListener('submit', () => {
    if (value('attestationObject') && !value('error')) {
      memory.remember();
      last.remember(value('publicKeyCredentialId'), value('transports'));
    }
  });
}

/**
 * The server just refused the passkey this tab posted because it does not know it (Keycloak's
 * "webauthn-error-user-not-found": the credential was deleted from the account). The templates
 * say so with data-unknown-credential="true" on #jp-passkey-error (the passkey error page) or
 * #jp-passkey (the username page). Tell the device (Signal API), best effort, never blocking.
 */
function reportUnknownCredential(doc, win, posted) {
  try {
    const page = doc.getElementById('jp-passkey-error') ?? doc.getElementById('jp-passkey');
    signalIfRejected({
      unknown: page?.dataset?.unknownCredential === 'true',
      posted,
      PublicKeyCredential: win.PublicKeyCredential,
      hostname: win.location?.hostname,
      rpId: page?.dataset?.rpId,
    });
  } catch {
    // a signal is a courtesy to the device; the page must not depend on it
  }
}

function revealForm(doc) {
  const panel = doc.getElementById('jp-passkey-first');
  if (panel) panel.hidden = true;
  const form = doc.getElementById('kc-form');
  if (form) form.hidden = false;
  const subtitle = doc.getElementById('kc-page-subtitle');
  if (subtitle) subtitle.hidden = false;
}

function startLoginPage({ doc, win, nav, memory, last, sessionStore, data }) {
  const $ = (id) => doc.getElementById(id);
  const text = (name, fallback) => data.dataset[name] || fallback;
  const params = readServerParams(data.dataset);
  const webauthn = !!win.PublicKeyCredential && typeof nav?.credentials?.get === 'function';

  const panel = $('jp-passkey-first');
  const status = $('jp-passkey-status');
  const continueButton = $('jp-passkey-continue');
  const otherButton = $('jp-passkey-other');
  const alt = $('jp-passkey-alt');
  const altButton = $('jp-passkey-button');
  const altStatus = $('jp-passkey-alt-status');
  const formBlock = $('kc-form');
  const subtitle = $('kc-page-subtitle');
  const loginForm = $('kc-form-login');
  const usernameField = $('username');
  const passkeyForm = $('webauth');
  if (!params || !webauthn || !panel || !status || !continueButton || !otherButton || !alt || !altButton || !altStatus || !formBlock || !passkeyForm) {
    return; // no passkey on this page or in this browser: the plain form it is
  }

  const serverAllows = data.dataset.auto === 'true';
  // The login attempt is named by the tab_id in Keycloak's form action (the first page is
  // served at the /auth URL, which has no tab_id yet; every later page of the attempt has it).
  const gate = createTabGate(sessionStore, tabIdOf(passkeyForm.getAttribute('action')) || tabIdOf(win.location.href));
  let current = null; // AbortController of the request in flight
  let otherChosen = false;
  let immediate = false;
  // Ask for the passkey used last (allowCredentials) until it fails once on this page: after
  // that the request is discoverable again, so a missing or cancelled passkey is never a dead end.
  let useLast = true;

  // A passkey answer was posted from this login attempt and the next page of it is an error
  // page: the server did not accept it (the passkey was deleted, say). Stop prompting.
  if (gate.wasPending()) {
    gate.clearPending();
    if (!serverAllows) {
      memory.forget();
      last.forget();
    }
  }

  // ---- what the user sees ------------------------------------------------------------
  const say = (el, message) => {
    el.textContent = message;
  };
  function showPlain() {
    panel.hidden = true;
    formBlock.hidden = false;
    if (subtitle) subtitle.hidden = false;
    alt.hidden = false;
  }
  function showPanel(message, { busy, withOther, withForm }) {
    panel.hidden = false;
    panel.setAttribute('aria-busy', busy ? 'true' : 'false');
    say(status, message);
    continueButton.disabled = busy;
    otherButton.hidden = !withOther;
    formBlock.hidden = !withForm;
    if (subtitle) subtitle.hidden = true;
    alt.hidden = true;
  }

  // ---- the WebAuthn request ------------------------------------------------------------
  function complete(credential) {
    const fields = assertionToFields(credential);
    for (const id of FIELD_IDS) {
      const input = $(id);
      if (input) input.value = fields[id] ?? '';
    }
    gate.markPending();
    if (!panel.hidden) showPanel(text('textSigningIn', 'Signing you in…'), { busy: true, withOther: false, withForm: false });
    if (typeof passkeyForm.requestSubmit === 'function') passkeyForm.requestSubmit();
    else passkeyForm.submit();
  }

  function onError(source, error, askedForLast) {
    const kind = classifyCredentialError(error);
    const message =
      kind === 'dismissed'
        ? askedForLast
          ? text('textLastFailed', 'That passkey was not available or the request was cancelled.')
          : text('textDismissed', 'Passkey sign-in was cancelled.')
        : kind === 'blocked' || kind === 'unsupported'
          ? text('textUnsupported', 'This device cannot use a passkey here.')
          : text('textFailed', 'We could not use your passkey.');
    if (source === 'auto' || source === 'panel') {
      if (source === 'auto' && kind === 'dismissed') memory.recordMiss();
      showPanel(message, { busy: false, withOther: false, withForm: true });
      continueButton.focus();
    } else {
      say(altStatus, message);
    }
    startConditional();
  }

  /**
   * @param {'auto'|'panel'|'manual'|'conditional'} source
   *   auto: started by the page; panel: "Continue with passkey" in the panel; manual: the
   *   "Sign in with a passkey" button under the form; conditional: the e-mail field's autofill list
   */
  async function ask(source) {
    current?.abort();
    const mine = new win.AbortController();
    current = mine;
    // A passkey sheet (modal request) and the on-screen keyboard compete for the screen: drop the
    // keyboard first. Autofill (conditional) needs the focused field, so it is left alone.
    if (source !== 'conditional') {
      const active = doc.activeElement;
      if (active && active.tagName === 'INPUT' && typeof active.blur === 'function') active.blur();
    }
    const mediation = source === 'conditional' ? 'conditional' : source === 'auto' && immediate ? 'immediate' : undefined;
    // The autofill list is the browser's own chooser: never narrowed.
    const allowCredential = source !== 'conditional' && useLast ? toAllowCredential(last.read()) : null;
    try {
      const credential = await nav.credentials.get(buildRequestOptions(params, { mediation, signal: mine.signal, allowCredential }));
      if (current !== mine) return;
      if (!credential) throw Object.assign(new Error('no credential'), { name: 'NotAllowedError' });
      if (allowCredential && lacksUserHandle(credential)) {
        // Keycloak's username page identifies the user by the user handle; without it the
        // answer is useless. Ask once more, for any passkey, and stop remembering this one.
        useLast = false;
        last.forget();
        return ask(source);
      }
      complete(credential);
    } catch (error) {
      if (current !== mine) return; // superseded by a newer request or by "Use another account"
      current = null;
      if (allowCredential) useLast = false; // one try with the remembered passkey, then the browser's own list
      if (source === 'conditional') return; // autofill is optional: stay silent, as Keycloak does
      onError(source, error, !!allowCredential);
    }
  }

  async function startConditional() {
    try {
      if (formBlock.hidden || !usernameField) return;
      if (typeof win.PublicKeyCredential.isConditionalMediationAvailable !== 'function') return;
      if (!(await win.PublicKeyCredential.isConditionalMediationAvailable())) return;
      if (formBlock.hidden || current) return;
      ask('conditional');
    } catch {
      // autofill is optional
    }
  }

  // ---- buttons -------------------------------------------------------------------------
  continueButton.addEventListener('click', () => {
    showPanel(text('textWaiting', 'Waiting for your passkey.'), { busy: true, withOther: formBlock.hidden, withForm: !formBlock.hidden });
    ask('panel');
  });
  altButton.addEventListener('click', () => {
    say(altStatus, text('textWaiting', 'Waiting for your passkey.'));
    ask('manual');
  });
  otherButton.addEventListener('click', () => {
    otherChosen = true;
    current?.abort();
    current = null;
    showPlain();
    usernameField?.focus();
    startConditional();
  });
  // Another account signs in with its own credentials here: this browser's passkey memory is
  // not that account's, so it goes (it comes back with the next passkey sign-in).
  loginForm?.addEventListener('submit', () => {
    if (otherChosen) {
      memory.forget();
      last.forget();
    }
  });
  // Back/forward cache: the page is shown as it was left, but its WebAuthn request is gone.
  win.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    current?.abort();
    current = null;
    if (!panel.hidden) showPanel(text('textDismissed', 'Passkey sign-in was cancelled.'), { busy: false, withOther: false, withForm: true });
  });

  // ---- decide what the page does on load --------------------------------------------------
  const topLevel = (() => {
    try {
      return win.top === win.self;
    } catch {
      return false;
    }
  })();
  const navigationType = (() => {
    try {
      return win.performance.getEntriesByType('navigation')[0]?.type;
    } catch {
      return undefined;
    }
  })();
  const base = {
    serverAllows,
    topLevel,
    webauthn,
    markerActive: memory.isActive(),
    freshNavigation: isFreshNavigation(navigationType),
    alreadyPrompted: gate.hasPrompted(),
  };

  const settle = async () => {
    // Optimistic first answer (no platform check yet) so the panel replaces the form at once.
    if (!decideAutoPrompt({ ...base, platformAuthenticator: true }).auto) {
      showPlain();
      startConditional();
      return;
    }
    showPanel(text('textWaiting', 'Waiting for your passkey.'), { busy: true, withOther: true, withForm: false });
    let platform = false;
    try {
      platform = !!(await win.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable?.());
    } catch {
      platform = false;
    }
    if (!decideAutoPrompt({ ...base, platformAuthenticator: platform }).auto || !gate.claimAutoPrompt()) {
      showPlain();
      startConditional();
      return;
    }
    try {
      immediate = supportsImmediateMediation(await win.PublicKeyCredential.getClientCapabilities?.());
    } catch {
      immediate = false;
    }
    await visible(doc);
    if (otherChosen) return;
    ask('auto');
  };
  settle().catch((error) => {
    console.error('passkey-first:', error);
    showPlain();
  });
}

/** Resolves when the tab is in the foreground (a background tab cannot show the passkey sheet). */
function visible(doc) {
  return new Promise((resolve) => {
    if (doc.visibilityState !== 'hidden') return resolve();
    const onChange = () => {
      if (doc.visibilityState === 'hidden') return;
      doc.removeEventListener('visibilitychange', onChange);
      resolve();
    };
    doc.addEventListener('visibilitychange', onChange);
  });
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  init({ document, window });
}
