<#ftl output_format="HTML">
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("emailVerificationCodePreheader", code)>
<@layout.heading>${msg("emailVerificationCodeTitle")}</@layout.heading>
<@layout.p>${msg("emailVerificationCodeIntro")}</@layout.p>
<@layout.code code=code />
<@layout.note>${msg("emailVerificationCodeNote")}</@layout.note>
</@layout.emailLayout>
