<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("emailUpdateConfirmationTitle")>
${msg("emailUpdateConfirmationIntro", realmName, newEmail)}

${msg("emailUpdateConfirmationButton")}:
${link}

${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}
</@layout.emailLayout>
