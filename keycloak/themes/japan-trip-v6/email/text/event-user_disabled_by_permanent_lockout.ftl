<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("eventUserDisabledByPermanentLockoutTitle") footer="emailFooterNotice">
${msg("eventUserDisabledByPermanentLockoutIntro", event.date)}

${msg("eventAdvice")}
</@layout.emailLayout>
