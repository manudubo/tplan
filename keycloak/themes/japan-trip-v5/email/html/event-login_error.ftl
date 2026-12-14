<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("eventLoginErrorPreheader") footer="emailFooterNotice">
<@layout.heading>${msg("eventLoginErrorTitle")}</@layout.heading>
<@layout.p>${msg("eventLoginErrorIntro", event.date, event.ipAddress)}</@layout.p>
<@layout.p>${msg("eventAdvice")}</@layout.p>
</@layout.emailLayout>
