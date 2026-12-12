<#ftl output_format="plainText">
<#assign requiredActionsText = ""><#if requiredActions??><#list requiredActions as a><#assign requiredActionsText = requiredActionsText + msg("requiredAction." + a) + a?has_next?then(", ", "")></#list></#if>
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("executeActionsTitle")>
${msg("executeActionsIntro", realmName, requiredActionsText)}

${msg("executeActionsButton")}:
${link}

${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}
</@layout.emailLayout>
