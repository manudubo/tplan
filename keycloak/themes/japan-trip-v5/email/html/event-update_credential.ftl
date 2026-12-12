<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<#-- KC-EVENTS-01: the listener mails UPDATE_CREDENTIAL only (not UPDATE_PASSWORD / UPDATE_TOTP, which Keycloak raises
     together with it), so this one template covers every credential Keycloak adds or changes; the wording follows
     the credential_type detail. An unknown type is printed (escaped) in the generic message. -->
<#assign credType = event.getDetail("credential_type")!"">
<#if credType == "password"><#assign k = "eventUpdatePassword">
<#elseif credType == "webauthn-passwordless" || credType == "webauthn"><#assign k = "eventUpdatePasskey">
<#elseif credType == "otp"><#assign k = "eventUpdateTotp">
<#else><#assign k = "eventUpdateCredential"></#if>
<@layout.emailLayout preheader=msg(k + "Preheader") footer="emailFooterNotice">
<@layout.heading>${msg(k + "Title")}</@layout.heading>
<#if k == "eventUpdateCredential">
<@layout.p>${msg(k + "Intro", credType?has_content?then(credType, "unknown"), event.date, event.ipAddress)}</@layout.p>
<#else>
<@layout.p>${msg(k + "Intro", event.date, event.ipAddress)}</@layout.p>
</#if>
<@layout.p>${msg("eventAdvice")}</@layout.p>
</@layout.emailLayout>
