<#--
  The address "Back to TPlan" / "Continue" lead to. One rule for every page:
    1. the client's Base URL (Terraform sets it per profile) when Keycloak knows the client and it
       is the app. Keycloak's own clients (the account console, which the logout page falls back to
       when the request names no client) have a Base URL inside /realms/: that is not the app;
    2. else theme.properties jpAppUrl, generated from config/deploy-defaults.json
       (tests/e2e/fixtures/idp-theme/app-url.mjs; a test fails on drift).
  Empty only if the theme was edited by hand to drop jpAppUrl; callers then render no link
  (idp-theme-static.spec.ts pins that jpAppUrl is present). Never a development address.
-->
<#function appUrl>
    <#local base = (client.baseUrl)!''>
    <#if base?has_content && !base?contains('/realms/')>
        <#return base>
    </#if>
    <#return (properties.jpAppUrl)!''>
</#function>
