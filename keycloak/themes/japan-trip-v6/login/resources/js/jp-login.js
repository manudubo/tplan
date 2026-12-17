// Behaviour shared by every page of the japan-trip login theme. Classic script, loaded with
// `defer` from template.ftl; no inline handlers anywhere in the theme's own templates.
(function () {
  'use strict';
  // Registration is inherited from Keycloak's base theme. Normalize here so its profile
  // fields and our own sign-in forms receive the same treatment. Keep this policy in
  // sync with frontend/src/modules/formNormalization.ts; passwords may be revealed text.
  function normalizeFields(form) {
    form.querySelectorAll('input').forEach(function (input) {
      if (['text', 'email', 'url', 'tel', 'search'].indexOf(input.type) === -1 || input.disabled || input.readOnly) return;
      var identity = (input.id + ' ' + input.name + ' ' + input.autocomplete).toLowerCase();
      if (/password|secret|token|otp|one-time-code|api.?key|(?:^|[-_\s])key(?:$|[-_\s])/.test(identity)) return;
      if (input.hasAttribute('data-preserve-whitespace')) return;
      input.value = input.value.trim();
    });
  }
  ['focusout', 'click', 'keydown', 'submit'].forEach(function (type) {
    document.addEventListener(type, function (event) {
      var target = event.target;
      if (!(target instanceof Element)) return;
      var form = target.closest('form');
      if (!form) return;
      if (type === 'keydown' && (event.key !== 'Enter' || target instanceof HTMLTextAreaElement)) return;
      if (type === 'click') {
        var control = target.closest('button,input');
        if (!control || control.type !== 'submit') return;
      }
      normalizeFields(form);
    }, true);
  });

  // Double-submit guard for forms marked data-jp-once. The buttons are disabled one tick
  // after the submit event so the clicked button's name/value is still part of the post.
  function guardForm(form) {
    var buttons = form.querySelectorAll('button[type="submit"], input[type="submit"]');
    form.addEventListener('submit', function () {
      setTimeout(function () {
        form.setAttribute('aria-busy', 'true');
        buttons.forEach(function (button) { button.disabled = true; });
      }, 0);
    });
    // Back/forward cache restores the page as it was left: give the form back.
    window.addEventListener('pageshow', function (event) {
      if (!event.persisted) return;
      form.removeAttribute('aria-busy');
      buttons.forEach(function (button) { button.disabled = false; });
    });
  }
  document.querySelectorAll('form[data-jp-once]').forEach(guardForm);

  // WP-07: a phone must not open its keyboard on load (it covers the passkey button and competes
  // with the passkey sheet), so the HTML has no `autofocus`; a precise pointer (mouse, trackpad)
  // still gets the field focused, as before. Elements opt in with data-focus-when-fine.
  var fine = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: fine)').matches;
  if (fine) {
    var target = document.querySelector('[data-focus-when-fine]');
    if (target && !document.activeElement.matches('input, textarea, select') && target.offsetParent !== null) target.focus();
  }

  // K-04 (round 4, WCAG 3.3.7): the e-mail typed on the sign-in step goes with the person to "Create account",
  // instead of being asked again. Kept in this tab only (sessionStorage), only when it looks like an e-mail, and
  // removed as soon as the registration page reads it. Never overwrites what the registration form already holds.
  var CARRY_KEY = 'jp-register-email';
  function looksLikeEmail(value) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value); }
  try {
    var registerLink = document.querySelector('#kc-registration a');
    var typed = document.getElementById('username');
    if (registerLink && typed) {
      registerLink.addEventListener('click', function () {
        var value = (typed.value || '').trim();
        if (looksLikeEmail(value)) window.sessionStorage.setItem(CARRY_KEY, value);
        else window.sessionStorage.removeItem(CARRY_KEY);
      });
    }
    var carried = window.sessionStorage.getItem(CARRY_KEY);
    var registerEmail = document.querySelector('#kc-register-form input[name="email"]');
    if (carried !== null && registerEmail) {
      window.sessionStorage.removeItem(CARRY_KEY);
      if (!registerEmail.value && looksLikeEmail(carried)) registerEmail.value = carried;
    }
  } catch (e) {
    // Storage blocked (private mode, policy): the person types the e-mail, as before.
  }

  // K-01 (round 4): the sign-up form (Keycloak's base register.ftl, fields from the realm user profile) asks for
  // the e-mail only. First and last name are optional: they fold behind one text link instead of being two more
  // fields before the passkey. A name field that is required, already filled or carries an error stays in view.
  // The e-mail field gets the phone's e-mail keyboard and autofill even before the realm's html5-email annotation
  // (terraform/keycloak/main.tf) is applied.
  var registerForm = document.getElementById('kc-register-form');
  if (registerForm) {
    var registerEmailField = registerForm.querySelector('input[name="email"]');
    if (registerEmailField) {
      registerEmailField.setAttribute('inputmode', 'email');
      if (!registerEmailField.getAttribute('autocomplete')) registerEmailField.setAttribute('autocomplete', 'email');
      registerEmailField.setAttribute('autocapitalize', 'none');
      registerEmailField.setAttribute('spellcheck', 'false');
    }
    var addNameLabel = document.body.getAttribute('data-jp-add-name');
    var nameInputs = ['firstName', 'lastName'].map(function (n) { return registerForm.querySelector('input[name="' + n + '"]'); })
      .filter(function (input) { return input !== null; });
    var nameGroups = nameInputs.map(function (input) { return input.closest('.jp-field'); });
    var foldable = addNameLabel && nameInputs.length > 0 && nameGroups.every(function (g) { return g !== null; }) &&
      nameInputs.every(function (input) {
        // Keycloak's base template marks a required profile field with "*" in its label, not on the input.
        var label = registerForm.querySelector('label[for="' + input.id + '"]');
        var starred = label !== null && label.textContent.indexOf('*') !== -1;
        return !input.required && input.getAttribute('aria-required') !== 'true' && !starred && !input.value &&
          input.getAttribute('aria-invalid') !== 'true';
      });
    if (foldable) {
      var addName = document.createElement('button');
      addName.type = 'button';
      addName.id = 'jp-add-name';
      addName.className = 'jp-add-name';
      addName.textContent = addNameLabel;
      addName.setAttribute('aria-expanded', 'false');
      nameGroups[0].parentNode.insertBefore(addName, nameGroups[0]);
      nameGroups.forEach(function (g) { g.hidden = true; });
      addName.addEventListener('click', function () {
        nameGroups.forEach(function (g) { g.hidden = false; });
        addName.remove();
        nameInputs[0].focus();
      });
    }
  }

  // REG-07: without WebAuthn at all, the e-mail recovery link is the way in, not a footnote
  // (footer.ftl renders it on the passkey steps).
  if (typeof window.PublicKeyCredential === 'undefined') {
    var recovery = document.getElementById('jp-passkey-recovery');
    if (recovery) recovery.classList.add('jp-passkey-recovery--primary');
    // The enrolment page's own button cannot work here: the e-mail code is the only path, so it is the only button.
    document.documentElement.classList.add('jp-no-webauthn');
  }
})();
