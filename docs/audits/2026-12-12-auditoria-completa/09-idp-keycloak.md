# IDP: Keycloak 26.8.1 (realm japan-trip), temas y Terraform

Resumen. El IdP está muy por encima del promedio: passkey-first con conditional UI, mediación `immediate`, `allowCredentials` con la última passkey y Signal API; temas sin PatternFly, escapados por defecto y con sólo dos `?no_esc` justificados; Terraform con más de 2.500 líneas de tests (`mock_provider`) y guardas (`precondition`) que evitan configuraciones peligrosas. Los problemas no están en el código visible sino en los bordes. (1) La recuperación: el flujo stock `reset credentials` sigue activo (`reset_password_allowed = true`) y deja que cualquiera con acceso al buzón le agregue una contraseña a una cuenta que sólo tenía passkey. Esa contraseña después se puede usar con el atajo "Usar una contraseña" del paso de passkey, y los avisos de seguridad están apagados por defecto (profundiza M5). (2) No hay niveles de autenticación: `acr` vale lo mismo para contraseña y passkey, y la re-autenticación para borrar la cuenta se basa sólo en `auth_time`. (3) El token dice `aud = japan-trip-frontend` (el cliente) en vez del recurso `japan-trip-api`. (4) La CSP del realm no tiene `script-src`, `default-src`, `base-uri` ni `form-action`. (5) El Keycloak de CI escucha en todas las interfaces del servidor de producción. (6) Secretos en el state local. (7) No hay auditoría persistente. Confirmé el hallazgo del dueño: `local-real-stack.sh` sólo enlaza `japan-trip`, así que el apply falla con `japan-trip-v4`. Tres de los cuatro temas y los cuatro temas de cuenta son código muerto que se copia a la imagen. Todo lo nuevo que pide la sección de innovación (DPoP, PAR, FAPI 2.0, step-up, Token Exchange, CIMD/MCP, SSF) ya está en Keycloak 26.8.1, nativo o como experimental, sin extensiones. El costo de probarlo es casi sólo configuración.

Contexto verificado en vivo (Keycloak local `http://localhost:8280`, sólo lecturas con la Admin REST API; ningún secreto se imprimió): `loginTheme`/`emailTheme` = `japan-trip-v4`, `accountTheme` = null, `browserFlow` = `browser-passkey`, `registrationFlow` = `registration-passkey`, `resetCredentialsFlow` = `reset credentials` (stock), `directGrantFlow` stock, client policies vacías, `dpop.bound.access.tokens` = false, `standard.token.exchange.enabled` = false, `require_pushed_authorization_requests` = false, `acr_values_supported` = `["0","1"]`, `/.well-known/oauth-protected-resource` = 404, `/.well-known/openid-credential-issuer` = 404.

## Hallazgos

### Crítico

Ninguno nuevo en esta área. Los críticos del IdP (A1 runners en el servidor de producción, A3 consola admin detrás de un header de Tailscale) ya están cubiertos; IDP-04 agrava A1.

### Alto

#### IDP-01. La recuperación por e-mail convierte una cuenta passkey-only en una con contraseña (y sin aviso por defecto)

- **Dónde**: `terraform/keycloak/main.tf:136` (`reset_password_allowed = true`); `terraform/keycloak/flows.tf:270-284` (sólo se enlazan `browser_flow` y `registration_flow`, el `reset_credentials_flow` queda en el stock); `keycloak/themes/japan-trip-v4/login/template.ftl:152-187` (atajo V4-06 "Usar una contraseña" en `webauthn-authenticate`); `terraform/keycloak/variables.tf` (`security_notice_emails` default `false`); `keycloak/themes/japan-trip-v4/email/messages/messages_es.properties:41` (`passwordResetNote`).
- **Por qué importa**: lo verifiqué en vivo: el realm usa el `reset credentials` stock (`reset-credentials-choose-user` → `reset-credential-email` → `reset-password` → `Conditional OTP`). El paso OTP nunca se dispara porque nadie tiene OTP (el browser flow no lo pide). El resultado es que el control del buzón es el único factor: quien lo tenga fija una contraseña en una cuenta que sólo tenía passkey (AAL de la cuenta = AAL del e-mail) y, desde ese momento, la cuenta tiene una credencial phishable que el atajo V4-06 pone a un toque en el paso de passkey. Con `security_notice_emails = false` (default) no sale el mail de `UPDATE_CREDENTIAL`, así que el dueño de la cuenta no se entera. Es la explicación mecánica de M5: no hace falta pasar por `recover.html`, el link "¿Olvidaste tu contraseña?" de `login-password.ftl:36` y `login.ftl:52` ya llega ahí. Además, el mail de reset dice "Tu contraseña actual sigue funcionando hasta que elijas una nueva", que es falso para un usuario sin contraseña. NIST SP 800-63B-4 (sec. 4.2 y 6.1.2.3) no admite que la recuperación baje el nivel del autenticador vinculado. WebAuthn L3 (sec. 13.4.x) y la guía de FIDO Alliance sobre recuperación de passkeys recomiendan recuperar con otra passkey o con códigos de recuperación, no con una contraseña.
- **Cómo arreglarlo**: cerrar el reset de contraseña para el usuario final y recuperar enrolando una passkey nueva, con códigos de recuperación como alternativa offline y aviso obligatorio.

```hcl
# main.tf (realm)
reset_password_allowed                    = false   # LoginActionsService rechaza /login-actions/reset-credentials
action_token_generated_by_admin_lifespan  = "15m"   # hoy 12 h (43200 s, no gestionado por Terraform)

# variables.tf
variable "security_notice_emails" {
  type    = bool
  default = true   # UPDATE_CREDENTIAL / REMOVE_CREDENTIAL siempre avisan
}
```

La recuperación pasa a ser "execute actions email" disparado por el backend desde `recover.html`, con la required action `webauthn-register-passwordless` (no `UPDATE_PASSWORD`), y la sesión se cierra en todos lados al terminar:

```ts
// backend: PUT /admin/realms/japan-trip/users/{id}/execute-actions-email?lifespan=900&client_id=japan-trip-frontend&redirect_uri=...
// body: ["webauthn-register-passwordless"]
// después: POST /admin/realms/japan-trip/users/{id}/logout
```

Como alternativa sin e-mail, sumá códigos de recuperación al browser flow, en una rama `ALTERNATIVE` junto a passkey y contraseña (Keycloak 26.3 agregó "Recovering your account if you lose your 2FA credentials"; la required action `CONFIGURE_RECOVERY_AUTHN_CODES` ya está habilitada en el realm según la API):

```hcl
resource "keycloak_authentication_subflow" "passkey_recovery_codes" {
  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.passkey_or_password.alias
  alias             = "recovery-codes"
  requirement       = "ALTERNATIVE"
  priority          = 40
}
resource "keycloak_authentication_execution" "recovery_codes" {
  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.passkey_recovery_codes.alias
  authenticator     = "auth-recovery-authn-code-form"
  requirement       = "REQUIRED"
  priority          = 10
}
```

Por último, sacá `passwordResetNote` o condicionalo a que el usuario tenga contraseña, y escribí un test e2e que afirme que `GET /realms/japan-trip/login-actions/reset-credentials` responde con error.
- **Esfuerzo**: M.

### Medio

#### IDP-02. Sin step-up ni niveles de autenticación (ACR/LoA): la contraseña y la passkey valen lo mismo

- **Dónde**: `terraform/keycloak/flows.tf` (no hay `conditional-level-of-authentication`); `terraform/keycloak/main.tf` (no hay `acr.loa.map` en el realm ni `minimum.acr.value` en el cliente); `backend/src/account/deletion.ts:45` (usa `auth_time` contra `REAUTH_MAX_AGE_S`).
- **Por qué importa**: el scope `acr` está entre los default y el token lleva `acr`, pero sólo puede valer "0" o "1" (discovery: `acr_values_supported` = `["0","1"]`). Borrar la cuenta exige un ingreso reciente, pero no que haya sido con passkey: una contraseña robada por phishing (posible por IDP-01) alcanza para borrar o compartir. RFC 9470 (OAuth 2.0 Step-Up Authentication Challenge) y OIDC Core sec. 2 y 3.1.2.1 (`acr_values`, `max_age`) resuelven justamente esto, y Keycloak lo trae nativo (`acr.loa.map`, Condition - Level of Authentication, `minimum.acr.value` desde 26.1).
- **Cómo arreglarlo**: ver la propuesta P3 con el Terraform completo. En resumen: LoA 1 = cualquier método; LoA 2 = passkey con UV en los últimos 5 minutos; el backend responde `401` con `WWW-Authenticate: Bearer error="insufficient_user_authentication", acr_values="2", max_age=300` (RFC 9470 sec. 3) y el SPA reintenta con `keycloak.login({ acr: { values: ["2"], essential: true }, maxAge: 300 })`.
- **Esfuerzo**: M.

#### IDP-03. El access token apunta al cliente y no al recurso, y le da al SPA permisos de la Account API

- **Dónde**: `terraform/keycloak/main.tf:561-568` y `client-policies.tf:58-68` (`included_client_audience = japan-trip-frontend`); `backend/src/auth/keycloak.ts:335-346` (`VALID_AUDIENCES` + `azp`); `client-policies.tf:127-157` (mapea `manage-account` y `view-profile` del cliente `account`).
- **Por qué importa**: RFC 9068 sec. 3 y RFC 8707 recomiendan que `aud` identifique al resource server. Acá el resource server existe (`japan-trip-api`, bearer-only, `main.tf:570`) pero no se usa: el audience es el `client_id` del SPA, el mismo valor que tiene el `aud` del ID token. La defensa actual (`typ == "Bearer"` + `azp`) funciona, pero mezcla las identidades del cliente y del recurso, y cualquier otro servicio que acepte `aud = japan-trip-frontend` aceptaría estos tokens. Además, con full scope off, el token trae `manage-account` (un compuesto que incluye `manage-account-links`). Un token filtrado del SPA sirve contra `/realms/japan-trip/account/*`: puede listar y borrar credenciales por la Account REST API, aunque `delete_credential` como required action esté apagada.
- **Cómo arreglarlo**:

```hcl
resource "keycloak_openid_audience_protocol_mapper" "frontend_scope_audience" {
  realm_id                   = keycloak_realm.japan_trip.id
  client_scope_id            = keycloak_openid_client_scope.frontend[0].id
  name                       = "audience-api"
  included_client_audience   = keycloak_openid_client.japan_trip_api.client_id   # "japan-trip-api"
  add_to_id_token            = false
  add_to_access_token        = true
  add_to_token_introspection = true
}
```

Backend: `VALID_AUDIENCES=japan-trip-api` y `ALLOWED_AZP=japan-trip-frontend` (o el nombre de variable que tenga la lista de `azp`). Hacé la transición en dos pasos: aceptá ambos audiences durante un despliegue y después sacá el viejo. Para la Account API, mové el listado de passkeys al backend (service account con `view-users` acotado), o pedí un segundo token con scope opcional `account-api` sólo en la pantalla de perfil (`keycloak.updateToken` no cambia el scope, así que tendría que ser un `login({scope})` silencioso con `prompt=none`).
- **Esfuerzo**: M.

#### IDP-04. El Keycloak de CI queda escuchando en todas las interfaces del servidor de producción

- **Dónde**: `scripts/ci/keycloak-flow.sh:81-89` (`docker run --network host ... -e KC_HTTP_PORT ... start-dev`, sin `KC_HTTP_HOST`); `.github/workflows/keycloak-flow.yml:45,61` (`runs-on: vars.RUNNER`, es decir, el runner self-hosted de A1).
- **Por qué importa**: con `--network host` y sin `http-host`, Quarkus escucha en `0.0.0.0`. Durante cada job, el servidor de producción expone un Keycloak en modo desarrollo (HTTP plano, hostname laxo, caches locales) con consola admin, la interfaz de management (`KC_HTTP_MANAGEMENT_PORT`) y usuarios de prueba. El mismo script ata Mailpit a `127.0.0.1` (líneas 93-94): la intención era aislar y quedó a medias. Si el firewall del host o la ACL de Tailscale lo dejan pasar, cualquier nodo de la tailnet (o internet) llega a la consola de un IdP con el tema y los flujos reales. Agrava A1.
- **Cómo arreglarlo**:

```bash
docker run -d --pull never --name "$KC_CONTAINER" --network host \
  --env-file "$KC_WORK/kc.env" \
  -e KC_HTTP_HOST=127.0.0.1 \
  -e KC_HTTP_PORT="$KC_PORT" \
  -e KC_HTTP_MANAGEMENT_PORT="$KC_MGMT_PORT" \
  ...
```

Después verificá con `ss -ltnp | grep -E ":(${KC_PORT}|${KC_MGMT_PORT})"` que ambos puertos queden en `127.0.0.1` (la interfaz de management toma por defecto el `http-host`). Si no quedan así, agregá el `--http-management-host`/equivalente de tu versión y hacé fallar el job si `ss` muestra `0.0.0.0`.
- **Esfuerzo**: S.

#### IDP-05. Secretos en claro en el state local de Terraform

- **Dónde**: `terraform/keycloak/main.tf:836-880` (`owner_admin`, `initial_password` con un usuario con rol `admin` de master); `flows.tf:346-353` (secreto de reCAPTCHA dentro de `keycloak_authentication_execution_config`); `main.tf` `smtp_server.auth.password`; secretos de clientes confidenciales (`travelmap_recovery`, worker) que el provider guarda en `client_secret`; `terraform/cloudflare/main.tf` (secreto `RESEND_API_KEY` como binding `secret_text`); `.gitignore:44-53` (state local, ignorado por git); `versions.tf` (sin bloque `backend`).
- **Por qué importa**: `sensitive = true` sólo oculta en el plan, no en el state. Cualquier copia del `terraform.tfstate` (backup, sincronización, un `tar` del repo) contiene la contraseña del admin de master, el password SMTP (Gmail, según `production.tfvars.example`), la clave de reCAPTCHA y los client secrets. El state del módulo cloudflare además guarda la API key de Resend. La documentación de HashiCorp ("Sensitive data in state") recomienda un backend cifrado o, con Terraform >= 1.10 y OpenTofu, valores efímeros o write-only.
- **Cómo arreglarlo**: (a) Backend remoto cifrado con locking (S3 con SSE-KMS y `use_lockfile = true`, o el cifrado de state nativo de OpenTofu). (b) Sacar del state lo que no hace falta: `owner_admin` creado una sola vez por script (`kcadm.sh`) en vez de con `initial_password`; secretos de clientes generados por Keycloak y leídos en runtime; si el provider lo soporta, argumentos write-only (`*_wo`), que en Terraform 1.11+ no se persisten. (c) Rotar SMTP, reCAPTCHA y Resend si el state salió alguna vez de la máquina.

```hcl
terraform {
  backend "s3" {
    bucket       = "tplan-tfstate"
    key          = "keycloak/terraform.tfstate"
    region       = "us-east-1"
    encrypt      = true
    kms_key_id   = "alias/tplan-tfstate"
    use_lockfile = true
  }
}
```
- **Esfuerzo**: M.

#### IDP-06. Client policies rotas y apagadas, full scope encendido por defecto (profundiza M4)

- **Dónde**: `terraform/keycloak/client-policies.tf:26-32` (el comentario "KNOWN BROKEN on Keycloak 26.8.1 ... corrected but NOT yet run"), `:106-112` (`scopes = jsonencode([...])` en un `map(string)`); `variables.tf` (`client_policies_enabled = false`, `frontend_full_scope_allowed = true`, `frontend_dedicated_scope = false`); en vivo, `GET /client-policies/policies` y `/profiles` vacíos.
- **Por qué importa**: M4 ya lo marcó; lo que agrego: (1) el condition `client-scopes` espera `scopes` como array JSON, y el provider manda `configuration` como `map(string)`. Si el provider no decodifica el string, Keycloak recibe `"scopes": "[\"japan-trip-frontend\"]"` y la policy nunca matchea, sin error visible (falla silenciosa). (2) Aunque se arregle, `secure-session` + `pkce-enforcer` no cubren lo que más rinde en un SPA público: exigir PAR, DPoP o al menos rechazar `response_type` implícitos y `plain` (discovery anuncia `code_challenge_methods_supported: ["plain","S256"]` a nivel realm). (3) El worker no fija `full_scope_allowed` (`main.tf:586-598`) y hereda `true`; es sólo local, pero tiene `manage-users`.
- **Cómo arreglarlo**: hacer que el CI pruebe la policy de verdad: después del apply, `GET /admin/realms/japan-trip/client-policies/policies` y comparar con `jq` que `conditions[0].configuration.scopes` sea un array. Si el provider no lo soporta, gestionar profile y policy con un `terraform_data` + `local-exec` que haga el `PUT` JSON (idempotente) mientras tanto. Perfil objetivo:

```hcl
resource "keycloak_realm_client_policy_profile" "frontend_hardening" {
  realm_id = keycloak_realm.japan_trip.id
  name     = "japan-trip-frontend-hardening"
  executor {
    name = "pkce-enforcer"
    configuration = { "auto-configure" = "true" }
  }
  executor { name = "secure-session" }
  executor {
    name = "reject-implicit-grant"          # ImplicitGrantFlowRejectExecutorFactory
    configuration = { "auto-configure" = "true" }
  }
  executor {
    name = "secure-redirect-uris-enforcer"  # 26.x: valida https y sin wildcards; las claves de config cambian entre versiones:
    # leelas de GET /admin/realms/japan-trip/client-policies/profiles?include-global-profiles=true antes de fijarlas
  }
}
```

Y, como objetivo de producción: `frontend_full_scope_allowed = false`, `frontend_dedicated_scope = true` y `client_policies_enabled = true` como defaults, con `full_scope_allowed = false` explícito en el worker.
- **Esfuerzo**: M.

#### IDP-07. La CSP del realm no limita scripts, base, formularios ni conexiones, y X-XSS-Protection está obsoleto

- **Dónde**: `terraform/keycloak/main.tf:198` (`"frame-src 'self'; frame-ancestors 'self'; object-src 'none';"`), `:202` (`x_xss_protection = "1; mode=block"`); `keycloak/themes/japan-trip-v4/login/template.ftl:44-51, 60-99` (import map y tres `<script type="module">` inline); el base `webauthn-authenticate.ftl` (no sobrescrito) también trae script inline.
- **Por qué importa**: el escapado es bueno (sólo `?js_string?no_esc` y `kcSanitize(...)?no_esc`, con un test que los inventaría), pero la CSP es la red cuando algo se escapa mal en un tema heredado del base o en una actualización de Keycloak. Sin `script-src`/`default-src`, cualquier inyección ejecuta; sin `base-uri`, un `<base>` inyectado redirige los módulos relativos (el tema importa `./passkey-*.js`); sin `form-action`, un form inyectado puede postear credenciales afuera. `X-XSS-Protection: 1; mode=block` está desaconsejado por OWASP (Secure Headers Project recomienda `0`) porque el filtro XSS de los navegadores viejos introducía fugas; los navegadores actuales lo ignoran. Ojo con un detalle: Chrome aplica `form-action` a toda la cadena de redirects posterior al POST, así que el login (POST a Keycloak → 302 al SPA) se rompe si `form-action` no incluye los orígenes de la app.
- **Cómo arreglarlo**: primero en report-only, con las URIs exactas de la app:

```hcl
locals {
  csp_form_action = join(" ", concat(["'self'"], local.app_origins))
  csp = join("; ", [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",          # inline de Keycloak (authChecker, webauthn) sin nonce en los temas
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action ${local.csp_form_action}",
  ])
}
headers {
  content_security_policy             = local.csp
  content_security_policy_report_only = replace(local.csp, "'unsafe-inline'", "")   # medir qué rompe un script-src sin inline
  x_xss_protection                    = "0"
  # resto igual
}
```

A mediano plazo: mover los tres scripts inline del tema a un módulo externo que lea `data-*` (por ejemplo, `data-sso-other-tabs-url` y `data-auth-session-hash` en `<body>`). El import map es estático por despliegue: se puede permitir con su `sha256-...` calculado en el build (un test ya genera `jpAssetVersion`). Eso deja `script-src 'self' 'sha256-…'` para todo lo que es del tema; las páginas del base que tienen script inline siguen necesitando `'unsafe-inline'` o un override.
- **Esfuerzo**: M.

#### IDP-08. `local-real-stack.sh` sólo enlaza el tema `japan-trip`, pero Terraform activa `japan-trip-v4` (hallazgo del dueño, confirmado)

- **Dónde**: `scripts/ci/local-real-stack.sh:137-138`; `terraform/keycloak/main.tf:19` (`active_login_theme = "japan-trip-v4"`).
- **Por qué importa**: lo confirmé. Las líneas 137-138 hacen `rm -rf "$KC_HOME/themes/japan-trip"` y `ln -s "$REPO/keycloak/themes/japan-trip" ...`. Keycloak arranca, pero el `PUT` del realm con `loginTheme = japan-trip-v4` falla porque el tema no existe. En `$LRS_DIR/keycloak/themes/` los symlinks a v2, v3 y v4 se crearon a mano a la misma hora (01:35), es decir, alguien hizo el workaround. Además, el stack local testea `japan-trip`, un tema distinto del que corre en producción. `keycloak-flow.sh` no tiene el problema porque monta `keycloak/themes` completo (`-v ...:/opt/keycloak/themes:ro`).
- **Cómo arreglarlo**:

```bash
# The realm themes are the checkout's own, so a spec run tests the theme being edited.
for dir in "$REPO"/keycloak/themes/*/; do
  name=$(basename "$dir")
  rm -rf "$KC_HOME/themes/$name"
  ln -s "$REPO/keycloak/themes/$name" "$KC_HOME/themes/$name"
done
active=$(sed -n 's/^ *active_login_theme *= *"\(.*\)".*/\1/p' "$REPO/terraform/keycloak/main.tf")
[ -d "$KC_HOME/themes/$active" ] || die "theme $active (terraform active_login_theme) is not linked"
```
- **Esfuerzo**: S.

#### IDP-09. Sin auditoría persistente: los eventos de usuario y de admin no se guardan

- **Dónde**: `terraform/keycloak/main.tf:644-694` (`events_enabled = local.store_user_events`, `admin_events_enabled = var.store_admin_events`); `variables.tf` (`store_*` en `false`); en vivo, `eventsEnabled = false`, listeners `jboss-logging` y `email`.
- **Por qué importa**: con todo apagado, el único rastro de un login, un cambio de credencial o una acción de admin es la salida de `jboss-logging`, con el nivel por defecto (`DEBUG` para éxitos, `WARN` para errores), que en producción no se ve. Ante una toma de cuenta (IDP-01) no hay forma de reconstruir qué pasó. ISO 27001 A.8.15, NIST 800-53 AU-2/AU-12 y cualquier práctica de IAM piden eventos de autenticación y administración con retención.
- **Cómo arreglarlo**:

```hcl
resource "keycloak_realm_events" "events" {
  realm_id                     = keycloak_realm.japan_trip.id
  events_enabled               = true
  events_expiration            = 7776000   # 90 días
  enabled_event_types = [
    "LOGIN", "LOGIN_ERROR", "LOGOUT", "CODE_TO_TOKEN_ERROR", "REFRESH_TOKEN_ERROR",
    "UPDATE_CREDENTIAL", "REMOVE_CREDENTIAL", "SEND_RESET_PASSWORD", "RESET_PASSWORD",
    "UPDATE_EMAIL", "DELETE_ACCOUNT", "EXECUTE_ACTIONS", "EXECUTE_ACTION_TOKEN",
    "USER_DISABLED_BY_TEMPORARY_LOCKOUT", "USER_DISABLED_BY_PERMANENT_LOCKOUT",
  ]
  admin_events_enabled         = true
  admin_events_details_enabled = true    # el representation; no incluye credenciales
  events_listeners             = ["jboss-logging", "email"]
}
```

Y en el contenedor: `KC_SPI_EVENTS_LISTENER__JBOSS_LOGGING__SUCCESS_LEVEL=info` para que los éxitos lleguen al log que se recolecta.
- **Esfuerzo**: S.

### Bajo

#### IDP-10. `webauthn_discoverable_credential` sigue con default `false` (atributo deprecado) aunque la imagen es 26.8.1

- **Dónde**: `terraform/keycloak/variables.tf:483-492` ("The deployed image is 26.6.1"); `main.tf:225-230`; `tests/webauthn.tftest.hcl:2,32`; `keycloak/Dockerfile:1,9` (26.8.1).
- **Por qué importa**: 26.7.0 reemplazó "Require Discoverable Credential" por "Discoverable credential" (`required|preferred|discouraged`, alineado con `residentKey` de WebAuthn L3) y anunció que el viejo se va a quitar. El comentario y el test describen una imagen que ya no se despliega; el día que se quite el atributo, el apply de producción falla. `production.tfvars.example:60` ya dice 26.8.1.
- **Cómo arreglarlo**: `default = true` en la variable, actualizar el comentario y el test, y dejar la rama `require_resident_key` sólo detrás de una variable explícita para entornos viejos.
- **Esfuerzo**: S.

#### IDP-11. `master-passkeys.tf` se contradice y su flujo puede pedir la passkey dos veces

- **Dónde**: `terraform/keycloak/master-passkeys.tf:43` (`passwordless_passkeys_enabled = true`) frente al comentario de `:126` ("passwordless_passkeys_enabled = false"); el flujo de master (`:145-313`) no replica la rama `passkey-done` de `flows.tf`.
- **Por qué importa**: con passkeys habilitadas en el username form, el usuario que ya se autenticó con passkey en el formulario vuelve a recibir el paso `webauthn-authenticator-passwordless`. `flows.tf:209-240` documenta exactamente ese problema y lo resuelve con `conditional-credential`, pero la solución no se llevó a master. Como el comentario dice lo contrario del código, el próximo que lo lea va a razonar mal sobre la consola admin (A3).
- **Cómo arreglarlo**: replicar `passkey_done` (`conditional-credential` con `credentials = webauthn-passwordless`, `included = true` + `allow-access-authenticator`) en el subflow de master, y corregir el comentario. Mejor todavía: un módulo Terraform `passkey_browser_flow` que usen los dos realms.
- **Esfuerzo**: S.

#### IDP-12. Tres temas de login y los cuatro de cuenta están muertos pero van en la imagen

- **Dónde**: `keycloak/Dockerfile` (copia `keycloak/themes/` completo); `keycloak/themes/japan-trip/`, `japan-trip-v2/`, `japan-trip-v3/`; `*/account/` (el realm tiene `accountTheme = null`, así que se usa el `keycloak.v3` stock); `keycloak/README.md` (dice que v2 es "candidate").
- **Por qué importa**: son unas 9.500 líneas de deuda que los tests y las revisiones tienen que cargar. Comparando con v4 (sha256 y `diff`): v3 difiere sólo en el atajo V4-06 y en CSS; v2 en marca y CSS; `japan-trip` además tiene seis `kcSanitize(...)?no_esc` que v2-v4 ya eliminaron (`login.ftl`, `login-username.ftl`, `login-password.ftl`, `login-reset-password.ftl`, `webauthn-error.ftl`, `info.ftl`, `error.ftl`) y el `startSessionPolling("${kcSanitize(url...)?no_esc}")`, que mete un sanitizador HTML en un string JS. Un admin puede elegir cualquiera desde la consola. A eso se suma IDP-08, donde el stack local probaba justamente el tema muerto.
- **Cómo arreglarlo**: borrar `japan-trip`, `japan-trip-v2` y `japan-trip-v3`; renombrar `japan-trip-v4` a `tplan` (con `moved`/cambio de `active_login_theme`); o activar el tema de cuenta (`account_theme = "japan-trip-v4"`, que hoy no se usa) o borrarlo.
- **Esfuerzo**: S.

#### IDP-13. El e-mail viaja en la query de `recover.html`

- **Dónde**: `keycloak/themes/japan-trip-v4/login/footer.ftl:26-29`.
- **Por qué importa**: `?email=<attemptedUsername>` deja el e-mail en el historial del navegador, en los logs de GitHub Pages y en cualquier analítica de la página. No es secreto, pero es PII que no necesita salir de la sesión.
- **Cómo arreglarlo**: usar fragmento (`recover.html#email=...`, que no se envía al servidor) y que `recover.html` lo lea de `location.hash` y lo borre con `history.replaceState`.
- **Esfuerzo**: S.

#### IDP-14. i18n inconsistente: el tema dice `defaultLocale=es`, el realm dice `en`

- **Dónde**: `keycloak/themes/japan-trip-v4/login/theme.properties:25-26` y `email/theme.properties`; `terraform/keycloak/main.tf` (`internationalization { supported_locales = ["en","es"], default_locale = "en" }`).
- **Por qué importa**: con i18n habilitada en el realm, el `default_locale` del realm gana y el del tema no se usa. Un usuario sin `Accept-Language` ve inglés en el login y, según cómo se resuelva la locale del mail (atributo `locale` del usuario), puede recibir los mails en otro idioma. Dos fuentes de verdad.
- **Cómo arreglarlo**: definir el idioma por defecto en un solo lugar (el realm, `default_locale = "es"` si el público es rioplatense) y borrar `defaultLocale` del tema. Agregar `update_user_locale` al flujo para persistir la elección.
- **Esfuerzo**: S.

#### IDP-15. `tabindex` positivos en los formularios

- **Dónde**: `login.ftl:15,24,45,52,57,65`; `login-password.ftl:17,36,40`.
- **Por qué importa**: WCAG 2.2 SC 2.4.3 (Focus Order). Con `tabindex` 1-6 el orden de tabulación deja de seguir el DOM (el botón Ingresar tiene 4 y el link de olvido 5, que visualmente va antes) y rompe la navegación con lector de pantalla en mobile.
- **Cómo arreglarlo**: sacar todos los `tabindex` positivos y ordenar el DOM.
- **Esfuerzo**: S.

#### IDP-16. `docker-compose.yml` publica Keycloak y Postgres en todas las interfaces con credenciales triviales

- **Dónde**: `keycloak/docker-compose.yml` (puertos `5432`, `8080`, `1025`, `8025` sin `127.0.0.1:`; credenciales de admin y de Postgres por defecto, con valores triviales de ejemplo).
- **Por qué importa**: es para desarrollo, pero en una laptop en una red compartida expone un Keycloak `start-dev` con admin trivial y la base.
- **Cómo arreglarlo**: `"127.0.0.1:8080:8080"` (y lo mismo para el resto) y credenciales tomadas de un `.env` no versionado.
- **Esfuerzo**: S.

#### IDP-17. `railway.toml`, `README.md` e `import.sh` desactualizados

- **Dónde**: `keycloak/railway.toml` (`healthcheckPath = "/health/ready"` en el puerto principal); `keycloak/README.md` (versión 26.6.1, v2 "candidate", diagrama sin `passkey-done`); `terraform/keycloak/import.sh` (importa unos 15 recursos; faltan `passkey_done`, el registro, los scopes, las bindings).
- **Por qué importa**: desde Keycloak 25 los endpoints de health están en la interfaz de management (puerto 9000) y requieren `KC_HEALTH_ENABLED=true`, así que el health check de Railway nunca da verde: o el despliegue no existe, o está roto. Un `import.sh` incompleto lleva a un `apply` que intenta crear lo que ya existe (409) o a drift.
- **Cómo arreglarlo**: borrar `railway.toml` si no se usa; regenerar el README desde `flows.tf`; reemplazar `import.sh` por bloques `import {}` declarativos (Terraform >= 1.5), que se testean con `terraform plan`.
- **Esfuerzo**: S.

#### IDP-18. Refresh token con un reuso extra

- **Dónde**: `terraform/keycloak/main.tf:70,163-164` (`refresh_token_max_reuse = coalesce(var.refresh_token_max_reuse, 1)`).
- **Por qué importa**: con `revoke_refresh_token = true` y `max_reuse = 1`, cada refresh token se acepta dos veces. Draft BCP de OAuth para apps de navegador (sec. 6.2.2) y OAuth 2.1 sec. 4.3.1 piden rotación con detección de reuso; un reuso permitido abre una ventana para un refresh token robado. Entiendo el motivo (dos pestañas que refrescan a la vez), pero keycloak-js ya serializa `updateToken` dentro de una pestaña, y entre pestañas se puede coordinar con `BroadcastChannel`/Web Locks.
- **Cómo arreglarlo**: `refresh_token_max_reuse = 0` y coordinación entre pestañas en el frontend, o, mejor, DPoP en los refresh tokens del cliente público (ver Innovación).
- **Esfuerzo**: S.

#### IDP-19. Configuración del realm que Terraform no gestiona (drift silencioso)

- **Dónde**: en vivo: `actionTokenGeneratedByAdminLifespan = 43200`; políticas de client registration anónima (trusted-hosts vacío, max-clients 200, consent-required, full-scope-disabled, allowed-protocol-mappers); flows `reset credentials`, `direct grant`, `first broker login`; `otpPolicyAlgorithm = HmacSHA1`; `defaultSignatureAlgorithm` vacío (RS256 implícito).
- **Por qué importa**: lo que no está en código cambia sin revisión. El endpoint `registration_endpoint` está publicado en discovery; hoy las políticas anónimas lo bloquean (trusted-hosts vacío con match obligatorio), pero nada en el repo lo garantiza.
- **Cómo arreglarlo**: `keycloak_realm` con `action_token_generated_by_admin_lifespan`, `otp_policy { algorithm = "HmacSHA256" }`, `default_signature_algorithm = "ES256"` (el backend hoy verifica sólo RS256: cambiarlo de a dos pasos); componentes de client registration policy con `keycloak_generic_component` o un `PUT` idempotente, y un test que haga `GET` de los componentes.
- **Esfuerzo**: M.

#### IDP-20. El origen del SPA es `manudubo.github.io`, compartido con cualquier otro sitio de Pages del dueño

- **Dónde**: `terraform/keycloak/main.tf:45-55` (web origins y redirect URIs derivados de `app_origins`); en vivo, `webOrigins` del cliente.
- **Por qué importa**: las redirect URIs son exactas (bien), pero el origen es el del user site de GitHub Pages: cualquier otro repo del dueño publicado ahí corre en el mismo origen, puede leer `localStorage`/`sessionStorage` y el DOM de `/PruebaMapJapan/` (same-origin), e iniciar flujos con `web-origins` permitidos. Un XSS en otro proyecto viejo es un XSS en TPlan. Es aislamiento de origen, no de path (RFC 6454).
- **Cómo arreglarlo**: dominio propio para la app (CNAME en Pages) y web origin exacto; en Keycloak, `web_origins = [ "https://app.<dominio>" ]`.
- **Esfuerzo**: S.

### Info

- **IDP-21. Discovery anuncia más de lo que el cliente usa.** `grant_types_supported` incluye `implicit`, `password`, `device_code`, `token-exchange` y `ciba`, y `code_challenge_methods_supported` incluye `plain`. Son capacidades del realm, no del cliente (el cliente tiene `direct_access_grants_enabled = false` y PKCE S256), pero un perfil FAPI 2.0 o un executor `reject-implicit-grant` las cerraría por política (IDP-06).
- **IDP-22. Drift transitorio en `accessTokenLifespan`.** En vivo vale 15 minutos y Terraform dice `5m` (`main.tf:151`). Lo provoca `tests/e2e/fixtures/realStack.ts` (`withRealm`) de otra suite. No es un problema de producción, pero un spec que no restaura deja el stack local en un estado que Terraform no describe.
- **IDP-23. `passkey-last.js` guarda el credential ID en `localStorage` (180 días).** Lo documenta bien y no es PII. En un dispositivo compartido permite saber que una passkey concreta se usó ahí, y sirve como identificador estable entre sesiones del mismo navegador. Es aceptable; queda anotado para el registro de tratamiento de datos.
- **IDP-24. Worker con `full_scope_allowed` heredado (`true`) y `manage-users`.** Sólo se crea en local (`create_worker_client`); explicitar `false` igual (IDP-06).
- **IDP-25. El mail de seguridad para passkeys usa el asunto genérico.** `eventUpdateCredentialSubject` ("Aviso de seguridad: cambió tu forma de ingresar") cubre la passkey agregada porque Keycloak lee el asunto por tipo de evento, no por `credential_type`. Es correcto y entendible; sólo lo menciono porque el título del cuerpo dice "Passkey agregada" y el asunto no.

## Lo que está bien

- **Passkey-first de nivel referencia.** Conditional UI (`autocomplete="username webauthn"`), auto-prompt sólo con marcador de dispositivo y en navegación nueva, top-level y con autenticador de plataforma; mediación `immediate` cuando `getClientCapabilities().immediateGet`; `allowCredentials` con la última passkey y vuelta a discoverable si falta el `userHandle`; manejo de bfcache (`pageshow`) y de pestañas en segundo plano (`visibilitychange`). La rama `passkey-done` (`conditional-credential`) evita el doble prompt.
- **Signal API bien acotada.** `signalUnknownCredential` sólo cuando el servidor responde `webauthn-error-user-not-found` para la credencial que esta pestaña acaba de postear (sessionStorage con TTL de 5 minutos), con feature detection y sin bloquear la UI.
- **WebAuthn policy correcta para passkeys.** ES256, `user_verification_requirement = required`, `authenticator_attachment = platform`, credenciales residentes, `rp_id` validado por precondición (nunca `localhost` en producción para master).
- **Escapado en FreeMarker.** `output_format="HTML"` en todo; sólo dos `?no_esc`, documentados y verificados por `idp-theme-escape-static.spec.ts`; `?js_string` para el único valor dentro de JS; mails sin `?no_esc` y con todos los valores escapados (SEC-11). `?c` en los números dentro de CSS/JS.
- **Rotación de refresh tokens** activada, access token de 5 minutos, sesiones con idle/max coherentes y validadas por precondiciones, `remember_me` apagado, `offline_access` fuera de los scopes del SPA.
- **Cliente SPA público** con PKCE S256, sin direct grants, redirect URIs exactas y post-logout URIs explícitas. El backend valida `typ`, `iss`, `aud`, `azp`, `exp`/`nbf`/`iat` y rota JWKS con rate limit.
- **Terraform con tests reales.** 18 archivos `.tftest.hcl` con `mock_provider` que cubren guardas, brute force, sesiones, eventos, user profile y WebAuthn; preconditions que impiden combinaciones inválidas (`full scope off` sin scope dedicado, `remember_me` sin lifetimes); `moved {}` para refactors.
- **User profile declarativo** (`unmanaged_attribute_policy` controlada, atributos con permisos admin/user explícitos), `edit_username_allowed = false`, `duplicate_emails_allowed = false`.
- **Mails transaccionales** cuidados: plantilla bulletproof, modo oscuro, texto plano gemelo, códigos y links en línea propia, avisos por `credential_type`, listener de e-mail limitado a `UPDATE_CREDENTIAL`/`REMOVE_CREDENTIAL` (`KC_SPI_EVENTS_LISTENER__EMAIL__INCLUDE_EVENTS`).
- **UX mobile.** Campos de 44 px y fuente de 16 px (sin zoom en iOS), sin `autofocus` en el primer paso para que el teclado no tape la passkey (WP-07), dirección del e-mail que no se corta a mitad de palabra (V4-06), `prefers-reduced-motion`, `aria-live` en el estado de la passkey, y guarda de doble envío que respeta el botón presionado.
- **Fuentes self-hosted** (PRIV-01), sin terceros en el login.

## Propuestas de mejora y modernización

Configuración objetivo para producción, en el orden en que la aplicaría. Cada bloque es Terraform para el provider `keycloak/keycloak` 5.10.0 contra Keycloak 26.8.1.

### P1. Recuperación sin contraseña, con aviso (cierra IDP-01)

Ver IDP-01: `reset_password_allowed = false`, `action_token_generated_by_admin_lifespan = "15m"`, `security_notice_emails = true` por defecto, recuperación por `execute-actions-email` con `webauthn-register-passwordless` y códigos de recuperación como `ALTERNATIVE`. Para quien hoy usa contraseña, la recuperación lo pasa a passkey: la migración ocurre sola.

### P2. Cliente SPA endurecido y audience correcto (IDP-03, IDP-06)

```hcl
resource "keycloak_openid_client" "japan_trip_frontend" {
  realm_id                     = keycloak_realm.japan_trip.id
  client_id                    = "japan-trip-frontend"
  access_type                  = "PUBLIC"
  standard_flow_enabled        = true
  implicit_flow_enabled        = false
  direct_access_grants_enabled = false
  pkce_code_challenge_method   = "S256"
  full_scope_allowed           = false
  valid_redirect_uris          = local.redirect_pages
  valid_post_logout_redirect_uris = local.post_logout_uris
  web_origins                  = local.app_origins
  frontchannel_logout_enabled  = true
  extra_config = {
    "require.pushed.authorization.requests" = "true"   # PAR (RFC 9126), ver P4
    "dpop.bound.access.tokens"              = "false"  # pasa a true en el experimento DPoP (Innovación 2)
    "minimum.acr.value"                     = "1"
    "default.acr.values"                    = "1"
  }
}
```

Más el mapper de audience a `japan-trip-api` (IDP-03) y el perfil de client policy de IDP-06.

### P3. Step-up con ACR/LoA (IDP-02, RFC 9470)

```hcl
resource "keycloak_realm" "japan_trip" {
  # ...
  attributes = merge(
    var.frontend_url == "" ? {} : { frontendUrl = var.frontend_url },
    { "acr.loa.map" = jsonencode({ "any" = 1, "passkey" = 2 }) }
  )
}

# browser-stepup: cookie | (LoA1: el passkey-first actual) + (LoA2: passkey reciente)
resource "keycloak_authentication_subflow" "loa1" {
  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.passkey_forms.alias
  alias             = "loa1"
  requirement       = "CONDITIONAL"
  priority          = 10
}
resource "keycloak_authentication_execution" "loa1_condition" {
  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.loa1.alias
  authenticator     = "conditional-level-of-authentication"
  requirement       = "REQUIRED"
  priority          = 0
}
resource "keycloak_authentication_execution_config" "loa1_condition" {
  realm_id     = keycloak_realm.japan_trip.id
  execution_id = keycloak_authentication_execution.loa1_condition.id
  alias        = "loa1"
  config = {
    "loa-condition-level" = "1"
    "loa-max-age"         = "36000"   # = sso_session_max
  }
}
# ... dentro de loa1: username-form + passkey-or-password (los executions actuales, re-parentados con `moved`)

resource "keycloak_authentication_subflow" "loa2" {
  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.passkey_forms.alias
  alias             = "loa2"
  requirement       = "CONDITIONAL"
  priority          = 20
}
resource "keycloak_authentication_execution" "loa2_condition" {
  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.loa2.alias
  authenticator     = "conditional-level-of-authentication"
  requirement       = "REQUIRED"
  priority          = 0
}
resource "keycloak_authentication_execution_config" "loa2_condition" {
  realm_id     = keycloak_realm.japan_trip.id
  execution_id = keycloak_authentication_execution.loa2_condition.id
  alias        = "loa2"
  config = {
    "loa-condition-level" = "2"
    "loa-max-age"         = "300"
  }
}
resource "keycloak_authentication_execution" "loa2_passkey" {
  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.loa2.alias
  authenticator     = "webauthn-authenticator-passwordless"
  requirement       = "REQUIRED"
  priority          = 10
}
```

Backend (borrar cuenta, compartir viaje, cambiar e-mail): exigir `acr >= "2"` y `auth_time` ≤ 300 s; si no, `401` con `WWW-Authenticate: Bearer error="insufficient_user_authentication", error_description="passkey required", acr_values="2", max_age=300`. Frontend: `keycloak.login({ acr: { values: ["2"], essential: true }, maxAge: 300, redirectUri })`. Como la rama de nivel 2 sólo tiene passkey, una contraseña nunca llega a LoA 2: ese es el valor real.

Riesgo: rearmar el browser flow es la parte más delicada del realm (`flows.tf` documenta carreras de upgrade). Hacelo como flujo nuevo `browser-passkey-v2` con binding conmutado por variable y rollback inmediato.

### P4. PAR obligatorio para el SPA

Keycloak soporta PAR desde la versión 13 (atributo `require.pushed.authorization.requests`); keycloak-js no lo implementa. Hay dos caminos: (a) dejar keycloak-js y usar PAR sólo en el flujo de step-up, armando la request a mano (POST a `pushed_authorization_request_endpoint` con `client_id` y los parámetros de autorización; el cliente es público, sin autenticación); (b) migrar la parte OAuth a `oauth4webapi`, que implementa PAR, DPoP, RFC 9207 (`iss` en la respuesta, que Keycloak ya anuncia) y PKCE. PAR saca los parámetros del front channel (no más `redirect_uri`/`scope` manipulables en la URL) y es requisito de FAPI 2.0.

### P5. Eventos, auditoría y alertas (IDP-09)

Bloque de IDP-09 más alertas sobre `LOGIN_ERROR` por IP (brute force distribuido; `max_login_failures` de producción es 10 y `max_temporary_lockouts = 0`, lo que deja lockout temporal infinito; correcto para no bloquear permanentemente, pero sin alerta no se ve).

### P6. CSP y headers (IDP-07)

Bloque de IDP-07, con `x_xss_protection = "0"` y `Referrer-Policy: no-referrer` (ya está en el default de Keycloak; verificá que siga en `headers`).

### P7. Higiene de repo e infraestructura

IDP-08 (enlazar todos los temas), IDP-12 (borrar temas muertos), IDP-04 (`KC_HTTP_HOST=127.0.0.1` en CI), IDP-05 (backend cifrado), IDP-10 (`discoverable_credential`), IDP-17 (`import {}` declarativo), pin de la imagen por digest (M9).

## Innovación

Para cada idea: base teórica, soporte real en Keycloak 26.x (verificado en las notas de versión oficiales hasta 26.8.0 y en la guía de MCP), cómo se aplica a TPlan, primer experimento y riesgo. "Nativo" significa disponible sin feature flag; "preview" y "experimental" siguen la nomenclatura de Keycloak (preview: cerca de supported, puede cambiar; experimental: puede romper compatibilidad).

### 1. Passkeys como único método, Signal API completa y passkeys sincronizadas

- **Idea**: llevar la app a passkey-only (sin contraseña ni para usuarios existentes) y cerrar el ciclo de vida con toda la Signal API: `signalUnknownCredential` (ya está), `signalAllAcceptedCredentials` (el usuario borró una passkey en el perfil: el gestor la oculta) y `signalCurrentUserDetails` (cambió el nombre o el e-mail: el gestor actualiza la etiqueta).
- **Base**: WebAuthn Level 3 (sec. 5.1.10, Signal API), CTAP 2.2 (hybrid), NIST SP 800-63B-4 (las passkeys sincronizadas son AAL2 con UV), FIDO Alliance "Passkey Central".
- **Soporte en Keycloak**: passkeys supported desde 26.4; las opciones `Discoverable credential` llegaron en 26.7. La Signal API es del navegador (Chrome/Edge 132+; el soporte en Safari y Firefox hay que verificarlo en el momento con feature detection). Keycloak no la llama por sí mismo.
- **Cómo aplicarlo**: después de `REMOVE_CREDENTIAL` y en cada carga del perfil, el SPA (que corre en otro origen, así que sólo puede si el RP ID del gestor coincide) no puede llamar la API con el RP ID de Keycloak. Por eso va en el tema: una página del tema de cuenta, o un paso post-login del tema de login, llama `PublicKeyCredential.signalAllAcceptedCredentials({ rpId, userId, allAcceptedCredentialIds })` con los IDs que Keycloak expone en el modelo de `webauthn-authenticate` (`authenticators`). En ese paso el usuario ya está identificado.
- **Primer experimento**: en `webauthn-register.ftl`, tras el registro exitoso (antes del `submit`), llamar `signalCurrentUserDetails({ rpId, userId, name: email, displayName })` con los valores del modelo (`username`, `userid` en base64url). Medir con un gestor real (Google Password Manager) que la etiqueta se actualice.
- **Riesgo**: bajo; feature detection obligatoria. Pasar los IDs de todas las credenciales a la página expone cuántas passkeys tiene la cuenta a quien ve esa página (el propio usuario autenticado): aceptable.

### 2. DPoP (RFC 9449) en el SPA y en el backend

- **Idea**: tokens atados a una clave no extraíble del navegador (WebCrypto `extractable: false`, guardada en IndexedDB). Un access o refresh token robado (XSS, logs, extensión) no sirve sin la clave.
- **Base**: RFC 9449; OAuth 2.1 sec. 4.3.1 (sender-constrained refresh tokens para clientes públicos); FAPI 2.0 Security Profile sec. 5.3.2.2.
- **Soporte en Keycloak**: DPoP supported desde 26.4 (antes preview), con binding del authorization code (`dpop_jkt`, 26.1) y la opción de atar sólo los refresh tokens de clientes públicos. Atributo de cliente: `dpop.bound.access.tokens` (lo vi en vivo en `false`). En keycloak-js no encontré soporte para generar proofs (no figura en las notas de keycloak-js 26.x que revisé; verificalo en el changelog de la versión que uses).
- **Cómo aplicarlo**: (a) el SPA genera un par ES256 no extraíble y manda `DPoP: <proof>` al token endpoint (refresh incluido) y al backend; (b) el backend valida el proof: `htm`, `htu`, `iat` en ventana, `jti` no repetido (KV con TTL), `ath` = SHA-256 del token y `cnf.jkt` del token = thumbprint (RFC 7638) de la `jwk` del header. Con keycloak-js hay que interceptar las llamadas al token endpoint, así que el camino limpio es `oauth4webapi` (implementa DPoP, PAR e `iss`).
- **Primer experimento**: sólo refresh tokens atados (el modo "bind only refresh tokens for public clients" de 26.4), que no obliga a tocar el backend:

```hcl
# cliente de prueba, no el productivo
resource "keycloak_openid_client" "spa_dpop_lab" {
  realm_id                   = keycloak_realm.japan_trip.id
  client_id                  = "japan-trip-frontend-dpop-lab"
  access_type                = "PUBLIC"
  standard_flow_enabled      = true
  pkce_code_challenge_method = "S256"
  full_scope_allowed         = false
  valid_redirect_uris        = ["http://localhost:5173/PruebaMapJapan/*"]
  web_origins                = ["http://localhost:5173"]
  extra_config = {
    "dpop.bound.access.tokens" = "true"
  }
}
```

Un spec Playwright que haga login con `oauth4webapi`, extraiga el refresh token y verifique que un `grant_type=refresh_token` sin header `DPoP` responde `invalid_dpop_proof` (o `400`).
- **Riesgo**: medio. La clave no extraíble protege contra exfiltración del token, no contra un XSS que use la clave en vivo (el atacante firma proofs desde la página). Hay que agregar un replay cache en el backend, en Workers (KV con consistencia eventual: usá Durable Objects para `jti`).

### 3. PAR (RFC 9126) y FAPI 2.0 Security Profile

- **Idea**: el SPA no pone parámetros de autorización en la URL; los empuja por back-channel y recibe un `request_uri` de un solo uso.
- **Base**: RFC 9126; FAPI 2.0 Security Profile (Final, 2025): PAR + PKCE S256 + sender-constrained tokens (DPoP o mTLS) + `iss` en la respuesta (RFC 9207) + sin implicit, ni bearer reutilizables en el front.
- **Soporte en Keycloak**: PAR nativo (desde 13); FAPI 2 Final supported en 26.4, con profiles globales `fapi-2-security-profile` y `fapi-2-dpop-security-profile`.
- **Cómo aplicarlo**: FAPI 2.0 está pensado para clientes confidenciales. Un SPA público no puede cumplir la autenticación de cliente (`private_key_jwt`/mTLS). Lo aprovechable es la parte "public client": PAR + DPoP + S256. Política con el perfil global y una condición sobre el cliente de laboratorio:

```hcl
resource "keycloak_realm_client_policy_profile_policy" "fapi2_lab" {
  realm_id = keycloak_realm.japan_trip.id
  name     = "fapi2-dpop-lab"
  enabled  = true
  profiles = ["fapi-2-dpop-security-profile"]   # perfil global de Keycloak
  condition {
    name = "client-attributes"
    configuration = {
      attributes = jsonencode([{ key = "tplan.lab", value = "fapi2" }])
    }
  }
}
```

  Para un futuro backend-for-frontend (BFF) confidencial, el perfil se aplica completo.
- **Primer experimento**: crear el cliente de laboratorio con `extra_config = { "tplan.lab" = "fapi2" }` y ver qué executors fallan (va a fallar la autenticación de cliente: es el aprendizaje). Después, un perfil propio con `pkce-enforcer` + `secure-par-content` + `dpop-bind-enforcer` (los nombres de executors se pueden leer en `GET /admin/realms/{realm}/client-policies/profiles?include-global-profiles=true`).
- **Riesgo**: bajo en laboratorio. En producción, PAR obligatorio rompe keycloak-js; requiere migrar el cliente OAuth del SPA.

### 4. OAuth 2.1 como línea base

- **Idea**: alinear todo el realm con OAuth 2.1 (draft-ietf-oauth-v2-1): sin implicit, sin password grant, PKCE obligatorio para todos, redirect URIs exactas, refresh tokens rotados o sender-constrained.
- **Soporte en Keycloak**: no hay un "modo OAuth 2.1", pero sí perfiles de client policy globales `oauth-2-1-for-confidential-client` y `oauth-2-1-for-public-client` (Keycloak 23+).
- **Cómo aplicarlo**: política con `oauth-2-1-for-public-client` sobre el SPA (en lugar del perfil manual de IDP-06) y `oauth-2-1-for-confidential-client` sobre `travelmap_recovery`.
- **Primer experimento**: sólo el perfil global en el cliente de laboratorio y el test e2e de login completo.
- **Riesgo**: bajo; el SPA ya cumple. Con `max_reuse = 1` (IDP-18) el perfil puede quejarse.

### 5. Step-up con ACR/LoA (RFC 9470) para borrar la cuenta o compartir un viaje

Ya está detallado en P3, que es la implementación. La innovación está en el backend: la respuesta `insufficient_user_authentication` estándar permite que cualquier cliente (el SPA, un agente de IA o una app futura) sepa qué hacer sin lógica ad hoc. Base: RFC 9470; OIDC Core `acr`/`amr`; RFC 8176 (valores de `amr`: `hwk`, `user`, `pin`). Keycloak tiene un protocol mapper de AMR que emite `amr` a partir de una referencia configurada en cada execution (verificá el nombre exacto del mapper en tu versión con `GET /admin/realms/{realm}/clients/{id}/protocol-mappers/models` sobre un cliente de prueba); así el backend puede exigir `amr ∋ "hwk"` además de `acr`. Primer experimento: el subflow `loa2` en un flujo nuevo y un endpoint de prueba `/api/me/stepup-check` que devuelve 401/200. Riesgo: el de P3.

### 6. Token Exchange (RFC 8693) para delegar a agentes de IA

- **Idea**: un agente (por ejemplo, un planificador que arma itinerarios) recibe un token derivado del usuario, con audiencia y scope reducidos y con la cadena de delegación en el token (`act`), en lugar de usar el token del SPA.
- **Base**: RFC 8693 (`subject_token`, `actor_token`, claim `act`); draft "OAuth 2.0 for AI agents / on-behalf-of".
- **Soporte en Keycloak**: Standard Token Exchange (V2) supported desde 26.2, intercambio interno-interno, atributo `standard.token.exchange.enabled` (en vivo, `false`). Token Exchange Delegation (con `act` y scope parametrizado `delegation`) experimental en 26.7 (`--features=token-exchange-delegation`) y preview en 26.8, con consentimiento, autorización FGAP y audit trail.
- **Cómo aplicarlo**: cliente confidencial `tplan-agent` con token exchange habilitado; el backend intercambia el token del usuario por uno con `aud = tplan-agent-tools`, scope `trips:read itinerary:propose` y TTL de 5 minutos; el agente nunca ve el token original.

```hcl
resource "keycloak_openid_client" "agent" {
  realm_id                 = keycloak_realm.japan_trip.id
  client_id                = "tplan-agent"
  access_type              = "CONFIDENTIAL"
  client_authenticator_type = "client-jwt"   # private_key_jwt, sin secreto en el state
  standard_flow_enabled    = false
  service_accounts_enabled = false
  full_scope_allowed       = false
  extra_config = {
    "standard.token.exchange.enabled" = "true"
  }
}
```

  Para que el token del SPA se pueda intercambiar, su `aud` tiene que incluir `tplan-agent` (un scope opcional `agent` con un audience mapper que el SPA pide sólo cuando el usuario activa el agente: así el consentimiento queda explícito).
- **Primer experimento**: `curl` de `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` con `subject_token` del usuario de prueba, `requested_token_type=urn:ietf:params:oauth:token-type:access_token` y `scope=itinerary:propose`, y validar que el `aud` y el `scope` resultantes sean sólo los pedidos.
- **Riesgo**: medio. Un intercambio mal configurado amplía privilegios. La versión V2 sólo reduce (no hay impersonación), lo que lo hace seguro por diseño. La delegación con `act` sigue en preview.

### 7. RAR (RFC 9396) para autorizaciones finas ("este agente puede reservar este hotel hasta 200 USD")

- **Idea**: `authorization_details` estructurado en lugar de scopes planos.
- **Base**: RFC 9396.
- **Soporte en Keycloak**: no hay soporte general. Keycloak usa `authorization_details` internamente para OID4VCI y tiene "dynamic scopes" (`--features=dynamic-scopes`, preview desde hace varias versiones), que permite scopes parametrizados (`trip:{id}`). En las notas de 26.0-26.8 no figura RAR como feature.
- **Cómo aplicarlo**: modelar `trip:<uuid>:share` como dynamic scope y validarlo en el backend. Es una aproximación; un RAR real (con montos) requeriría una extensión (`AuthorizationDetailsProcessor` SPI, que existe para OID4VCI) o un servidor de autorización aparte.
- **Primer experimento**: habilitar `dynamic-scopes` en el Keycloak local, crear el scope opcional `trip:*` con `is.dynamic.scope = true` y `dynamic.scope.regexp = trip:*`, pedir `scope=openid trip:1234` y ver el claim `scope` del token.
- **Riesgo**: medio; dynamic scopes lleva años en preview y la semántica puede cambiar.

### 8. Organizations para viajes grupales

- **Idea**: un viaje grupal es una organización (miembros, invitaciones, roles de organizador o viajero); el token lleva el claim `organization`.
- **Base**: modelo multi-tenant B2B2C; el scope `organization` de Keycloak.
- **Soporte en Keycloak**: Organizations supported desde 26.0; invitación gestionada (26.5), grupos de organización (26.6), delegación fina de la administración (26.7), invitación automática por workflows (26.8). El scope `organization` ya existe en el realm (lo vi en vivo); `organizationsEnabled = false`.
- **Cómo aplicarlo**: no conviene una organización por viaje (miles de orgs, cada una con sus miembros; Keycloak no está diseñado para eso y la administración crece). Sí para "grupos estables" (familias, clubes de viaje) que comparten varios viajes. Los viajes individuales siguen en la base de la app. El mail `org-invite.ftl` ya existe en el tema.
- **Primer experimento** (si tu versión del provider no expone `organizations_enabled` ni `keycloak_organization`, hacelo con la Admin REST API `POST /admin/realms/japan-trip/organizations`):

```hcl
resource "keycloak_realm" "japan_trip" {
  # ...
  organizations_enabled = true
}
resource "keycloak_organization" "lab" {
  realm   = keycloak_realm.japan_trip.name
  name    = "familia-lab"
  alias   = "familia-lab"
  enabled = true
  domain { name = "example.invalid" }   # el dominio es opcional desde 26.4
}
```

  Invitar a un usuario de prueba, pedir `scope=openid organization` y verificar el claim.
- **Riesgo**: medio. El claim `organization` puede filtrar los nombres de otras orgs del usuario si se pide `organization:*`; pedí la org concreta.

### 9. CIBA para aprobar acciones de un agente desde el celular

- **Idea**: el agente pide una acción sensible ("pagar la reserva") y el usuario la aprueba con una notificación en el celular, sin redirect.
- **Base**: OpenID Connect CIBA Core 1.0 (poll, ping, push); FAPI-CIBA.
- **Soporte en Keycloak**: CIBA nativo (supported desde 13/14) en modo poll y ping. Keycloak no notifica al dispositivo: delega en un "Authentication Channel Provider" HTTP (SPI `ciba-auth-channel`, provider `ciba-http-auth-channel`, opción `http-authentication-channel-uri`; armá el nombre de la variable `KC_SPI_...` según la convención de tu versión), que el backend tiene que implementar (por ejemplo, Web Push a la PWA) y después confirmar al endpoint de callback de Keycloak.
- **Cómo aplicarlo**: el backend expone `/ciba/channel`, recibe `{ login_hint, binding_message, scope }`, manda un Web Push a la PWA del usuario, la PWA muestra "¿Aprobar reserva X? código 4821", y el usuario confirma con passkey (step-up LoA 2) antes de que el backend llame al callback `/realms/japan-trip/protocol/openid-connect/ext/ciba/auth/callback`.
- **Primer experimento**: cliente confidencial `tplan-agent-ciba` con `oidc.ciba.grant.enabled = true` (`extra_config`), canal HTTP apuntando a un endpoint local que auto-aprueba, y `curl` del backchannel request + poll.
- **Riesgo**: alto como superficie nueva. El canal tiene que autenticar el callback (Keycloak firma con un bearer que el canal debe validar) y el `binding_message` tiene que coincidir en ambos lados para evitar ataques de aprobación por cansancio (push bombing).

### 10. Shared Signals: CAEP y RISC

- **Idea**: que Keycloak avise en tiempo real a los consumidores (el backend, otro servicio) cuando se revoca una sesión, cambian credenciales o se deshabilita la cuenta, para cortar tokens vivos sin esperar al vencimiento.
- **Base**: OpenID Shared Signals Framework 1.0, CAEP 1.0 (`session-revoked`, `credential-change`), RISC 1.0 (`account-disabled`, `account-purged`), Security Event Tokens (RFC 8417), push (RFC 8935) y poll (RFC 8936).
- **Soporte en Keycloak**: experimental. 26.7 lo agregó como transmisor SSF (`--features=ssf`, push y poll, outbox durable con reintentos); 26.8 suma reaccionar a cambios de estado de cuenta como receptor (experimental).
- **Cómo aplicarlo**: el backend (Workers) es receptor push: verifica la firma del SET contra el JWKS del realm y, ante `session-revoked`/`credential-change`, invalida su caché de sesión y rechaza tokens con `sid` o `iat` anteriores al evento. Cierra el hueco de 5 minutos del access token después de "cerrar sesión en todos los dispositivos" o de IDP-01.
- **Primer experimento**: levantar el Keycloak local con `--features=ssf`, crear un stream push hacia `http://localhost:8787/ssf/receive` (un handler que sólo loguea y verifica), borrar una passkey del usuario de prueba y ver llegar el SET `credential-change`.
- **Riesgo**: experimental en 26.8: la API de streams puede cambiar. En Workers, el receptor tiene que ser idempotente (`jti`).

### 11. OID4VCI / OID4VP: pasaporte o reserva como credencial verificable

- **Idea**: (a) Keycloak emite una credencial "viajero verificado de TPlan" o "reserva confirmada" (SD-JWT VC) a la wallet del usuario; (b) TPlan verifica una credencial de un tercero (por ejemplo, una prueba de mayoría de edad derivada del pasaporte, o una reserva de aerolínea) con divulgación selectiva, sin guardar el documento.
- **Base**: OID4VCI 1.0, OID4VP 1.0, SD-JWT VC, HAIP 1.0; eIDAS 2.0 (EUDI Wallet).
- **Soporte en Keycloak**: OID4VCI experimental desde 26.0, con progreso en 26.7 (`oid4vc-vci-preauth-code`, `client-auth-abca`) y en preview en 26.8 (gestión y revocación de credenciales). OID4VP experimental en 26.8. En vivo `verifiableCredentialsEnabled = false` y no hay `/.well-known/openid-credential-issuer`.
- **Cómo aplicarlo**: para un planificador de viajes, el caso realista es (b) con alcance mínimo: verificar "mayor de 18" o "nacionalidad" para requisitos de visa, sin recibir el número de pasaporte (por los principios de minimización de esta misma auditoría: nunca guardar números de documento). Que Keycloak sea issuer (a) aporta poco hoy.
- **Primer experimento**: Keycloak local con `--features=oid4vc-vci`, `verifiable_credentials_enabled` en el realm, un client scope de tipo credencial `tplan-traveler` (formato `dc+sd-jwt`, claims `given_name` y `trip_count`), y emitir a una wallet de prueba (por ejemplo, la wallet de referencia de EUDI) con pre-authorized code.
- **Riesgo**: alto en madurez (experimental o preview, formatos cambiando) y en privacidad. Es para aprender, no para producción en 2027.

### 12. Autorización de servidores MCP (OAuth 2.1 + DCR/CIMD + RFC 9728)

- **Idea**: exponer las herramientas de TPlan (buscar destinos, leer y proponer itinerarios) como servidor MCP, con Keycloak como authorization server, para que Claude, VS Code u otros clientes MCP actúen en nombre del usuario con consentimiento y scopes acotados.
- **Base**: especificación de autorización de MCP (2025-06-18 y 2025-11-25, y la revisión 2026-07-28): OAuth 2.1, RFC 8414, RFC 9728 (el servidor MCP publica `/.well-known/oauth-protected-resource` con `authorization_servers`), RFC 8707 (`resource`), RFC 7591 (DCR) o Client ID Metadata Documents.
- **Soporte en Keycloak**: la guía oficial "Integrating with MCP" (26.5+) indica soporte de OAuth 2.1, RFC 8414, RFC 9207 y RFC 7591; RFC 8707 experimental (`--features=resource-indicators`); CIMD experimental desde 26.6 (`--features=cimd`, con executor `client-id-metadata-document` y condition `client-id-uri`). 26.7 documenta la integración con Claude Code y VS Code. RFC 9728 no lo sirve Keycloak: es responsabilidad del servidor MCP. Por eso hoy el `404` de `/.well-known/oauth-protected-resource` es lo esperable.
- **Cómo aplicarlo**: el backend en Workers publica `/.well-known/oauth-protected-resource` (`resource = https://api.<dominio>/mcp`, `authorization_servers = [issuer]`, `scopes_supported = ["mcp:trips.read","mcp:itinerary.propose"]`) y responde `401` con `WWW-Authenticate: Bearer resource_metadata="..."`. En Keycloak:

```hcl
resource "keycloak_openid_client_scope" "mcp_trips_read" {
  realm_id               = keycloak_realm.japan_trip.id
  name                   = "mcp:trips.read"
  consent_screen_text    = "Leer tus viajes"
  include_in_token_scope = true
}
resource "keycloak_openid_audience_protocol_mapper" "mcp_audience" {
  realm_id                 = keycloak_realm.japan_trip.id
  client_scope_id          = keycloak_openid_client_scope.mcp_trips_read.id
  name                     = "aud-mcp"
  included_custom_audience = "https://api.example.invalid/mcp"   # URL canónica del servidor MCP
  add_to_access_token      = true
  add_to_id_token          = false
}
```

  Con CIMD, el cliente MCP se identifica con una URL HTTPS que publica su metadata; Keycloak la descarga y aplica la política, sin registro dinámico abierto.
- **Primer experimento**: Keycloak local con `--features=cimd,resource-indicators`, el profile `client-id-metadata-document` con una política `client-id-uri` restringida a `https://claude.ai/*`, el servidor MCP de prueba en `:8787/mcp` con el metadata RFC 9728, y Claude Code como cliente (`localhost` callback, "Restrict same domain" OFF según la guía). Verificar que el token tenga sólo el `aud` del MCP y el scope pedido.
- **Riesgo**: medio-alto. Las dos features son experimentales; DCR anónimo abierto sería un riesgo grande (hoy está bloqueado por trusted-hosts vacío: mantenelo así y preferí CIMD con lista de URLs permitidas). El consentimiento tiene que ser explícito (`consent_required = true` en clientes MCP).

### 13. Client ID Metadata Documents (CIMD) como reemplazo del DCR

Cubierto en el punto 12. Lo separo porque también sirve fuera de MCP: cualquier integración de terceros (por ejemplo, una app de reservas que quiera leer el itinerario) se registra publicando su metadata en su propio dominio, sin credenciales compartidas ni registro manual. Base: draft-ietf-oauth-client-id-metadata-document (draft-01, según la guía). Soporte: experimental desde 26.6 (`cimd`). Límite conocido: documentos de 5.000 bytes y caché de 300 s a 3 días; no soporta "OpenID Connect RP Metadata Choices" (por eso la guía dice que el metadata de ChatGPT se rechaza). Experimento: el mismo del punto 12 con un documento propio servido desde GitHub Pages. Riesgo: un `client_id` URL de un dominio que perdés el control es un cliente que pasa a ser de otro: lista permitida explícita.

### 14. Keycloak como authorization server de agentes (síntesis)

- **Idea**: combinar 5, 6, 9, 10 y 12 en una arquitectura: el usuario autoriza a un agente (CIMD o cliente conocido) con scopes MCP y consentimiento; el agente obtiene tokens de corta vida con `aud` del servidor MCP (RFC 8707); las acciones con efectos (reservar, pagar, compartir) exigen LoA 2 o una aprobación CIBA en el celular; Token Exchange con delegación genera tokens hacia servicios internos con `act`; SSF corta todo en tiempo real si el usuario revoca. Para cruzar dominios (el agente de una empresa usando TPlan), Keycloak 26.7 ya acepta ID-JAG (Identity Assertion JWT Authorization Grant, experimental, `identity-assertion-jwt`, sólo el rol de authorization server receptor), y el JWT Authorization Grant (RFC 7523) es supported desde 26.6.
- **Cómo aplicarlo, por etapas**: (1) P2 + P3 en producción (audience correcto y step-up); (2) servidor MCP de sólo lectura con CIMD en local; (3) Token Exchange V2 para el agente interno; (4) CIBA para la primera acción con efectos; (5) SSF cuando salga de experimental.
- **Riesgo**: es la sección con más superficie nueva del producto. La regla de diseño que propongo: ningún token de agente con `aud` del API principal; sólo audiences MCP propias, scopes de lectura por defecto, y cualquier escritura detrás de step-up o CIBA.

## Manifiesto de cobertura

Leí completo, línea por línea, cada archivo de texto del alcance. Para los archivos idénticos entre temas, verifiqué la identidad con sha256 (153 contenidos únicos entre 359 archivos de texto, unas 15.216 líneas únicas) y leí cada contenido único una vez. Las diferencias entre `japan-trip`, `japan-trip-v2` y `japan-trip-v3` respecto de `japan-trip-v4` las leí con `diff -u`.

| Ruta | Archivos de texto | Líneas | Binarios (no leídos como texto) |
|---|---:|---:|---:|
| `keycloak/Dockerfile` | 1 | 11 | 0 |
| `keycloak/docker-compose.yml` | 1 | 53 | 0 |
| `keycloak/railway.toml` | 1 | 9 | 0 |
| `keycloak/README.md` | 1 | 419 | 0 |
| `keycloak/themes/japan-trip/login/` | 36 | 3.209 | 8 |
| `keycloak/themes/japan-trip/email/` | 39 | 757 | 0 |
| `keycloak/themes/japan-trip/account/` | 3 | 306 | 8 |
| `keycloak/themes/japan-trip-v2/login/` | 36 | 3.234 | 8 |
| `keycloak/themes/japan-trip-v2/email/` | 39 | 757 | 0 |
| `keycloak/themes/japan-trip-v2/account/` | 3 | 308 | 8 |
| `keycloak/themes/japan-trip-v3/login/` | 36 | 3.233 | 8 |
| `keycloak/themes/japan-trip-v3/email/` | 39 | 757 | 0 |
| `keycloak/themes/japan-trip-v3/account/` | 5 | 323 | 8 |
| `keycloak/themes/japan-trip-v4/login/` | 36 | 3.299 | 8 |
| `keycloak/themes/japan-trip-v4/email/` | 39 | 757 | 0 |
| `keycloak/themes/japan-trip-v4/account/` | 5 | 323 | 8 |
| `terraform/keycloak/` (`*.tf`, `*.tfvars.example`, `import.sh`, `.terraform.lock.hcl`) | 15 | 3.108 | 0 |
| `terraform/keycloak/tests/` (18 `.tftest.hcl` + `import.test.sh`) | 19 | 2.570 | 0 |
| `terraform/cloudflare/` | 5 | 60 | 0 |
| **Total del alcance** | **359** | **23.493** | **64** |

Fuera del alcance, leído como contexto: `scripts/ci/keycloak-flow.sh` (296 líneas, completo), `scripts/ci/local-real-stack.sh` (250, completo), `.github/workflows/keycloak-flow.yml` (sólo `runs-on` y cabecera), `backend/src/auth/keycloak.ts` (líneas 280-380: validación del JWT), `frontend/src/auth/keycloak.ts` (sólo `init` y opciones, por grep), `frontend/package.json` (versión de keycloak-js).

No leído: los 64 `.woff2` (fuentes Inter binarias, 8 por tema y área; licencia OFL leída en `OFL.txt`). No había otros archivos sin leer.

Verificaciones en vivo (sólo lecturas, Keycloak local en `localhost:8280`): realm `japan-trip` (atributos, headers, políticas WebAuthn, flows y bindings), clientes y sus atributos, required actions, client scopes, client policies y profiles, componentes de client registration policy, discovery (`/.well-known/openid-configuration` y `/.well-known/oauth-authorization-server`), `/.well-known/oauth-protected-resource` y `/.well-known/openid-credential-issuer` (404), headers de respuesta de la cuenta. Intenté un registro anónimo de cliente para probar DCR; el entorno lo bloqueó (habría creado un cliente) y no reintenté.

Fuentes web consultadas para el soporte de features: notas de versión de Keycloak 26.0-26.8 (keycloak.org/docs/latest/release_notes), anuncio de Keycloak 26.7.0 (keycloak.org/2026/07/keycloak-2670-released), guía "Integrating with Model Context Protocol" (keycloak.org/securing-apps/mcp-authz-server), "Official Support for DPoP in Keycloak 26.4" (keycloak.org/2025/10/dpop-support-26-4).
