<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("eventLoginErrorTitle") footer="emailFooterNotice">
${msg("eventLoginErrorIntro", event.date, event.ipAddress)}

${msg("eventAdvice")}
</@layout.emailLayout>
