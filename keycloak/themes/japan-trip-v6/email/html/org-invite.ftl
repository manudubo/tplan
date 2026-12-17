<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("orgInvitePreheader", organization.name)>
<@layout.heading>${msg("orgInviteTitle")}</@layout.heading>
<#if firstName?? && lastName??>
<@layout.p>${msg("orgInviteGreeting", firstName, lastName)}</@layout.p>
</#if>
<@layout.p>${msg("orgInviteIntro", organization.name, realmName)}</@layout.p>
<@layout.button href=link>${msg("orgInviteButton")}</@layout.button>
<@layout.note>${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}</@layout.note>
<@layout.linkLine href=link>${msg("emailLinkFallback")}</@layout.linkLine>
</@layout.emailLayout>
