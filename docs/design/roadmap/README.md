# Roadmap: fichas

Ronda 3 (2026-12-13): una ficha corta por tema, con hipótesis, primer experimento, métrica, riesgo y lo implementado.
Ronda 5 (2026-12-17): cada ficha está implementada completa, con tests y runbook. Desde el 2026-12-17 todo lo que no
depende de un cambio en vivo queda **prendido por defecto**; lo que sí depende queda apagado hasta que se aplique su
runbook, porque prenderlo antes rompería producción. Pasos del dueño:
[../ux-ronda-4/guia-del-duenio.md](../ux-ronda-4/guia-del-duenio.md).

| # | Tema | Ficha | Estado | Prendido por defecto | Apagado hasta el cambio en vivo |
|---|---|---|---|---|---|
| 1 | Upgrade de hono, Node y Postgres | [01-upgrade-hono-node-postgres.md](01-upgrade-hono-node-postgres.md) | implementada: CI en Node 24 y Postgres 18, compose listo, runbook | - | `NODE_IMAGE`, `POSTGRES_IMAGE` (runbook); hono 5 fuera del lockfile |
| 2 | Passkeys con la Signal API | [02-passkeys-signal-api.md](02-passkeys-signal-api.md) | implementada | `PASSKEY_SIGNAL` | `PASSKEYS_FROM_BACKEND` (lista completa) |
| 3 | Step-up con ACR para borrar la cuenta | [03-step-up-acr-borrado.md](03-step-up-acr-borrado.md) | implementada, decisión 1 tomada | - | `STEPUP_REQUIRE_ACR`, `STEPUP_ACR` (flujo v2 en Keycloak) |
| 4 | DPoP | [04-dpop.md](04-dpop.md) | implementada en modo registro | `FEATURE_DPOP`, `DPOP_MODE=log` | modo que exige (después de una semana de registro) |
| 5 | Token Exchange para el agente | [05-token-exchange-agente.md](05-token-exchange-agente.md) | implementada | - | `AGENT_TOKEN_EXCHANGE` (cliente en Keycloak) |
| 6 | RLS por tabla | [06-rls-por-tabla.md](06-rls-por-tabla.md) | implementada en 23 tablas | - | `DB_RLS_CONTEXT` (roles en Postgres) |
| 7 | PostGIS para lugares | [07-postgis-lugares.md](07-postgis-lugares.md) | implementada, con haversine sin PostGIS | `PLACES_NEARBY_ENABLED` | imagen con PostGIS (ficha 1) |
| 8 | OpenAPI: fase C y cuerpos de éxito | [08-openapi-fases.md](08-openapi-fases.md) | cuerpos de éxito hechos; fase C lista, plazo decidido | `API_STATUS_V2` | fase C, 30 días después |
| 9 | MCP con OAuth 2.1 | [09-mcp-oauth21.md](09-mcp-oauth21.md) | implementada (MCP 2026-07-28) | - | `TPLAN_MCP_HTTP_ENABLED` (Keycloak, compose, Caddy) |
| 10 | UX/UI: producción 2026-12-17 y cómo profundizar | [10-ux-ui-profundizacion.md](10-ux-ui-profundizacion.md) | rondas 4 y 5 ejecutadas | todas las de UX, CI incluido | tema de login v6 (imagen de Keycloak) |

## Decisiones tomadas (2026-12-17)
- Postgres destino: 18 con PostGIS, en un solo cambio de imagen (fichas 1 y 7).
- Plazo de `API_STATUS_V2` antes de la fase C: 30 días corridos prendido en producción (ficha 8).
- Cuentas sólo con contraseña: borran con una contraseña reciente (LoA 1); con passkey piden LoA 2 (ficha 3).
- Mapa vectorial: no por ahora, el lienzo va sobre el mapa actual ([MAP-CANVAS.md](../MAP-CANVAS.md)).
- Aviso al invitado: mail y enlace de invitación ([INVITATIONS.md](../INVITATIONS.md)).
- Funciones prendidas por defecto, pedido del dueño del 2026-12-17.

## Acciones manuales del dueño
Ver la sección 3 de [la guía](../ux-ronda-4/guia-del-duenio.md): cada una con su runbook.
