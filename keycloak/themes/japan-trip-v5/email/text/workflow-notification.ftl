<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg(subjectKey, daysRemaining, reason) footer="emailFooterNotice">
<#if messageKey == "customMessage">
${customMessage}
<#else>
${msg("workflowGreeting", user.firstName!user.username)}

${msg(messageKey, daysRemaining, reason)}
<#if daysRemaining gt 0>

${msg("workflowDaysRemaining", daysRemaining)}
</#if>

${msg("workflowContactAdmin", realmName)}
</#if>
</@layout.emailLayout>
