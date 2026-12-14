<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("eventUserDisabledByTemporaryLockoutPreheader") footer="emailFooterNotice">
<@layout.heading>${msg("eventUserDisabledByTemporaryLockoutTitle")}</@layout.heading>
<@layout.p>${msg("eventUserDisabledByTemporaryLockoutIntro", event.date)}</@layout.p>
<@layout.p>${msg("eventAdvice")}</@layout.p>
</@layout.emailLayout>
