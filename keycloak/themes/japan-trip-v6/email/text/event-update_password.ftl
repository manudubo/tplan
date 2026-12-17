<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("eventUpdatePasswordTitle") footer="emailFooterNotice">
${msg("eventUpdatePasswordIntro", event.date, event.ipAddress)}

${msg("eventAdvice")}
</@layout.emailLayout>
