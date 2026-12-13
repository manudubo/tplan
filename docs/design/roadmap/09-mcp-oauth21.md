# MCP con OAuth 2.1

Estado: **solo ficha**. Diseño completo: [../mcp-oauth-keycloak.md](../mcp-oauth-keycloak.md). Servidor de hoy:
`tools/mcp-tplan/server.mjs` (stdio, sólo lectura, sólo localhost, token de la SPA en `TPLAN_TOKEN`).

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
Nada: el endpoint remoto no es chico ni reversible con un flag sin la audiencia propia aplicada.
