<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("eventUpdateTotpTitle") footer="emailFooterNotice">
${msg("eventUpdateTotpIntro", event.date, event.ipAddress)}

${msg("eventAdvice")}
</@layout.emailLayout>
