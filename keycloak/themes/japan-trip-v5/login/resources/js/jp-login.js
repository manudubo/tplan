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

  // REG-07: without WebAuthn at all, the e-mail recovery link is the way in, not a footnote
  // (footer.ftl renders it on the passkey steps).
  if (typeof window.PublicKeyCredential === 'undefined') {
    var recovery = document.getElementById('jp-passkey-recovery');
    if (recovery) recovery.classList.add('jp-passkey-recovery--primary');
    // The enrolment page's own button cannot work here: the e-mail code is the only path, so it is the only button.
    document.documentElement.classList.add('jp-no-webauthn');
  }
})();
