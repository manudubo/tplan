<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("passwordResetPreheader")>
<@layout.heading>${msg("passwordResetTitle")}</@layout.heading>
<@layout.p>${msg("passwordResetIntro", realmName)}</@layout.p>
<@layout.button href=link>${msg("passwordResetButton")}</@layout.button>
<@layout.note>${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}</@layout.note>
<@layout.note>${msg("passwordResetNote")}</@layout.note>
<@layout.linkLine href=link>${msg("emailLinkFallback")}</@layout.linkLine>
</@layout.emailLayout>
