<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("passwordResetTitle")>
${msg("passwordResetIntro", realmName)}

${msg("passwordResetButton")}:
${link}

${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}
${msg("passwordResetNote")}
</@layout.emailLayout>
