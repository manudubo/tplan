<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("emailVerificationTitle")>
${msg("emailVerificationIntro", realmName)}

${msg("emailVerificationButton")}:
${link}

${msg("emailLinkExpires", linkExpirationFormatter(linkExpiration))}
</@layout.emailLayout>
