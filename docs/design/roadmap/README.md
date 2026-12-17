# Roadmap: fichas

Ronda 3 (2026-12-13). Una ficha corta por tema, con hipótesis, primer experimento, métrica, riesgo y lo
implementado. Donde ya había ficha en [../innovacion/](../innovacion/README.md) o un diseño en `docs/design/`, se
enlaza y no se repite. Todo lo implementado está detrás de un flag apagado por defecto.

| # | Tema | Ficha | Estado | Flag |
|---|---|---|---|---|
| 1 | Upgrade de hono, Node y Postgres | [01-upgrade-hono-node-postgres.md](01-upgrade-hono-node-postgres.md) | solo ficha | - |
| 2 | Passkeys con la Signal API | [02-passkeys-signal-api.md](02-passkeys-signal-api.md) | prueba local | `VITE_PASSKEY_SIGNAL` |
| 3 | Step-up con ACR para borrar la cuenta | [03-step-up-acr-borrado.md](03-step-up-acr-borrado.md) | prueba local | `STEPUP_REQUIRE_ACR`, `VITE_STEPUP_ACR` |
| 4 | DPoP | [04-dpop.md](04-dpop.md) | solo ficha | - |
| 5 | Token Exchange para el agente | [05-token-exchange-agente.md](05-token-exchange-agente.md) | solo ficha | - |
| 6 | RLS por tabla | [06-rls-por-tabla.md](06-rls-por-tabla.md) | prueba local (una tabla, previa) | - |
| 7 | PostGIS para lugares | [07-postgis-lugares.md](07-postgis-lugares.md) | solo ficha | - |
| 8 | OpenAPI: fase C y cuerpos de éxito | [08-openapi-fases.md](08-openapi-fases.md) | inventario con test | - |
| 9 | MCP con OAuth 2.1 | [09-mcp-oauth21.md](09-mcp-oauth21.md) | solo ficha | - |
| 10 | UX/UI: producción 2026-12-17 y cómo profundizar | [10-ux-ui-profundizacion.md](10-ux-ui-profundizacion.md) | observaciones, programa y ronda 4 ejecutada | - |

## Decisiones del dueño
- Postgres destino y cuándo (ficha 1), junto con PostGIS (ficha 7): un solo cambio de imagen.
- Plazo de `API_STATUS_V2` prendido antes de la fase C (ficha 8).
- Política para cuentas sólo con contraseña antes de prender el step-up (ficha 3, decisión 1 del diseño).
- Cuenta de prueba en producción, mapa vectorial, encender los flags de la ronda 4, aviso al invitado y revisión de UX en CI (ficha 10).

## Acciones manuales del dueño
- Rol de la app sin DDL (`docs/security/db-app-role.md`), requisito de la ficha 6.
- Realm: `acr.loa.map` y el flujo con LoA como clon `-vN`, en laboratorio primero (ficha 3).
