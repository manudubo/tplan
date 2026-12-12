<#import "app-url.ftl" as jpApp>
<#macro recovery>
  <#assign appUrl = jpApp.appUrl()>
  <#if appUrl?has_content>
    <#--
      REG-07: passkey steps (sign-in and the sign-up enrolment) offer the e-mail recovery
      page of the app (recover.html, built from the same base URL, i.e. the Pages origin
      and path in config/deploy-defaults.json). There the backend proves the address with
      a 6-digit code and sets a password, so a passkey-only account still gets in from a
      device without WebAuthn. Rendered INSIDE the card, under the form (template.ftl calls this
      macro), as a divider row like "New here? Create account". Only the e-mail address the user
      typed is passed along (never a token or code). A small secondary link normally; when the browser has no
      WebAuthn at all, js/jp-login.js promotes it to the main action.

      NOT offered on an app-initiated action (the profile page's "add a passkey",
      kc_action=webauthn-register*), on the enrolment page or on its error page: that person is
      already signed in, so "get a code by email" makes no sense. Keycloak puts
      isAppInitiatedAction in the model of exactly those pages. The sign-up enrolment and the
      sign-in steps are not app-initiated, so they keep the link (page x flow table:
      docs/design/PASSKEY-FIRST-LOGIN.md; the condition is pinned in tests/e2e/idp-theme-static.spec.ts).
    -->
    <#assign jpPage = pageId!''>
    <#assign jpAppInitiated = isAppInitiatedAction??>
    <#if !jpAppInitiated && (jpPage?starts_with('webauthn-authenticate') || jpPage?starts_with('webauthn-register') || jpPage?starts_with('webauthn-error'))>
      <#assign jpAttempted = (auth.attemptedUsername)!''>
      <#assign jpRecoverUrl = appUrl?ensure_ends_with('/') + 'recover.html'>
      <#if jpAttempted?contains('@')>
        <#assign jpRecoverUrl = jpRecoverUrl + '?email=' + jpAttempted?url('UTF-8')>
      </#if>
      <div id="jp-passkey-recovery" class="jp-passkey-recovery">
        <a id="jp-passkey-recovery-link" href="${jpRecoverUrl}">${msg("jpPasskeyRecovery")}</a>
      </div>
    </#if>
  </#if>
</#macro>

<#macro content>
  <#-- The way back to the app: the client's Base URL (set by Terraform per profile) when Keycloak
       knows the client, else theme.properties jpAppUrl, which is generated from
       config/deploy-defaults.json (tests/e2e/fixtures/idp-theme/app-url.mjs). Pages without a
       client (already logged in, logout, login-actions/restart) are otherwise dead ends. There is
       no other address in the theme: a development one once leaked into production, and
       idp-theme-static.spec.ts forbids it. -->
  <#assign appUrl = jpApp.appUrl()>
  <#if appUrl?has_content>
  <footer class="jp-foot">
    <#-- The error page can carry the way back as its own button (error.ftl): one is enough. -->
    <#if !(jpErrorOwnsBack!false)>
    <a class="jp-idp-exit" href="${appUrl}"><svg class="jp-idp-exit__icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true" focusable="false"><path d="M20 12H4M11 5l-7 7 7 7"/></svg><span>${msg("jpBackToApp", 'TPlan')}</span></a>
    </#if>
  </footer>
  </#if>
</#macro>
