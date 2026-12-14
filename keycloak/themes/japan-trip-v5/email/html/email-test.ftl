<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("emailTestPreheader") footer="emailFooterNotice">
<@layout.heading>${msg("emailTestTitle")}</@layout.heading>
<@layout.p>${msg("emailTestIntro", realmName)}</@layout.p>
</@layout.emailLayout>
