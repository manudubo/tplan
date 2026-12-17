# MCP con OAuth 2.1

Estado: **implementado, apagado** (2026-12-17). Diseño: [../mcp-oauth-keycloak.md](../mcp-oauth-keycloak.md). Runbook:
[../../security/mcp-remoto-runbook.md](../../security/mcp-remoto-runbook.md). Servidor: `tools/mcp-tplan/server.mjs`
(stdio local sin cambios; `--http` para el remoto, detrás de `TPLAN_MCP_HTTP_ENABLED`).

## Ficha
- **Hipótesis:** un `/mcp` remoto que valida tokens emitidos para él (audiencia propia, PKCE, Protected Resource
  Metadata) permite usar TPlan desde un cliente MCP sin pasar el token de la SPA (token passthrough).
- **Primer experimento:** el paso 4 del diseño, en local: endpoint Streamable HTTP con las mismas tools de lectura,
  PRM en `/.well-known/oauth-protected-resource` y tests de 401/403 con `WWW-Authenticate`, audiencia ajena y `azp`
  desconocido; Keycloak de desarrollo con el boceto de `mcp.tf` aplicado sólo ahí.
- **Métrica:** un cliente MCP de escritorio descubre el AS y lista viajes; cero llamadas aceptadas con un token de
  la SPA.
- **Riesgo:** medio-alto si se expone antes de AI-10 (hoy cualquier token del frontend autoriza todo). Partes del
  diseño sin verificar (nombres de atributos de Keycloak, revisión de la spec de MCP): ver su última sección.
- **Dependencias:** AI-10 / IDP-03, client policies KC-POL-01, decisión de host; Token Exchange (ficha 05) para
  escritura.

## Implementado
Spec seguida: MCP **2026-07-28** (publicada el 2026-07-28, verificada en modelcontextprotocol.io el 2026-12-17).

- **Resource server OAuth 2.1** (`tools/mcp-tplan/auth.mjs`, node:crypto y fetch: el lockfile no tiene SDK de MCP ni
  librería JOSE). Firma contra el JWKS de Keycloak (RS256, PS256, ES256; nunca `none` ni HMAC; relectura limitada ante
  `kid` desconocido), `iss` exacto, `aud` con la URL canónica del MCP (RFC 8707), `exp`/`nbf`/`iat`, `azp` en
  `TPLAN_MCP_ALLOWED_AZP` (`tplan-mcp-client`), `typ` Bearer, scope por tool con jerarquía.
- **Streamable HTTP** (`http.mjs`, `node tools/mcp-tplan/server.mjs --http`, flag `TPLAN_MCP_HTTP_ENABLED`, apagado):
  PRM (RFC 9728) en `/.well-known/oauth-protected-resource/mcp` y en la raíz con Keycloak en `authorization_servers`;
  401 con `WWW-Authenticate` `resource_metadata` y `scope`; 403 `insufficient_scope`; Origin; `MCP-Protocol-Version`,
  `Mcp-Method` y `Mcp-Name` contra el body; 202 a notificaciones; 405 a GET/DELETE; sin sesiones. Clientes 2026-07-28
  (`server/discover`, `_meta`) y legacy (`initialize`) en el mismo endpoint; stdio igual que antes.
- **Sin passthrough** (`backend-token.mjs`): la API recibe un token canjeado por RFC 8693 (`audience=japan-trip-api`,
  `scope=tplan:read`), nunca el del cliente. Costura `tokenFor()` para lo que defina la ficha 05; sin canje
  configurado, las tools fallan sin llamar a nada. El modo remoto se niega a arrancar con `TPLAN_TOKEN`.
- **Keycloak** (`terraform/keycloak/mcp.tf`, `enable_mcp = false`): `tplan-mcp-client` público, PKCE S256,
  consentimiento, callback de Claude y loopback, sin scopes opcionales; scope `tplan-mcp:read` con mapper de audiencia;
  el MCP como cliente confidencial con `client_id` = URL del recurso y Standard Token Exchange. Sin DCR. No es flujo,
  tema ni ajuste del realm: sin clon `-vN`.
- **Tests:** `node --test tools/mcp-tplan/server.test.mjs` (metadata, 401, token válido, audiencia ajena, vencido,
  scope insuficiente, no passthrough, JWKS falso, transporte, configuración, chequeo estático de `mcp.tf`).
  `terraform/keycloak/tests/mcp.tftest.hcl`: escrito, sin correr.

Pendiente del dueño (runbook): aplicar Terraform, guardar el secreto del cliente del MCP, configurar `ALLOWED_AZP` y
`VALID_AUDIENCES` de la API, levantar el servicio y la ruta de Caddy, conectar Claude. Sin verificar contra Keycloak
real: nombres de atributos de Token Exchange y `resource_url`, el canje con audiencia y scope, loopback con puerto.
Después: tools de escritura con scopes propios y aprobación humana; CIMD cuando Keycloak lo saque de experimental.
