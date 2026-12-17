# OAuth 2.1 para el servidor MCP de TPlan sobre Keycloak (diseño, no activado)

Auditoría 2026-12-12, anexo 13, Frente 2 (a) y (b); relacionado con AI-10 (`docs/security/api-audience-and-scopes.md`).

> **Estado (2026-12-17): implementado en el repo, APAGADO, nunca aplicado.** El servidor remoto está en
> `tools/mcp-tplan/http.mjs` (flag `TPLAN_MCP_HTTP_ENABLED`), la validación de tokens en `auth.mjs`, el canje en
> `backend-token.mjs` y Keycloak en `terraform/keycloak/mcp.tf` (`enable_mcp = false`). Pasos para prenderlo:
> [../security/mcp-remoto-runbook.md](../security/mcp-remoto-runbook.md). Lo que queda **(sin verificar)** está al final.
>
> Diferencias de la implementación con este diseño, decididas el 2026-12-17:
> - Scope `tplan-mcp:read` (no `trips:read`): propio del MCP y distinto de `tplan:read` de la API
>   (`backend/src/auth/scopes.ts`), para que un token no sirva en el otro recurso.
> - Cliente para clientes MCP: `tplan-mcp-client` (no `tplan-agent`), con el callback de Claude y loopback.
> - El canje lo hace el propio MCP con un cliente confidencial cuyo `client_id` es la URL del recurso (Keycloak
>   Standard Token Exchange exige que el `aud` del token nombre al cliente que canjea). `tplan-agent-runtime` queda
>   para el agente de la ficha 05.
> - La PRM está en `/.well-known/oauth-protected-resource/mcp` y también en la raíz; respuestas JSON sin SSE.
> - El servidor habla la revisión 2026-07-28 (sin sesiones, `server/discover`, `_meta` por request) y las legacy.

## Lo que existe hoy

`tools/mcp-tplan/server.mjs`: un servidor MCP **de sólo lectura y sólo local**, por stdio, escrito a mano (sin SDK).
Lee la API local (`http://localhost:8787/api`) con un access token que la persona pone en `TPLAN_TOKEN`; se niega a
arrancar con otro host y no sigue redirects. Sirve para probar desde un cliente MCP de escritorio contra el stack de
desarrollo (`npm run dev`).

Ese token es el de la SPA y el servidor lo reenvía a la API: es *token passthrough*, que la spec de MCP prohíbe para un
servidor remoto. Se acepta sólo porque todo corre en la máquina del dueño, con su propio token, contra su API local.
La versión remota que describe este documento no lo hace: valida un token emitido **para ella** y, si necesita llamar
a la API, consigue el suyo por Token Exchange.

```
TPLAN_TOKEN=<access token del realm local> node tools/mcp-tplan/server.mjs
```

## Objetivo

Un servidor MCP remoto (Streamable HTTP) en `https://<api-host>/mcp`, que es un **resource server** OAuth 2.1 y usa a
Keycloak (realm `japan-trip`) como authorization server. Un cliente MCP (Claude, un IDE, un agente propio) descubre el
AS, obtiene un token con PKCE para esa audiencia y llama tools. Las tools de lectura son las de hoy; las de escritura
del catálogo del anexo (a) (`apply_itinerary_changes`, `add_expense`, `share_trip`) quedan para después y piden scopes
separados y confirmación humana.

## Requisitos de la spec que aplican

La revisión vigente de MCP es 2026-07-28 (publicada el 2026-07-28; verificado en modelcontextprotocol.io el 2026-12-17:
Authorization, Authorization Server Discovery, Client Registration, Streamable HTTP y el changelog). En ella CIMD es
SHOULD, DCR es MAY y está deprecado, y desaparecen `initialize` y las sesiones. El servidor habla 2026-07-28 y, para
clientes viejos, 2025-11-25, 2025-06-18 y 2025-03-26:

| Requisito | Cómo se cumple en este diseño |
|---|---|
| Protected Resource Metadata (RFC 9728) | El MCP publica `/.well-known/oauth-protected-resource/mcp` (ver abajo) y lo anuncia en el 401 |
| Resource Indicators (RFC 8707) | El cliente manda `resource=https://<api-host>/mcp` en el authorize y en el token request; Keycloak los liga con la feature `resource-indicators` **(experimental, sin verificar)** o, sin ella, con el mapper de audiencia por scope |
| PKCE obligatorio | `S256` en el cliente pre-registrado y política `pkce-enforcer` (ya hay un perfil preparado en `terraform/keycloak/client-policies.tf`, KC-POL-01) |
| Validación de `iss` (RFC 9207) | Keycloak devuelve `iss` en el redirect; el cliente lo compara con el issuer descubierto |
| Audiencia | El MCP rechaza todo token cuyo `aud` no incluya `https://<api-host>/mcp` |
| Sin passthrough | El MCP no reenvía el token recibido; para la API usa Token Exchange o la capa de queries |
| Registro de clientes | Client ID Metadata Documents recomendado; Dynamic Client Registration deprecado según el anexo **(sin verificar)** |

### Protected Resource Metadata

```json
{
  "resource": "https://<api-host>/mcp",
  "authorization_servers": ["https://<keycloak-host>/realms/japan-trip"],
  "scopes_supported": ["trips:read"],
  "bearer_methods_supported": ["header"],
  "resource_name": "TPlan"
}
```

Sin token, el MCP responde:

```
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="https://<api-host>/.well-known/oauth-protected-resource/mcp", scope="trips:read"
```

Con un token sin el scope que pide la tool: `403` con `error="insufficient_scope", scope="trips:read trips:write"`
(step-up: el cliente vuelve a autorizar con la unión de scopes).

## Audiencia y scopes

| Scope | Para qué | Primera etapa |
|---|---|---|
| `trips:read` | leer viajes, destinos, días y lugares | sí (default del cliente) |
| `trips:write` | crear, mover y cambiar lugares | no (opcional, step-up) |
| `trips:share` | compartir e invitar | no; exige además `acr` alto (passkey de nuevo) |
| `budget:read` / `budget:write` | ver y registrar gastos (sólo viajes propios) | no |

- Cada scope lleva un mapper de audiencia que agrega `https://<api-host>/mcp`: un token con `trips:read` sirve para el
  MCP y para nada más. La API actual sigue aceptando sólo sus audiencias (`VALID_AUDIENCES`); no se suma la del MCP.
- El scope es el **máximo**. Lo que se puede hacer sale de su intersección con el rol en el viaje
  (`backend/src/db/queries/access.ts`): un viewer con `trips:write` sigue recibiendo 403.
- Tokens de 5 minutos, sin refresh token largo en manos de un agente.

### Validación del token en el MCP

Reusar la verificación RS256 de `backend/src/auth/keycloak.ts` con otra configuración: `iss` = issuer del realm, `aud`
incluye la URL del MCP, `exp` vigente, `azp` en una lista de clientes MCP conocidos (`tplan-agent` y, si se habilita
CIMD, las URLs de metadata aceptadas), `scope` contiene el de la tool. El `sub` se resuelve al usuario local como hoy.

## Cliente: pre-registrado, CIMD o registro dinámico

| Opción | Cómo | A favor | En contra | Recomendación |
|---|---|---|---|---|
| Pre-registrado `tplan-agent` | cliente público, PKCE S256, redirects loopback (RFC 8252), consentimiento | lo controla Terraform; funciona hoy en Keycloak 26.8 | cada cliente MCP nuevo es un cambio de Terraform | **sí, para el piloto** |
| Client ID Metadata Document | el `client_id` es una URL con un JSON (redirects, nombre); Keycloak lo busca y valida con un client profile (`client-id-metadata-document`) y una policy (`client-id-uri`) | lo que recomienda la spec; sin registro previo | feature `cimd` experimental en Keycloak **(sin verificar en 26.8.1)**; hay que fijar una allow-list de recursos | cuando deje de ser experimental |
| Dynamic Client Registration (RFC 7591) | `POST /clients-registrations/openid-connect` | soportado en Keycloak | deprecado por la spec según el anexo; abre el realm a clientes que nadie revisó | **no**; si alguna vez, sólo con políticas de registro restrictivas (trusted hosts, scopes permitidos, sin full scope) |

## Delegación con Token Exchange (anexo (b))

Caso: un agente del servidor (por ejemplo el planner de `docs/design/agente-planner.md`, o un replanificador por
lluvia) actúa por la persona cuando ella no está. No puede usar el token de la SPA (vive en el navegador, tiene la
audiencia del frontend y dura poco) ni credenciales propias con acceso a todos los viajes.

Diseño con Standard Token Exchange V2 (GA desde Keycloak 26.2 según el anexo **(sin verificar el nombre exacto del
atributo de cliente)**):

1. La persona autoriza en la SPA "permitir que el asistente cambie mi viaje X mientras no estoy". La SPA obtiene un
   token con `scope=trips:write` y audiencia `tplan-agent-runtime` y lo entrega una vez al backend.
2. El runtime (`tplan-agent-runtime`, cliente confidencial con `private_key_jwt`, sin secreto compartido) hace
   `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` con `subject_token`, `audience=tplan-mcp` y
   `scope=trips:write`, y recibe un token **reducido** a esa audiencia.
3. Obligatorio: el executor `downscope-assertion-grant-enforcer` en una client policy, para que el `scope` del exchange
   sólo pueda reducir y nunca sumar **(sin verificar el nombre del executor)**.
4. La delegación con `act` (`actor_token`, `may_act`) es preview y está apagada en Keycloak. Hasta que sea GA, quién es
   el agente y quién el sujeto se guarda en la auditoría propia, no en el token.
5. Sin refresh token en el exchange. Para tareas largas, una concesión explícita guardada que la persona puede revocar
   (tabla `agent_grants`: necesita migración, fuera de esta ola).

Aprobación humana de acciones sensibles, de menor a mayor costo: elicitation de MCP (si hay un cliente interactivo),
step-up con `acr_values` y passkey (recomendada, ya hay passkeys), o CIBA con `binding_message` para un agente sin
sesión (esfuerzo L; Rich Authorization Requests en Keycloak 26.8 **sin verificar**).

## Flujo

```mermaid
sequenceDiagram
    autonumber
    participant C as Cliente MCP
    participant M as TPlan MCP (resource server)
    participant K as Keycloak (realm japan-trip)
    C->>M: POST /mcp sin token
    M-->>C: 401 WWW-Authenticate resource_metadata=..., scope="trips:read"
    C->>M: GET /.well-known/oauth-protected-resource/mcp
    M-->>C: resource, authorization_servers, scopes_supported
    C->>K: GET /.well-known/openid-configuration
    C->>K: /authorize client_id=tplan-agent, resource=https://api/mcp, scope=trips:read, code_challenge (S256)
    K-->>C: code + iss (el cliente compara iss)
    C->>K: /token code + code_verifier + resource
    K-->>C: access_token aud=https://api/mcp, scope=trips:read, exp=+5m
    C->>M: tools/call get_trip (Bearer)
    M->>M: firma, iss, aud, exp, azp, scope; rol en el viaje
    M-->>C: resultado, campos escritos por personas marcados como no confiables
```

## Boceto de Terraform (histórico: lo implementado está en `terraform/keycloak/mcp.tf`)

Adaptado del anexo: el realm se referencia como `keycloak_realm.japan_trip.id` (el anexo usaba un `local.realm_id`
que no existe). Todo con `count` sobre `var.enable_mcp`, default `false`. Revisar contra el provider desplegado antes
de copiarlo: los nombres de `extra_config` son **(sin verificar)**.

```hcl
# terraform/keycloak/mcp.tf  (boceto; no aplicar sin revisión)
variable "enable_mcp" {
  type    = bool
  default = false
}
variable "mcp_resource_url" {
  type        = string
  default     = ""
  description = "URL canónica del MCP (RFC 8707), sin barra final, p. ej. https://api.example/mcp"
}

locals {
  tplan_scopes = {
    "trips:read"   = "Leer tus viajes, destinos, días y lugares"
    "trips:write"  = "Crear y modificar destinos, días y lugares"
    "trips:share"  = "Compartir viajes e invitar colaboradores"
    "budget:read"  = "Ver presupuesto y gastos (sólo viajes propios)"
    "budget:write" = "Registrar gastos"
  }
}

resource "keycloak_openid_client" "tplan_mcp" {             # el MCP como recurso: sólo audiencia
  count                        = var.enable_mcp ? 1 : 0
  realm_id                     = keycloak_realm.japan_trip.id
  client_id                    = "tplan-mcp"
  access_type                  = "BEARER-ONLY"
  standard_flow_enabled        = false
  direct_access_grants_enabled = false
  full_scope_allowed           = false
}

resource "keycloak_openid_client_scope" "tplan" {
  for_each               = var.enable_mcp ? local.tplan_scopes : {}
  realm_id               = keycloak_realm.japan_trip.id
  name                   = each.key
  description            = each.value
  consent_screen_text    = each.value
  include_in_token_scope = true
}

resource "keycloak_openid_audience_protocol_mapper" "tplan_scope_aud" {
  for_each                 = keycloak_openid_client_scope.tplan
  realm_id                 = keycloak_realm.japan_trip.id
  client_scope_id          = each.value.id
  name                     = "aud-tplan-mcp"
  included_custom_audience = var.mcp_resource_url
  add_to_access_token      = true
  add_to_id_token          = false
}

resource "keycloak_openid_client" "tplan_agent" {           # cliente MCP pre-registrado: público + PKCE
  count                        = var.enable_mcp ? 1 : 0
  realm_id                     = keycloak_realm.japan_trip.id
  client_id                    = "tplan-agent"
  access_type                  = "PUBLIC"
  standard_flow_enabled        = true
  implicit_flow_enabled        = false
  direct_access_grants_enabled = false
  pkce_code_challenge_method   = "S256"
  consent_required             = true
  full_scope_allowed           = false
  valid_redirect_uris          = ["http://127.0.0.1/*", "http://localhost/*"]   # loopback, RFC 8252
  access_token_lifespan        = "300"
}

resource "keycloak_openid_client_default_scopes" "tplan_agent" {
  count          = var.enable_mcp ? 1 : 0
  realm_id       = keycloak_realm.japan_trip.id
  client_id      = keycloak_openid_client.tplan_agent[0].id
  default_scopes = ["basic", "trips:read"]
  depends_on     = [keycloak_openid_client_scope.tplan]
}

resource "keycloak_openid_client_optional_scopes" "tplan_agent" {
  count           = var.enable_mcp ? 1 : 0
  realm_id        = keycloak_realm.japan_trip.id
  client_id       = keycloak_openid_client.tplan_agent[0].id
  optional_scopes = ["trips:write", "trips:share", "budget:read", "budget:write"]   # step-up
  depends_on      = [keycloak_openid_client_scope.tplan]
}

resource "keycloak_openid_client" "tplan_agent_runtime" {   # ejecutor de Token Exchange
  count                        = var.enable_mcp ? 1 : 0
  realm_id                     = keycloak_realm.japan_trip.id
  client_id                    = "tplan-agent-runtime"
  access_type                  = "CONFIDENTIAL"
  client_authenticator_type    = "client-jwt"                 # private_key_jwt
  standard_flow_enabled        = false
  service_accounts_enabled     = false
  full_scope_allowed           = false
  extra_config = {
    "standard.token.exchange.enabled" = "true"                # (sin verificar el nombre del atributo)
  }
}
```

Del lado de la imagen (`keycloak/Dockerfile`, 26.8.1): `kc.sh build --features=cimd,resource-indicators` en la etapa
builder sólo si se elige CIMD o Resource Indicators **(ambas experimentales según el anexo; sin verificar)**. Un
cambio de flujo, tema o realm sigue `docs/practices/keycloak-theme-flow-versioning.md` (clonar como `-vN`).

## Para activarlo (acción manual del dueño, en este orden)

1. Cerrar AI-10 (audiencia propia de la API) y activar las client policies preparadas (KC-POL-01, PKCE y
   autenticador seguro) en el realm.
2. Decidir el host del MCP y el modelo de cliente (pre-registrado para el piloto).
3. Pasar el boceto a `terraform/keycloak/mcp.tf`, revisar contra el provider, `terraform plan` con `enable_mcp=false`
   (no cambia nada) y después con `true`, en el realm local primero.
4. Escribir el endpoint `/mcp` (Streamable HTTP) con PRM, validación de token y las mismas tools de lectura; tests de
   401/403 con `WWW-Authenticate`, audiencia ajena y `azp` desconocido.
5. Recién después, tools de escritura con scopes separados, `If-Match`, `Idempotency-Key` y aprobación humana.

## Sin verificar en esta ola

- ~~Fecha y contenido de la revisión 2026-07-28 de MCP~~: verificado el 2026-12-17 (ver arriba).
- Estado de las features `cimd` y `resource-indicators`: la guía de Keycloak "Integrating with Model Context Protocol"
  (consultada el 2026-12-17, versión 26.8.3) las da como experimentales; el atributo `resource_url` existe para
  `resource-indicators`. No se probó contra 26.8.1.
- Nombres de `standard.token.exchange.enabled` y del executor `downscope-assertion-grant-enforcer`.
- Soporte de Rich Authorization Requests (RFC 9396) en Keycloak 26.8.
