<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("emailTestTitle") footer="emailFooterNotice">
${msg("emailTestIntro", realmName)}

</@layout.emailLayout>
