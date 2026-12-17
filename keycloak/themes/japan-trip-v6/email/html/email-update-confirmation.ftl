<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("emailUpdateConfirmationPreheader")>
<@layout.heading>${msg("emailUpdateConfirmationTitle")}</@layout.heading>
<@layout.p>${msg("emailUpdateConfirmationIntro", realmName, newEmail)}</@layout.p>
<@layout.button href=link>${msg("emailUpdateConfirmationButton")}</@layout.button>
<@layout.note>${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}</@layout.note>
<@layout.linkLine href=link>${msg("emailLinkFallback")}</@layout.linkLine>
</@layout.emailLayout>
