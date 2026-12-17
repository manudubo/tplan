<#ftl output_format="HTML">
<#assign requiredActionsText = ""><#if requiredActions??><#list requiredActions as a><#assign requiredActionsText = requiredActionsText + msg("requiredAction." + a) + a?has_next?then(", ", "")></#list></#if>
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("executeActionsPreheader")>
<@layout.heading>${msg("executeActionsTitle")}</@layout.heading>
<@layout.p>${msg("executeActionsIntro", realmName, requiredActionsText)}</@layout.p>
<@layout.button href=link>${msg("executeActionsButton")}</@layout.button>
<@layout.note>${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}</@layout.note>
<@layout.linkLine href=link>${msg("emailLinkFallback")}</@layout.linkLine>
</@layout.emailLayout>
