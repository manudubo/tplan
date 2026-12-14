<#ftl output_format="HTML">
<#--
  MAIL-02: the shared look of every Keycloak e-mail (HTML part). Mirror of
  backend/src/email/layout.ts (the backend's OTP e-mail); both copy the tokens from
  config/email-theme.json and backend/src/email/email-theme.test.ts fails when they drift.

  Rules: table layout, 600 px maximum, light colours inline (clients that drop <style> keep the
  design), one <style> block with only the dark-mode and narrow-screen overrides, no <link>,
  no <script>, no web fonts, no images (the wordmark is text), hidden preheader, bulletproof
  button. Output format HTML: EVERY ${...} below (messages, links, names) is escaped, so a
  user-controlled value (realm/organisation/identity-provider names, a first name, an IP, a new
  e-mail address) can never inject markup (SEC-11). Messages hold plain text only: no HTML in
  messages_*.properties and no ?no_esc anywhere in this theme.

  Usage:
    <#import "template.ftl" as layout>
    <@layout.emailLayout preheader=msg("...")>
      <@layout.heading>${msg("...")}</@layout.heading>
      <@layout.p>${msg("...")}</@layout.p>
      <@layout.code code=code />
      <@layout.button href=link>${msg("...")}</@layout.button>
      <@layout.linkLine href=link>${msg("emailLinkFallback")}</@layout.linkLine>
      <@layout.note>${msg("...")}</@layout.note>
    </@layout.emailLayout>
-->
<#-- jp-tokens:begin -->
<#assign jp = {"brand":"TPlan","maxWidth":600,"font":{"sans":"Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif","mono":"'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', 'Courier New', monospace"},"size":{"body":16,"small":13,"heading":22,"code":36,"wordmark":18},"space":{"outer":24,"outerMobile":12,"card":32,"cardMobile":20,"block":16},"radius":0,"light":{"bg":"#f6f3ee","card":"#fffdf9","text":"#14110f","muted":"#4f4a44","subtle":"#675f57","border":"#d9d3ca","link":"#234a8f","accent":"#234a8f","button":"#234a8f","buttonText":"#ffffff","codeBg":"#f6f3ee"},"dark":{"bg":"#121214","card":"#1a1a1e","text":"#f3f0ea","muted":"#b3ada4","subtle":"#a39d94","border":"#34343a","link":"#a9bdf0","accent":"#8fabe8","button":"#2f5bb0","buttonText":"#ffffff","codeBg":"#232328"}}>
<#-- jp-tokens:end -->
<#assign L = jp.light>
<#assign D = jp.dark>
<#assign sans = "font-family:" + jp.font.sans + ";">
<#assign mono = "font-family:" + jp.font.mono + ";">

<#macro emailLayout preheader="" footer="emailFooterIgnore">
<!DOCTYPE html>
<html lang="${(locale.language)!'en'}" style="color-scheme:light dark;">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${jp.brand}</title>
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
@media (max-width:${(jp.maxWidth + 20)?c}px){
.jp-outer{padding:${jp.space.outerMobile?c}px !important}
.jp-pad{padding:${jp.space.cardMobile?c}px !important}
.jp-code{font-size:${(jp.size.code * 0.85)?round?c}px !important;letter-spacing:4px !important}
}
@media (prefers-color-scheme:dark){
.jp-bg{background-color:${D.bg} !important}
.jp-card{background-color:${D.card} !important;border-color:${D.border} !important}
.jp-accent{border-top-color:${D.accent} !important}
.jp-text{color:${D.text} !important}
.jp-muted{color:${D.muted} !important}
.jp-subtle{color:${D.subtle} !important}
.jp-link{color:${D.link} !important}
.jp-btn{background-color:${D.button} !important;border-color:${D.button} !important}
.jp-btn-text{color:${D.buttonText} !important}
.jp-code{background-color:${D.codeBg} !important;border-color:${D.border} !important;color:${D.text} !important}
.jp-rule{border-color:${D.border} !important}
}
</style>
</head>
<body class="jp-bg" style="margin:0;padding:0;background-color:${L.bg};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;opacity:0;color:${L.bg};">${preheader}<#list 1..40 as i>&#8199;&#847;&zwnj;&nbsp;</#list></div>
<table role="presentation" class="jp-bg" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${L.bg}" style="background-color:${L.bg};"><tr>
<td class="jp-outer" align="center" style="padding:${jp.space.outer?c}px 16px;">
<!--[if mso]><table role="presentation" width="${jp.maxWidth?c}" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:${jp.maxWidth?c}px;">
<tr><td class="jp-text" style="${sans}font-size:${jp.size.wordmark?c}px;line-height:1.2;font-weight:700;letter-spacing:-0.01em;color:${L.text};padding:0 0 ${jp.space.block?c}px 0;">${jp.brand}</td></tr>
<tr><td class="jp-card jp-accent jp-pad" bgcolor="${L.card}" style="background-color:${L.card};border:1px solid ${L.border};border-top:4px solid ${L.accent};border-radius:${jp.radius?c}px;padding:${jp.space.card?c}px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<#nested>
</table>
</td></tr>
<tr><td class="jp-subtle" style="${sans}font-size:${jp.size.small?c}px;line-height:1.5;color:${L.subtle};padding:${jp.space.block?c}px 0 0 0;">${msg(footer)}<br>${msg("emailFooterAuto")}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body>
</html>
</#macro>

<#macro heading>
<tr><td class="jp-text" style="${sans}font-size:${jp.size.heading?c}px;line-height:1.3;font-weight:600;color:${L.text};padding:0 0 ${jp.space.block?c}px 0;"><#nested></td></tr>
</#macro>

<#macro p>
<tr><td class="jp-text" style="${sans}font-size:${jp.size.body?c}px;line-height:1.55;color:${L.text};padding:0 0 ${jp.space.block?c}px 0;"><#nested></td></tr>
</#macro>

<#macro note>
<tr><td class="jp-subtle" style="${sans}font-size:${jp.size.small?c}px;line-height:1.5;color:${L.subtle};padding:0 0 ${jp.space.block?c}px 0;"><#nested></td></tr>
</#macro>

<#macro code code>
<tr><td style="padding:0 0 ${jp.space.block?c}px 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="jp-code" align="center" style="${mono}font-size:${jp.size.code?c}px;line-height:1.2;font-weight:700;letter-spacing:8px;color:${L.text};background-color:${L.codeBg};border:1px solid ${L.border};border-radius:${jp.radius?c}px;padding:20px 12px;text-align:center;-webkit-user-select:all;user-select:all;">${code}</td>
</tr></table></td></tr>
</#macro>

<#macro button href>
<tr><td style="padding:4px 0 ${jp.space.block?c}px 0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="jp-btn" bgcolor="${L.button}" style="background-color:${L.button};border:1px solid ${L.button};border-radius:${jp.radius?c}px;mso-padding-alt:14px 28px;">
<a class="jp-btn-text" href="${href}" target="_blank" style="${sans}display:inline-block;font-size:${jp.size.body?c}px;line-height:1.2;font-weight:600;color:${L.buttonText};text-decoration:none;padding:14px 28px;"><#nested></a>
</td></tr></table></td></tr>
</#macro>

<#macro linkLine href>
<tr><td class="jp-subtle" style="${sans}font-size:${jp.size.small?c}px;line-height:1.5;color:${L.subtle};padding:0 0 ${jp.space.block?c}px 0;"><#nested><br><a class="jp-link" href="${href}" target="_blank" style="${mono}color:${L.link};word-break:break-all;">${href}</a></td></tr>
</#macro>
