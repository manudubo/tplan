<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("orgInviteTitle")>
<#if firstName?? && lastName??>
${msg("orgInviteGreeting", firstName, lastName)}

</#if>
${msg("orgInviteIntro", organization.name, realmName)}

${msg("orgInviteButton")}:
${link}

${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}
</@layout.emailLayout>
