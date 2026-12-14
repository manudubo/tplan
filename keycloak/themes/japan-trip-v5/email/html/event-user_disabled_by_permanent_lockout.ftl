<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("eventUserDisabledByPermanentLockoutPreheader") footer="emailFooterNotice">
<@layout.heading>${msg("eventUserDisabledByPermanentLockoutTitle")}</@layout.heading>
<@layout.p>${msg("eventUserDisabledByPermanentLockoutIntro", event.date)}</@layout.p>
<@layout.p>${msg("eventAdvice")}</@layout.p>
</@layout.emailLayout>
