<#import "footer.ftl" as loginFooter>
<#--
  Page shell for every login-theme screen: brand, ONE card, footer links. Derived from the
  `base` theme's template.ftl; differences:
    - the card is the only box (no card inside a card), and the brand sits above it;
    - the page title is always an <h1>, with an optional "subtitle" section under it;
    - the "restart login" username chip is part of the header, not a replacement for the title;
    - "Try another way" is a real submit button (no inline script handler);
    - alerts carry role="alert" and icons from the theme's own set.
-->
<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false>
<!DOCTYPE html>
<html class="${properties.kcHtmlClass!}" lang="${lang}"<#if realm.internationalizationEnabled> dir="${(locale.rtl)?then('rtl','ltr')}"</#if>>

<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />

    <#if properties.meta?has_content>
        <#list properties.meta?split(' ') as meta>
            <meta name="${meta?split('==')[0]}" content="${meta?split('==')[1]}"/>
        </#list>
    </#if>
    <meta name="color-scheme" content="light dark">
    <#-- K-03 (ronda 4, WCAG 2.4.2): the tab says which screen this is, with the same words as the <h1> ("Ingresá tu
         contraseña · TPlan"), not "Iniciar sesión en TPlan" on every step. The header is captured as markup (auto-escaped
         already, so it prints as it is); a header with markup in it (a logo on a consent screen) or none at all keeps
         the generic title, because a <title> shows tags as text. -->
    <#assign jpPageTitle><#nested "header"></#assign>
    <title><#if jpPageTitle?markup_string?contains("<") || !(jpPageTitle?markup_string?trim?has_content)>${msg("loginTitle",'TPlan')}<#else>${jpPageTitle} · TPlan</#if></title>
    <link rel="icon" href="${url.resourcesPath}/img/favicon.svg" type="image/svg+xml" />
    <#-- Inter is self-hosted (@font-face at the top of css/login.css, PRIV-01): no request to Google Fonts. -->
    <#if properties.styles?has_content>
        <#list properties.styles?split(' ') as style>
            <link href="${url.resourcesPath}/${style}?v=${properties.jpAssetVersion!}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.scripts?has_content>
        <#list properties.scripts?split(' ') as script>
            <script src="${url.resourcesPath}/${script}?v=${properties.jpAssetVersion!}" type="text/javascript" defer></script>
        </#list>
    </#if>
    <#--
      Import map: the theme's ES modules are imported by bare relative path (./passkey-device.js inside
      passkey-first.js), so the browser would request them without ?v= and serve a stale copy from its 30-day
      cache after an edit. Each module listed in theme.properties (jpModules) is mapped to its versioned URL.
      Browsers without import maps (Safari < 16.4, Chrome < 89, Firefox < 108) ignore this and use the plain URLs.
    -->
    <script type="importmap">
        {
            "imports": {
                "rfc4648": "${url.resourcesCommonPath}/vendor/rfc4648/rfc4648.js"<#if properties.jpModules?has_content><#list properties.jpModules?split(' ') as module>,
                "${url.resourcesPath}/${module}": "${url.resourcesPath}/${module}?v=${properties.jpAssetVersion!}"</#list></#if>
            }
        }
    </script>
    <script src="${url.resourcesPath}/js/menu-button-links.js" type="module"></script>
    <#-- Passkey memory and passkey-first sign-in (see the header of the script); inert on pages without a passkey form. -->
    <script src="${url.resourcesPath}/js/passkey-first.js?v=${properties.jpAssetVersion!}" type="module"></script>
    <#if scripts??>
        <#list scripts as script>
            <script src="${script}" type="text/javascript"></script>
        </#list>
    </#if>
    <script type="module">
        import { startSessionPolling } from "${url.resourcesPath}/js/authChecker.js";

        <#-- ?no_esc WHITELIST 1/2 (SEC-11, tests/e2e/idp-theme-escape-static.spec.ts): this is JavaScript inside an inline script element,
             where HTML escaping would turn & into &amp; and break the URL. ?js_string makes it safe in a JS string
             (quotes, backslash, the closing script tag and the HTML comment opener are escaped) and ?no_esc only stops the HTML pass on top. -->
        startSessionPolling(
            "${url.ssoLoginInOtherTabsUrl?js_string?no_esc}"
        );
    </script>
    <script type="module">
        document.addEventListener("click", (event) => {
            const link = event.target.closest("a[data-once-link]");

            if (!link) {
                return;
            }

            if (link.getAttribute("aria-disabled") === "true") {
                event.preventDefault();
                return;
            }

            const { disabledClass } = link.dataset;

            if (disabledClass) {
                link.classList.add(...disabledClass.trim().split(/\s+/));
            }

            link.setAttribute("role", "link");
            link.setAttribute("aria-disabled", "true");
        });
    </script>
    <#if authenticationSession??>
        <script type="module">
            import { checkAuthSession } from "${url.resourcesPath}/js/authChecker.js";

            checkAuthSession(
                "${authenticationSession.authSessionIdHash}"
            );
        </script>
    </#if>
</head>

<body class="${properties.kcBodyClass!}" data-page-id="login-${pageId}" data-realm="${(realm.name)!''}" data-jp-add-name="${msg("jpRegisterAddName")}">
<div class="${properties.kcLoginClass!}">
    <div id="kc-header" class="${properties.kcHeaderClass!}">
        <svg class="jp-brand__logo" viewBox="0 0 1657 638" fill="currentColor" fill-rule="evenodd" aria-hidden="true" focusable="false"><path d="M1206.7,633.3C1206.3,633.0 1206.0,623.8 1206.0,612.9C1206.0,593.1 1206.0,593.0 1208.2,592.6C1209.5,592.3 1268.5,591.6 1339.5,591.0C1483.1,589.7 1520.6,588.9 1529.0,586.5C1546.7,581.6 1556.5,576.6 1569.1,566.1C1587.4,551.0 1597.7,534.6 1604.2,511.0C1606.5,502.7 1606.5,501.6 1606.5,453.5L1606.5,404.5L1603.5,403.0C1572.4,387.4 1552.8,361.8 1546.5,328.7C1539.3,290.5 1561.4,247.1 1597.7,228.2C1602.2,225.9 1606.2,223.5 1606.5,223.0C1607.7,221.1 1607.3,141.7 1606.1,135.5C1597.8,94.2 1568.5,63.1 1529.5,54.2C1519.5,51.9 1458.9,50.7 1290.0,49.5C1248.5,49.1 1213.8,48.7 1212.8,48.4C1210.5,47.7 1210.4,47.4 1211.0,26.5L1211.5,7.5L1371.5,7.5C1547.0,7.5 1536.0,7.1 1556.0,13.7C1603.2,29.2 1639.1,68.2 1649.7,115.3C1651.5,123.6 1652.9,182.7 1652.0,218.5L1651.5,239.5L1644.0,240.1C1617.4,242.3 1592.9,257.9 1581.0,280.1C1577.8,286.1 1577.0,288.4 1574.6,297.5C1563.3,339.9 1596.8,384.8 1642.0,387.9L1651.5,388.5L1651.5,450.0C1651.5,515.1 1651.5,515.3 1646.6,532.5C1631.5,584.9 1585.8,625.0 1532.6,632.5C1521.1,634.1 1208.2,634.9 1206.7,633.3Z M281.5,632.0C140.0,631.5 125.9,631.3 119.5,629.7C56.3,614.3 14.8,570.4 6.5,510.0C4.6,496.0 4.3,395.1 6.2,393.2C6.9,392.5 9.5,392.0 12.0,392.0C14.6,392.0 20.1,391.1 24.4,390.0C83.3,374.9 104.7,305.2 64.0,260.7C50.0,245.4 32.5,237.7 7.5,235.7L4.5,235.5L4.5,180.5C4.5,119.9 4.5,119.9 11.2,99.7C27.0,51.9 70.0,15.4 121.3,6.3C130.9,4.6 141.6,4.5 294.0,4.5L456.5,4.5L456.8,24.9C456.9,36.2 456.7,45.7 456.2,46.2C455.8,46.6 385.7,47.4 300.5,48.0C203.0,48.6 142.5,49.4 137.5,50.1C99.0,55.2 64.3,85.0 53.7,122.1C49.4,136.8 48.8,144.9 49.2,183.5L49.5,219.5L57.8,224.0C88.5,240.6 107.8,269.6 112.0,305.2C116.3,341.5 93.2,382.4 57.8,401.2L50.0,405.4L50.0,448.6C50.0,494.3 50.6,501.7 55.1,516.0C66.8,552.9 102.2,582.1 140.5,586.5C145.8,587.1 273.4,588.8 388.0,589.9L456.5,590.5L456.8,610.9C457.0,626.6 456.7,631.5 455.8,632.2C455.1,632.6 450.4,632.9 445.5,632.7C440.6,632.6 366.8,632.3 281.5,632.0Z M998.5,504.5C950.8,496.6 924.7,467.1 924.7,421.0C924.6,389.6 939.1,366.0 967.1,351.9C985.0,343.0 1001.8,339.1 1042.0,335.0C1080.5,330.9 1092.3,327.4 1099.1,317.9C1102.8,312.7 1102.6,301.0 1098.7,295.1C1092.5,285.7 1081.7,281.5 1064.0,281.6C1047.4,281.6 1039.9,284.0 1032.5,291.4C1027.4,296.5 1027.1,297.1 1024.1,309.5L1023.4,312.5L980.2,312.8C941.2,313.0 936.9,312.9 936.3,311.4C934.7,307.2 940.8,281.1 945.5,271.9C963.6,236.8 1002.3,220.0 1065.1,220.0C1138.5,220.0 1177.4,241.7 1188.9,289.0C1191.8,301.2 1192.0,308.0 1192.4,391.5C1192.7,468.3 1193.0,474.1 1197.0,491.3C1198.9,499.8 1203.6,499.0 1153.1,499.0C1115.4,499.0 1108.1,498.8 1107.1,497.6C1105.7,496.0 1103.0,479.8 1103.0,473.2C1103.0,467.6 1102.3,467.8 1094.3,476.1C1071.6,499.7 1035.2,510.5 998.5,504.5Z M275.3,497.8C274.9,497.1 274.5,434.1 274.5,357.8C274.4,281.5 274.1,218.8 273.7,218.3C273.3,217.9 250.2,217.5 222.4,217.5C179.9,217.4 171.7,217.1 170.9,215.9C169.8,214.1 170.2,130.5 171.3,129.3C172.2,128.4 477.1,127.6 480.8,128.5L483.0,129.0L483.0,173.0L483.0,217.0L480.8,217.1C479.5,217.2 457.8,217.6 432.5,217.9L386.5,218.5L386.0,358.5L385.5,498.5L330.8,498.8C287.7,499.0 276.0,498.7 275.3,497.8Z M502.7,498.3C502.3,498.0 502.0,414.8 502.0,313.4L502.0,129.2L504.2,128.6C508.1,127.6 667.7,127.9 680.0,129.0C724.9,132.9 757.0,147.5 778.0,173.7C795.8,195.7 804.9,222.5 805.0,252.6C805.0,265.8 802.7,279.7 797.9,294.9C785.2,335.5 755.4,362.1 712.5,371.1C691.8,375.4 683.1,376.0 643.6,376.0C621.3,376.0 604.9,376.4 604.0,377.0C602.7,377.8 602.5,385.8 602.3,437.5C602.2,470.2 601.8,497.5 601.5,498.0C600.8,499.1 503.8,499.4 502.7,498.3Z M816.7,498.3C816.3,498.0 816.0,415.0 816.0,313.9C816.0,133.2 816.0,130.1 817.9,129.0C820.9,127.5 908.2,127.6 909.8,129.2C911.5,130.9 911.5,496.1 909.8,497.8C908.5,499.1 818.0,499.6 816.7,498.3Z M1213.5,497.8C1213.2,497.1 1213.1,436.2 1213.2,362.5L1213.5,228.5L1256.9,228.2C1286.4,228.1 1300.7,228.3 1301.4,229.0C1302.0,229.6 1302.6,236.4 1302.9,245.0C1303.1,253.3 1303.6,260.0 1304.0,260.0C1304.5,260.0 1305.8,258.5 1306.9,256.6C1312.2,248.1 1328.2,235.5 1341.3,229.5C1355.4,223.1 1363.5,221.6 1383.0,221.5C1425.3,221.5 1453.9,236.5 1472.3,268.5C1485.8,292.1 1487.0,304.1 1486.9,411.5C1486.9,454.9 1486.6,492.3 1486.2,494.5L1485.5,498.5L1436.0,498.5L1386.5,498.5L1386.0,417.0C1385.4,325.7 1385.7,329.5 1377.9,317.7C1362.7,294.7 1323.5,298.3 1310.6,323.8C1304.6,335.7 1304.7,333.4 1304.6,418.5C1304.6,461.4 1304.1,497.1 1303.7,497.8C1303.1,498.7 1292.9,499.0 1258.4,499.0C1223.8,499.0 1213.8,498.7 1213.5,497.8Z M1072.5,440.0C1085.3,435.2 1094.7,426.4 1099.2,415.0C1101.0,410.3 1101.4,406.9 1101.8,391.6L1102.2,373.7L1099.9,374.3C1098.6,374.6 1093.7,376.3 1089.0,378.0C1084.3,379.7 1076.9,381.8 1072.5,382.6C1068.1,383.4 1061.8,384.5 1058.5,385.1C1031.2,389.9 1019.0,399.6 1019.0,416.5C1019.0,429.5 1027.5,439.1 1041.9,442.1C1048.8,443.6 1066.0,442.4 1072.5,440.0Z M670.0,296.1C692.1,292.4 705.0,276.9 705.0,254.0C704.9,232.7 694.3,217.9 674.8,211.9C665.8,209.2 603.3,209.0 602.3,211.7C601.9,212.6 601.6,231.9 601.6,254.7C601.5,290.4 601.7,296.2 603.0,297.0C604.8,298.3 661.9,297.4 670.0,296.1Z"/></svg>
        <div id="kc-header-wrapper" class="${properties.kcHeaderWrapperClass!} sr-only">TPlan</div>
    </div>

    <main class="${properties.kcFormCardClass!}">
        <header class="${properties.kcFormHeaderClass!}">
            <#-- No language switcher on purpose (KC-I18N-01): the language comes from the browser
                 (Accept-Language), the user's saved locale or ui_locales/kc_locale on the request. -->

            <h1 id="kc-page-title"><#nested "header"></h1>

            <#assign jpSubtitle><#nested "subtitle"></#assign>
            <#if jpSubtitle?markup_string?trim?has_content>
                <p class="jp-subtitle" id="kc-page-subtitle">${jpSubtitle}</p>
            </#if>

            <#if auth?has_content && auth.showUsername() && !auth.showResetCredentials()>
                <#nested "show-username">
                <div id="kc-username" class="jp-user">
                    <span id="kc-attempted-username" class="jp-user__name">${auth.attemptedUsername}</span>
                    <a id="reset-login" class="jp-user__change" href="${url.loginRestartFlowUrl}">${msg("jpNotYou")}</a>
                </div>
            </#if>
        </header>

        <div id="kc-content">
            <div id="kc-content-wrapper">
                <#-- App-initiated actions should not see warning messages about the need to complete the action during login. -->
                <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
                    <div class="alert-${message.type} ${properties.kcAlertClass!} jp-alert--${message.type}" role="<#if message.type = 'error' || message.type = 'warning'>alert<#else>status</#if>">
                        <span class="${properties['kcFeedback' + message.type?cap_first + 'Icon']!}" aria-hidden="true"></span>
                        <#-- ?no_esc WHITELIST 2/2 (SEC-11): the one place that keeps kcSanitize + ?no_esc. message.summary is composed by
                             Keycloak (its own bundles, realm localization overrides, params); some of those strings can carry
                             light formatting that the sanitizer keeps, so escaping it would show tags as text. Every other
                             Keycloak string in this theme is plain text and takes the default HTML escape. -->
                        <span class="${properties.kcAlertTitleClass!}">${kcSanitize(message.summary)?no_esc}</span>
                    </div>
                </#if>

                <#if displayRequiredFields>
                    <p class="${properties.kcContentWrapperClass!}"><span aria-hidden="true">*</span> ${msg("requiredFields")}</p>
                </#if>

                <#nested "form">

                <#if auth?has_content && auth.showTryAnotherWayLink()>
                    <#--
                      V4-06: on the passkey step, a person with a password reached it in three steps (passkey prompt, "Try
                      another way", then "Password"). The chooser's own entry for the password form is offered here directly:
                      the same `authenticationExecution` post that chooser makes, so the server decides exactly as before
                      and passkey-first stays the default. Everything is read defensively (default values and an attempt
                      block): if Keycloak does not expose the entry, the page is the old "Try another way" page.
                    -->
                    <#assign jpPasswordExecution = ''>
                    <#assign jpSelectionCount = 0>
                    <#if (pageId!'')?starts_with('webauthn-authenticate')>
                        <#attempt>
                            <#list (auth.authenticationSelections)![] as jpSelection>
                                <#assign jpSelectionCount = jpSelectionCount + 1>
                                <#assign jpSelectionName = ((jpSelection.authExecName)!'')?lower_case>
                                <#if jpPasswordExecution == '' && jpSelectionName?contains('password') && !jpSelectionName?contains('webauthn') && !jpSelectionName?contains('passwordless')>
                                    <#assign jpPasswordExecution = (jpSelection.authExecId)!''>
                                </#if>
                            </#list>
                        <#recover>
                            <#assign jpPasswordExecution = ''>
                        </#attempt>
                    </#if>
                    <#if jpPasswordExecution?has_content>
                        <form id="kc-use-password-form" class="jp-try-another" data-jp-once action="${url.loginAction}" method="post">
                            <input type="hidden" name="authenticationExecution" value="${jpPasswordExecution}"/>
                            <button type="submit" id="jp-use-password" class="jp-btn jp-btn--secondary jp-btn--block">${msg("jpUsePassword")}</button>
                        </form>
                    </#if>
                    <#-- The chooser stays for any other way; with only passkey and password the button above is the whole choice. -->
                    <#if !jpPasswordExecution?has_content || (jpSelectionCount > 2)>
                    <form id="kc-select-try-another-way-form" class="jp-try-another" action="${url.loginAction}" method="post">
                        <input type="hidden" name="tryAnotherWay" value="on"/>
                        <button type="submit" id="try-another-way" class="jp-btn jp-btn--secondary jp-btn--block">${msg("doTryAnotherWay")}</button>
                    </form>
                    </#if>
                </#if>

                <#nested "socialProviders">

                <#-- The sign-up link is for people who are not identified yet. -->
                <#if displayInfo && !(auth?has_content && auth.showUsername() && !auth.showResetCredentials())>
                    <div id="kc-info" class="${properties.kcSignUpClass!}">
                        <div id="kc-info-wrapper" class="${properties.kcInfoAreaWrapperClass!}">
                            <#nested "info">
                        </div>
                    </div>
                </#if>

                <#-- Passkey steps: "Can't use a passkey? Get a code by email" is part of the card (footer.ftl). -->
                <@loginFooter.recovery/>
            </div>
        </div>
    </main>

    <@loginFooter.content/>
</div>
</body>
</html>
</#macro>
