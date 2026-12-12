<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("eventRemoveTotpPreheader") footer="emailFooterNotice">
<@layout.heading>${msg("eventRemoveTotpTitle")}</@layout.heading>
<@layout.p>${msg("eventRemoveTotpIntro", event.date, event.ipAddress)}</@layout.p>
<@layout.p>${msg("eventAdvice")}</@layout.p>
</@layout.emailLayout>
