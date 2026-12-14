<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("eventUpdateTotpPreheader") footer="emailFooterNotice">
<@layout.heading>${msg("eventUpdateTotpTitle")}</@layout.heading>
<@layout.p>${msg("eventUpdateTotpIntro", event.date, event.ipAddress)}</@layout.p>
<@layout.p>${msg("eventAdvice")}</@layout.p>
</@layout.emailLayout>
