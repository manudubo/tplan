<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("eventUserDisabledByTemporaryLockoutTitle") footer="emailFooterNotice">
${msg("eventUserDisabledByTemporaryLockoutIntro", event.date)}

${msg("eventAdvice")}
</@layout.emailLayout>
