<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("eventRemoveTotpTitle") footer="emailFooterNotice">
${msg("eventRemoveTotpIntro", event.date, event.ipAddress)}

${msg("eventAdvice")}
</@layout.emailLayout>
