<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("identityProviderLinkTitle")>
${msg("identityProviderLinkIntro", identityProviderDisplayName, realmName, identityProviderContext.username)}

${msg("identityProviderLinkButton")}:
${link}

${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}
</@layout.emailLayout>
