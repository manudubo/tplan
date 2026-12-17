<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<#assign credType = event.getDetail("credential_type")!"">
<#if credType == "webauthn-passwordless" || credType == "webauthn"><#assign k = "eventRemovePasskey">
<#elseif credType == "otp"><#assign k = "eventRemoveTotp">
<#else><#assign k = "eventRemoveCredential"></#if>
<@layout.emailLayout title=msg(k + "Title") footer="emailFooterNotice">
<#if k == "eventRemoveCredential">
${msg(k + "Intro", credType?has_content?then(credType, "unknown"), event.date, event.ipAddress)}
<#else>
${msg(k + "Intro", event.date, event.ipAddress)}
</#if>

${msg("eventAdvice")}
</@layout.emailLayout>
