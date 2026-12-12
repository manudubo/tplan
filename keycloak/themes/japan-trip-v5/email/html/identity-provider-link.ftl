<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("identityProviderLinkPreheader", identityProviderDisplayName)>
<@layout.heading>${msg("identityProviderLinkTitle")}</@layout.heading>
<@layout.p>${msg("identityProviderLinkIntro", identityProviderDisplayName, realmName, identityProviderContext.username)}</@layout.p>
<@layout.button href=link>${msg("identityProviderLinkButton")}</@layout.button>
<@layout.note>${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}</@layout.note>
<@layout.linkLine href=link>${msg("emailLinkFallback")}</@layout.linkLine>
</@layout.emailLayout>
