# MCP remoto con OAuth 2.1: runbook del dueño

Estado: **implementado en el repo, apagado, nunca aplicado ni desplegado.** Ficha
[09](../design/roadmap/09-mcp-oauth21.md); diseño [mcp-oauth-keycloak.md](../design/mcp-oauth-keycloak.md).

Qué hay en el repo:

| Pieza | Dónde | Interruptor |
|---|---|---|
| Servidor MCP remoto (Streamable HTTP, resource server OAuth 2.1, sin passthrough) | `tools/mcp-tplan/http.mjs`, `auth.mjs`, `backend-token.mjs` | `TPLAN_MCP_HTTP_ENABLED=true` |
| Keycloak: `tplan-mcp-client`, scope `tplan-mcp:read`, cliente del MCP para Token Exchange | `terraform/keycloak/mcp.tf` | `enable_mcp = true` (pide `api_scopes = true`) |
| Tests | `node --test tools/mcp-tplan/server.test.mjs`; `terraform/keycloak/tests/mcp.tftest.hcl` (escrito, sin correr) | |

El servidor por stdio (`node tools/mcp-tplan/server.mjs`, uso local con `TPLAN_TOKEN`) no cambia.

Spec seguida: MCP **2026-07-28**, publicada el 2026-07-28, verificada en modelcontextprotocol.io el 2026-12-17
(Authorization, Authorization Server Discovery, Streamable HTTP, Versioning, `server/discover`). El servidor también
atiende a clientes de 2025-03-26 a 2025-11-25 (handshake `initialize`).

## Cómo funciona, en una línea por paso

1. Claude hace `POST /mcp` sin token y recibe `401` con
   `WWW-Authenticate: Bearer resource_metadata="https://api.<DOMINIO>/.well-known/oauth-protected-resource/mcp", scope="tplan-mcp:read"`.
2. Lee ese documento (RFC 9728): `authorization_servers` es el realm `japan-trip` de Keycloak.
3. Hace authorization code con PKCE S256 con el cliente `tplan-mcp-client`, pidiendo `tplan-mcp:read`. Vos entrás
   con tu passkey y aceptás la pantalla de consentimiento.
4. El token trae `aud = https://api.<DOMINIO>/mcp` (mapper del scope), `azp = tplan-mcp-client`, 5 minutos.
5. El MCP valida firma (JWKS), `iss`, `aud`, `exp`, `azp`, `typ` y el scope de la tool.
6. Para leer la API **no reenvía ese token**: lo canjea en Keycloak (RFC 8693) por uno con `aud = japan-trip-api` y
   `scope = tplan:read`, a nombre de su propio cliente (cuyo `client_id` es la URL del MCP), y llama a la API con ése.
7. La API lo acepta porque su `azp` está en `ALLOWED_AZP` sin acceso completo y trae `tplan:read`
   (`backend/src/auth/scopes.ts`): sólo GET. Los roles por viaje siguen mandando.

## Antes de empezar

- AI-10 / IDP-03 paso B1 hecho o hecho ahora: la API acepta la audiencia `japan-trip-api`
  (`docs/security/api-audience-and-scopes.md`). Este runbook lo repite en el paso 3.
- Elegí la URL canónica del MCP. Recomendada: `https://api.<DOMINIO>/mcp` (mismo host que la API, sin barra final).
  Tiene que ser **idéntica** en Terraform (`mcp_resource_url`), en el servidor (`TPLAN_MCP_RESOURCE`) y en lo que
  escribís en Claude.
- Nunca juntes dos pasos en un mismo apply. Cada `keycloak-apply.sh` primero con `--dry-run`.

## 1. Keycloak (Terraform)

En `deploy/selfhost/state/terraform/keycloak/identity.auto.tfvars.json` (no lleva secretos):

```json
{
  "api_scopes": true,
  "enable_mcp": true,
  "mcp_resource_url": "https://api.<DOMINIO>/mcp"
}
```

`./scripts/keycloak-apply.sh --dry-run`. El plan tiene que mostrar **sólo creaciones**:

- si `api_scopes` estaba apagado: `keycloak_openid_client_scope.tplan["tplan:read"]`, `["tplan:write"]`,
  `["tplan:account"]` (no se asignan a la SPA);
- `keycloak_openid_client_scope.tplan_mcp_read[0]` y su mapper `tplan_mcp_read_audience[0]`;
- `keycloak_openid_client.tplan_mcp_client[0]` con sus `default_scopes` y `optional_scopes`;
- `keycloak_openid_client.tplan_mcp_resource[0]` (client_id = la URL), su mapper `tplan_mcp_resource_api_audience[0]`
  y sus `default_scopes` y `optional_scopes`.

Nada sobre `japan-trip-frontend` ni el realm. Si aparece una actualización o destrucción, pará. Aplicá.

No es un flujo, un tema ni un ajuste del realm: según `docs/practices/keycloak-theme-flow-versioning.md` no hace falta
clon `-vN`. Rollback: `"enable_mcp": false` y aplicar con `ALLOW_DESTROY=1` después de leer el plan (destruye
exactamente esos recursos).

### 1b. Comprobar en la consola lo que no se pudo verificar sin Keycloak

Realm `japan-trip`:

1. **Clients → `https://api.<DOMINIO>/mcp` → Advanced** (o Settings): figura "Standard token exchange" encendido.
   Lo prende el atributo propio del provider `standard_token_exchange_enabled` (el provider 5.10.0 rechaza la clave
   `standard.token.exchange.enabled` dentro de `extra_config` y frena todo el plan). Si figura apagado, encendelo a mano
   y avisá para corregir `mcp.tf`.
2. **Clients → `tplan-mcp-client` → Client scopes → Evaluate**, con tu usuario: el access token de ejemplo trae
   `"aud"` con `https://api.<DOMINIO>/mcp`, `"azp": "tplan-mcp-client"`, `"scope"` con `tplan-mcp:read` y **no**
   trae `japan-trip-api` ni `japan-trip-frontend`.
3. **Clients → `tplan-mcp-client` → Settings**: PKCE `S256`, Consent required encendido, Direct access grants
   apagado.
4. **Realm settings → Client registration**: la política anónima "Trusted Hosts" sin hosts (la de fábrica). No hay
   registro dinámico abierto: es a propósito (sección "Decisiones").

### 1c. Secreto del cliente del MCP

Clients → `https://api.<DOMINIO>/mcp` → Credentials → copiá el secreto **directo a un archivo**, sin pegarlo en un
chat ni en una terminal con historial compartido:

```
install -m 600 /dev/null deploy/selfhost/state/secrets/mcp-exchange-secret
# pegá el secreto con un editor en ese archivo
```

`state/` no está en git. Si el secreto se filtra: "Regenerate" en esa misma pestaña y reemplazá el archivo.

## 2. Comprobar el canje (Token Exchange) antes de exponer nada

Con un access token de `tplan-mcp-client` (el del paso 1b sirve si la consola lo deja copiar; si no, el primer
intento de Claude en el paso 5 lo genera y el log del MCP muestra si el canje falló):

```
curl -s -u "https://api.<DOMINIO>/mcp:$(cat deploy/selfhost/state/secrets/mcp-exchange-secret)" \
  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
  -d subject_token_type=urn:ietf:params:oauth:token-type:access_token \
  -d requested_token_type=urn:ietf:params:oauth:token-type:access_token \
  -d audience=japan-trip-api -d scope=tplan:read \
  --data-urlencode subject_token@/ruta/al/token \
  https://auth.<DOMINIO>/auth/realms/japan-trip/protocol/openid-connect/token
```

(`-u` con `:` en el usuario: curl usa el último `:` como separador; si falla, codificá `:` y `/` del client id con
`%3A` y `%2F`.) Esperado: `access_token` cuyo payload tiene `aud = "japan-trip-api"`, `azp = "https://api.<DOMINIO>/mcp"`,
`scope` con `tplan:read` y **sin** `tplan-mcp:read`, `sub` = tu usuario, y sin `refresh_token`. Probá también con
`scope=tplan:write`: tiene que fallar (`invalid_scope`), porque el cliente del MCP sólo tiene `tplan:read`.

## 3. API

En `deploy/selfhost/.env`:

```
VALID_AUDIENCES=japan-trip-frontend,japan-trip-api
ALLOWED_AZP=japan-trip-frontend,https://api.<DOMINIO>/mcp
FULL_ACCESS_AZP=japan-trip-frontend
```

`deploy.sh`. Comprobá que la app sigue entrando (la SPA conserva acceso completo por `FULL_ACCESS_AZP`). Con el token
canjeado del paso 2: `GET /api/trips` responde 200 y `POST /api/trips` responde 403 `insufficient_scope`.

## 4. Servidor MCP

### Variables

| Variable | Valor | Para qué |
|---|---|---|
| `TPLAN_MCP_HTTP_ENABLED` | `true` | Sin esto no arranca (flag, apagado por defecto) |
| `TPLAN_MCP_RESOURCE` | `https://api.<DOMINIO>/mcp` | URL canónica: `resource` del metadata y `aud` esperado |
| `TPLAN_MCP_ISSUER` | `https://auth.<DOMINIO>/auth/realms/japan-trip` | Igual, carácter por carácter, al `iss` de los tokens (el mismo valor que `KEYCLOAK_ISSUER` de la API, o `KC_PUBLIC_URL/realms/japan-trip`) |
| `TPLAN_MCP_JWKS_URL` | `http://keycloak:8080/auth/realms/japan-trip/protocol/openid-connect/certs` | JWKS por la red interna (por defecto, `<issuer>/protocol/openid-connect/certs`) |
| `TPLAN_MCP_TOKEN_ENDPOINT` | `http://keycloak:8080/auth/realms/japan-trip/protocol/openid-connect/token` | Canje por la red interna (por defecto, el del issuer) |
| `TPLAN_MCP_EXCHANGE_CLIENT_SECRET_FILE` | `/run/secrets/mcp-exchange-secret` | Secreto del paso 1c (o `TPLAN_MCP_EXCHANGE_CLIENT_SECRET`). Sin secreto, las tools responden "delegation not configured" y no llaman a la API |
| `TPLAN_MCP_EXCHANGE_CLIENT_ID` | (vacío) | Por defecto, la URL del recurso |
| `TPLAN_MCP_API_AUDIENCE` | (vacío) | Por defecto `japan-trip-api` |
| `TPLAN_MCP_API_URL` | `http://backend:8787/api` | La API por la red interna |
| `TPLAN_MCP_ALLOWED_AZP` | (vacío) | Por defecto `tplan-mcp-client` |
| `TPLAN_MCP_ALLOWED_ORIGINS` | (vacío) | Orígenes de navegador permitidos; con `Origin` y fuera de la lista, 403 (DNS rebinding) |
| `TPLAN_MCP_LISTEN_HOST` / `TPLAN_MCP_PORT` | `0.0.0.0` / `8788` | Dentro del contenedor; por defecto `127.0.0.1:8788` |
| `TPLAN_TOKEN` | **no definir** | El modo remoto se niega a arrancar si está |

### Servicio de compose (borrador, escrito sin correr)

Agregalo como override propio (por ejemplo `deploy/selfhost/state/docker-compose.mcp.yml`) para no tocar el compose
de producción. Usa la imagen del backend, que ya trae Node 22; el código se monta de sólo lectura:

```yaml
services:
  mcp:
    image: ${BACKEND_IMAGE:-${COMPOSE_PROJECT_NAME:-travelmap}-backend:local}
    container_name: ${COMPOSE_PROJECT_NAME:-travelmap}-mcp
    init: true
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    user: "1000:1000"
    command: ["node", "/opt/mcp/server.mjs", "--http"]
    volumes:
      - ../../tools/mcp-tplan:/opt/mcp:ro
      - ./state/secrets/mcp-exchange-secret:/run/secrets/mcp-exchange-secret:ro
    environment:
      TPLAN_MCP_HTTP_ENABLED: "true"
      TPLAN_MCP_RESOURCE: https://api.${DOMAIN}/mcp
      TPLAN_MCP_ISSUER: ${KEYCLOAK_ISSUER}
      TPLAN_MCP_JWKS_URL: http://keycloak:8080/auth/realms/japan-trip/protocol/openid-connect/certs
      TPLAN_MCP_TOKEN_ENDPOINT: http://keycloak:8080/auth/realms/japan-trip/protocol/openid-connect/token
      TPLAN_MCP_EXCHANGE_CLIENT_SECRET_FILE: /run/secrets/mcp-exchange-secret
      TPLAN_MCP_API_URL: http://backend:8787/api
      TPLAN_MCP_LISTEN_HOST: 0.0.0.0
    # Sin "ports": sólo Caddy lo alcanza por la red interna. Usá las mismas networks que backend.
    depends_on: [backend, keycloak]
```

Revisá contra `docker-compose.prod.yml` (anchor `*hardening`, nombre de la red, usuario de la imagen) antes de
levantarlo. Si el `KEYCLOAK_ISSUER` de tu `.env` está vacío, escribí el issuer completo.

### Caddy

En el bloque `api.{$DOMAIN}` (antes de `import not_found`):

```
	@mcp path /mcp /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp
	handle @mcp {
		reverse_proxy mcp:8788
	}
```

Sin `strip_prefix`: el MCP sirve esas mismas rutas. Comprobá:

```
curl -s https://api.<DOMINIO>/.well-known/oauth-protected-resource/mcp
curl -s -i -X POST https://api.<DOMINIO>/mcp -H 'content-type: application/json' -d '{}'
```

El primero devuelve `resource`, `authorization_servers`, `scopes_supported: ["tplan-mcp:read"]`. El segundo, `401`
con `WWW-Authenticate: Bearer resource_metadata="...", scope="tplan-mcp:read"`. Con el token de la SPA (copialo de
las herramientas del navegador) también tiene que dar `401 invalid_token` ("token not issued for this resource"):
ésa es la métrica de la ficha.

## 5. Conectar Claude

**Claude en la web, escritorio o móvil** (el callback es `https://claude.ai/api/mcp/auth_callback`, ya registrado):

1. Settings → Connectors → Add custom connector.
2. URL: `https://api.<DOMINIO>/mcp` (exactamente la de `TPLAN_MCP_RESOURCE`).
3. Advanced settings → OAuth Client ID: `tplan-mcp-client`. Client secret: vacío (cliente público con PKCE).
4. Connect: se abre Keycloak, entrás con tu passkey y aceptás "Leer tus viajes de TPlan desde un asistente".
5. En un chat, pedile "listá mis viajes de TPlan". Tiene que usar `list_trips`.

**Claude Code**: `claude mcp add --transport http tplan https://api.<DOMINIO>/mcp` y después `/mcp` para autenticar.
Claude Code usa un redirect loopback (`http://localhost:<puerto>/callback`). **Sin verificar:** si tu versión deja
indicar el client id (`tplan-mcp-client`); si no lo deja, intenta registro dinámico, que Keycloak rechaza con la
política de fábrica. En ese caso usalo desde Claude en la web hasta tener CIMD, o encendé a mano un cliente aparte.
Si Keycloak rechaza el redirect con puerto de `localhost`, sumá `http://127.0.0.1/callback` (ya está) y probá con
`127.0.0.1`; anotá cuál funcionó.

## Rollback (orden inverso)

1. Desconectá el conector en Claude.
2. Sacá el bloque `@mcp` de Caddy y recargá; bajá el servicio `mcp` (o `TPLAN_MCP_HTTP_ENABLED=false`).
3. API: sacá la URL del MCP de `ALLOWED_AZP` y desplegá.
4. Keycloak: `"enable_mcp": false`, dry-run, `ALLOW_DESTROY=1`. Los tokens ya emitidos vencen en 5 minutos.

## Decisiones (tomadas en el repo, reversibles)

- **Cliente pre-registrado, sin registro dinámico.** La spec 2026-07-28 deja DCR como MAY y deprecado; abrirlo en
  Keycloak expone el realm a clientes que nadie revisó. CIMD es lo recomendado, pero en Keycloak 26.8 la feature
  `cimd` es experimental (guía de Keycloak "Integrating with Model Context Protocol", consultada el 2026-12-17).
- **Audiencia por scope, sin `resource-indicators`.** También experimental en Keycloak. El mapper del scope
  `tplan-mcp:read` pone la URL del MCP en `aud`; el atributo `resource_url` queda cargado por si se enciende la
  feature.
- **Scope propio `tplan-mcp:read`**, distinto de `tplan:read` de la API: un token del MCP no sirve contra la API ni
  al revés.
- **Token Exchange desde el propio MCP**, con un cliente confidencial cuyo `client_id` es la URL del recurso. Es la
  costura `tokenFor()` de `backend-token.mjs`: si la ficha 05 expone el canje de otra forma, se inyecta ésa.
- **Respuestas JSON, sin SSE**: las tools son de lectura y cortas. Sin `Mcp-Session-Id` (no existen en 2026-07-28 y
  eran opcionales antes).
- **Listar tools pide token válido; llamar una pide su scope** (403 `insufficient_scope` con el scope de la tool).
- Sin escritura todavía: `apply_itinerary_changes`, `add_expense` y `share_trip` necesitan scopes nuevos,
  `If-Match`, `Idempotency-Key` y aprobación humana (diseño, paso 5).

## Sin verificar (contra Keycloak real o clientes reales)

- Nombre del atributo `resource_url` en `extra_config` (paso 1b). Standard Token Exchange ya usa el atributo propio
  del provider, `standard_token_exchange_enabled`, verificado contra el código del provider 5.10.0.
- Que Standard Token Exchange acepte `audience=japan-trip-api` desde el mapper de audiencia del cliente y conceda
  `tplan:read` (paso 2).
- Redirect loopback de `localhost` con puerto en Keycloak 26.8.1 (paso 5) y si Claude Code acepta un client id fijo.
- Que Claude mande o no `Origin` y `resource` (si manda `Origin`, sumalo a `TPLAN_MCP_ALLOWED_ORIGINS`).
- `terraform test` de `tests/mcp.tftest.hcl` (no hay terraform donde se escribió).
