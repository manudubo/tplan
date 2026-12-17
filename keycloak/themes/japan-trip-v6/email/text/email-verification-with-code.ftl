<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.emailLayout title=msg("emailVerificationCodeTitle")>
${msg("emailVerificationCodeIntro")}

${code}

${msg("emailVerificationCodeNote")}
</@layout.emailLayout>
