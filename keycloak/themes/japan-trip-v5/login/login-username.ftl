<#import "template.ftl" as layout>
<#import "passkeys.ftl" as passkeys>
<#import "app-url.ftl" as jpApp>
<#-- Username-first step of the browser flow (flows.tf): e-mail here, then passkey or password. -->
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username') displayInfo=(realm.password && realm.registrationAllowed && !registrationDisabled??); section>
    <#if section = "header">
        ${msg("jpSignInTitle")}
    <#elseif section = "subtitle">
        ${msg("jpSignInSubtitle")}
    <#elseif section = "form">
        <@passkeys.firstPanel />
        <div id="kc-form">
            <div id="kc-form-wrapper">
                <#if realm.password>
                    <form id="kc-form-login" class="${properties.kcFormClass!}" data-jp-once action="${url.loginAction}" method="post">
                        <#if !usernameHidden??>
                            <div class="${properties.kcFormGroupClass!}">
                                <label for="username" class="${properties.kcLabelClass!}"><#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if></label>
                                <input id="username" class="${properties.kcInputClass!}" name="username"
                                       value="${(login.username!'')}" type="text" data-focus-when-fine enterkeyhint="go" dir="ltr"
                                       autocomplete="${(enableWebAuthnConditionalUI?has_content)?then('username webauthn', 'username')}"
                                       autocapitalize="none" spellcheck="false"<#if realm.loginWithEmailAllowed> inputmode="email"</#if>
                                       aria-invalid="<#if messagesPerField.existsError('username')>true<#else>false</#if>"
                                       <#if messagesPerField.existsError('username')>aria-describedby="input-error-username"</#if>/>
                                <#if messagesPerField.existsError('username')>
                                    <span id="input-error-username" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                                        ${messagesPerField.get('username')}
                                    </span>
                                </#if>
                            </div>
                        </#if>

                        <#-- PRD-02: never ticked in advance. Keycloak fills login.rememberMe from its login-hint cookie, which outlives a
                             deleted account; the person opts in on each sign-in, and signing in without it expires that cookie. -->
                        <#if realm.rememberMe && !usernameHidden??>
                            <div class="${properties.kcFormGroupClass!}">
                                <label class="${properties.kcCheckLabelClass!}" for="rememberMe">
                                    <input id="rememberMe" name="rememberMe" type="checkbox" class="${properties.kcCheckInputClass!}">
                                    <span>${msg("rememberMe")}</span>
                                </label>
                            </div>
                        </#if>

                        <div id="kc-form-buttons" class="${properties.kcFormGroupClass!}">
                            <button class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" name="login" id="kc-login" type="submit">${msg("doLogIn")}</button>
                        </div>
                    </form>
                </#if>
            </div>
        </div>
        <@passkeys.conditionalUIData />
        <#-- WP-07: recovery sits UNDER the alternative passkey button, so the primary alternative is not buried below a rescue link. -->
        <#assign recoveryApp = jpApp.appUrl()>
        <#if recoveryApp?has_content>
            <p class="jp-passkey-recovery">
                <a id="account-recovery-link" href="${recoveryApp?ensure_ends_with('/')}recover.html">${msg("jpAccountRecovery")}</a>
            </p>
        </#if>
    <#elseif section = "info">
        <#if realm.password && realm.registrationAllowed && !registrationDisabled??>
            <p id="kc-registration">${msg("noAccount")} <a href="${url.registrationUrl}">${msg("doRegister")}</a></p>
        </#if>
    <#elseif section = "socialProviders">
        <#if realm.password && social?? && social.providers?has_content>
            <div id="kc-social-providers" class="${properties.kcFormSocialAccountSectionClass!}">
                <h2 class="jp-social__title">${msg("identity-provider-login-label")}</h2>
                <ul class="${properties.kcFormSocialAccountListClass!}">
                    <#list social.providers as p>
                        <li><a data-once-link data-disabled-class="${properties.kcFormSocialAccountListButtonDisabledClass!}" id="social-${p.alias}"
                               class="${properties.kcFormSocialAccountListButtonClass!}" href="${p.loginUrl}">
                            <span class="${properties.kcFormSocialAccountNameClass!}">${p.displayName!}</span>
                        </a></li>
                    </#list>
                </ul>
            </div>
        </#if>
    </#if>
</@layout.registrationLayout>
