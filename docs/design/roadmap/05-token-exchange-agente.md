# Token Exchange (RFC 8693) para el agente planner

Estado: **implementado, apagado** (`AGENT_TOKEN_EXCHANGE=off`, Terraform `agent_token_exchange = false`; 2026-12-17, a
pedido del dueño de desarrollar todas las fichas). Ficha previa: [../innovacion/token-exchange.md](../innovacion/token-exchange.md); diseño de la
delegación: [../mcp-oauth-keycloak.md](../mcp-oauth-keycloak.md), sección "Delegación con Token Exchange". Agente:
[../agente-planner.md](../agente-planner.md).

## Hoy
El agente (`backend/src/agent/`, `/api/agent`, apagado con `AI_AGENT_ENABLED`) corre dentro del request de la
persona con su token: no actúa cuando ella no está, así que hoy no necesita exchange. Lo necesita el día que haya
un replanificador en segundo plano o el MCP remoto (ficha 09).

## Ficha
- **Hipótesis:** un token derivado, con audiencia `tplan-agent-runtime`, scope `tplan:write` (los scopes de
  `docs/security/api-audience-and-scopes.md`) y TTL de 5 min, limita al agente a lo delegado.
- **Primer experimento:** realm de laboratorio, cliente confidencial `tplan-agent-runtime` con Standard Token
  Exchange y `private_key_jwt`; un `curl` del grant y comprobar `aud`, `scope` y `exp` del resultado.
- **Métrica:** el token intercambiado recibe 403 `insufficient_scope` en `/api/users` (scope `tplan:account` no
  delegado) y en cualquier ruta si se pidió sólo `tplan:read`.
- **Riesgo:** medio. Una client policy floja deja ampliar scopes; la delegación con `act` es preview (C-14).
- **Dependencias:** AI-10 / IDP-03 aplicados (audiencia propia y scopes, hoy apagados en Terraform).

## Implementado
2026-12-17, ronda 5. Runbook del dueño: [../../security/agent-token-exchange-runbook.md](../../security/agent-token-exchange-runbook.md).

- **Backend** (`backend/src/auth/token-exchange.ts`, `backend/src/agent/delegation.ts`, `routes/agent.ts`): antes de
  cada run el backend hace el grant `token-exchange` con `subject_token` = el token de la persona, `audience`
  `japan-trip-api`, `scope` `tplan:read`, cliente confidencial `tplan-agent-runtime` con `client_secret_basic`. Controla
  `iss`, `sub`, `azp`, `aud`, `exp` (máximo 10 min) y que no vuelva ningún `tplan:*` no pedido; si algo no cuadra no lo
  usa (falla cerrado). Cache en memoria por hash del token de la persona hasta que le queden menos de 130 s. Nunca
  registra tokens ni el secreto.
- **Interruptor** `AGENT_TOKEN_EXCHANGE`: `off` (default) como antes; `shadow` hace el exchange y lo registra sin
  cambiar nada; `on` exige: sin token no hay run (503 `agent_delegation_unavailable`, antes del límite diario y sin
  llamar al modelo) y cada lectura del agente pide al token el mismo scope que la ruta HTTP (`requiredScope`).
- **Terraform** (`terraform/keycloak/agent-token-exchange.tf`, `agent_token_exchange = false`): cliente
  `tplan-agent-runtime` sólo para exchange, `tplan:read` como único scope opcional, audiencia `japan-trip-api`, 300 s, y
  la audiencia `tplan-agent-runtime` en el token de la SPA (regla de standard token exchange v2). No es tema ni flujo:
  la práctica de clones `-vN` no aplica; el rollback es el interruptor. Sin aplicar.
- **Tests:** token endpoint falso en un puerto local (`token-exchange.test.ts`, 18 casos), `delegation.test.ts`, el
  bloque "ficha 05" de `routes/agent.test.ts`, `token-exchange-terraform.test.ts` (defaults del backend = Terraform) y
  `tests/agent-token-exchange.tftest.hcl` (**escrito, sin correr**).
- **Decisiones:** `client_secret_basic` y no `private_key_jwt` por ahora (mismo patrón que la recuperación; la clave
  propia queda para el replanificador en segundo plano); audiencia `japan-trip-api` y no `tplan-agent-runtime`
  porque en RFC 8693 `audience` nombra el servicio destino; sin `act` (preview).
- **Pendiente del dueño:** los pasos 1 a 5 del runbook (apply, `curl` de prueba, una semana en `shadow`, `on`).
