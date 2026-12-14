<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("eventUpdatePasswordPreheader") footer="emailFooterNotice">
<@layout.heading>${msg("eventUpdatePasswordTitle")}</@layout.heading>
<@layout.p>${msg("eventUpdatePasswordIntro", event.date, event.ipAddress)}</@layout.p>
<@layout.p>${msg("eventAdvice")}</@layout.p>
</@layout.emailLayout>
