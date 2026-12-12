<#import "app-url.ftl" as jpApp>
<#import "template.ftl" as layout>
<#-- Generic notice ("You are logged out", "Your account has been updated", ...). The base page
     prints the message twice (as the title and again as the body); here it is printed once,
     and the way forward is a button. The way back to the app is the footer link.

     "You are already logged in." (alreadyLoggedIn) is a dead end in Keycloak's own page: it has
     no client, hence no Base URL, no redirect and no button. It is shown when someone with a live
     sign-in session lands on an authentication page again (login-actions/restart, a stale
     sign-up or sign-in link). The person is signed in, so the page offers to CONTINUE to the
     app and, for another identity, to SIGN OUT first. The model of this page has no client and no
     logout URL, so both addresses are built here: the app address is the client's Base URL when
     there is one, else theme.properties jpAppUrl (config/deploy-defaults.json); the logout
     endpoint is the realm's, derived from Keycloak's own restart URL (its path prefix and realm
     name are not hard-coded). Keycloak asks "Do you want to log out?" and, once confirmed, shows
     "You are logged out" with the way back to the app (footer). -->
<#assign jpAppUrl = jpApp.appUrl()>
<#assign jpAlready = (message.summary)?? && message.summary == msg("alreadyLoggedIn")>
<#assign jpLogoutUrl = ((url.loginRestartFlowUrl)!'')?keep_before('/login-actions/') + '/protocol/openid-connect/logout'>
<#-- Continue is the way back here: the footer's text link would be a second one. -->
<#if jpAlready && jpAppUrl?has_content><#global jpErrorOwnsBack = true></#if>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        <#if jpAlready>
            ${msg("jpAlreadyTitle")}
        <#elseif messageHeader??>
            ${msg("${messageHeader}")}
        <#else>
            ${message.summary}
        </#if>
    <#elseif section = "subtitle">
        <#if jpAlready>${msg("jpAlreadyBody", 'TPlan')}</#if>
    <#elseif section = "form">
      <#if jpAlready>
        <div id="kc-info-message" class="jp-actions" data-info-kind="already-logged-in">
            <#if jpAppUrl?has_content>
                <a id="jp-already-continue" class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}" href="${jpAppUrl}">${msg("jpContinueToApp", 'TPlan')}</a>
            </#if>
            <#if jpLogoutUrl?starts_with('/') || jpLogoutUrl?starts_with('http')>
                <a id="jp-already-signout" class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!} ${properties.kcButtonBlockClass!}" href="${jpLogoutUrl}">${msg("jpSignOut")}</a>
            </#if>
        </div>
      <#else>
        <div id="kc-info-message">
            <#if messageHeader?? || requiredActions??>
                <p class="instruction">${message.summary?esc}<#if requiredActions??><#list requiredActions>: <b><#items as reqActionItem>${msg("requiredAction.${reqActionItem}")}<#sep>, </#items></b></#list></#if></p>
            </#if>
            <#if !skipLink??>
                <#if pageRedirectUri?has_content>
                    <a class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" href="${pageRedirectUri}">${msg("backToApplication")}</a>
                <#elseif actionUri?has_content>
                    <a class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" href="${actionUri}">${msg("proceedWithAction")}</a>
                </#if>
            </#if>
        </div>
      </#if>
    </#if>
</@layout.registrationLayout>
