<#ftl output_format="plainText">
<#--
  MAIL-02: plain-text twin of html/template.ftl. Same brand and footer; the title line plays the
  role of the HTML heading; a one-time code or a link always sits on a line of its own.
  The brand mirrors config/email-theme.json (email-theme.test.ts checks it).
-->
<#assign brand = "TPlan">
<#macro emailLayout title="" footer="emailFooterIgnore">
${brand}

${title}

<#nested>

--
${msg(footer)}
${msg("emailFooterAuto")}
</#macro>
