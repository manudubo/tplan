<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("emailVerificationPreheader")>
<@layout.heading>${msg("emailVerificationTitle")}</@layout.heading>
<@layout.p>${msg("emailVerificationIntro", realmName)}</@layout.p>
<@layout.button href=link>${msg("emailVerificationButton")}</@layout.button>
<@layout.note>${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}</@layout.note>
<@layout.linkLine href=link>${msg("emailLinkFallback")}</@layout.linkLine>
</@layout.emailLayout>
