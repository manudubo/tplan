<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<#-- KC-EVENTS-01: the listener mails REMOVE_CREDENTIAL only (not REMOVE_TOTP); the wording follows credential_type. -->
<#assign credType = event.getDetail("credential_type")!"">
<#if credType == "webauthn-passwordless" || credType == "webauthn"><#assign k = "eventRemovePasskey">
<#elseif credType == "otp"><#assign k = "eventRemoveTotp">
<#else><#assign k = "eventRemoveCredential"></#if>
<@layout.emailLayout preheader=msg(k + "Preheader") footer="emailFooterNotice">
<@layout.heading>${msg(k + "Title")}</@layout.heading>
<#if k == "eventRemoveCredential">
<@layout.p>${msg(k + "Intro", credType?has_content?then(credType, "unknown"), event.date, event.ipAddress)}</@layout.p>
<#else>
<@layout.p>${msg(k + "Intro", event.date, event.ipAddress)}</@layout.p>
</#if>
<@layout.p>${msg("eventAdvice")}</@layout.p>
</@layout.emailLayout>
