<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<#--
  Resource-policy notice (Keycloak workflows; this realm does not use them today). subjectKey and
  messageKey name keys of messages_*.properties; customMessage is administrator text and is
  escaped like everything else.
-->
<@layout.emailLayout preheader=msg(subjectKey, daysRemaining, reason) footer="emailFooterNotice">
<@layout.heading>${msg(subjectKey, daysRemaining, reason)}</@layout.heading>
<#if messageKey == "customMessage">
<@layout.p>${customMessage}</@layout.p>
<#else>
<@layout.p>${msg("workflowGreeting", user.firstName!user.username)}</@layout.p>
<@layout.p>${msg(messageKey, daysRemaining, reason)}</@layout.p>
<#if daysRemaining gt 0>
<@layout.p>${msg("workflowDaysRemaining", daysRemaining)}</@layout.p>
</#if>
<@layout.note>${msg("workflowContactAdmin", realmName)}</@layout.note>
</#if>
</@layout.emailLayout>
