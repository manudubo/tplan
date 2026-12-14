<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<#assign credType = event.getDetail("credential_type")!"">
<#if credType == "password"><#assign k = "eventUpdatePassword">
<#elseif credType == "webauthn-passwordless" || credType == "webauthn"><#assign k = "eventUpdatePasskey">
<#elseif credType == "otp"><#assign k = "eventUpdateTotp">
<#else><#assign k = "eventUpdateCredential"></#if>
<@layout.emailLayout title=msg(k + "Title") footer="emailFooterNotice">
<#if k == "eventUpdateCredential">
${msg(k + "Intro", credType?has_content?then(credType, "unknown"), event.date, event.ipAddress)}
<#else>
${msg(k + "Intro", event.date, event.ipAddress)}
</#if>

${msg("eventAdvice")}
</@layout.emailLayout>
