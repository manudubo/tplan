# Token Exchange (RFC 8693) para el agente planner

Estado: **solo ficha**. Ficha previa: [../innovacion/token-exchange.md](../innovacion/token-exchange.md); diseño de la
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
Nada. El backend ya hace cumplir los scopes por `azp` (`backend/src/auth/scopes.ts`), que es lo que un token
intercambiado necesita del lado del recurso; el resto es Keycloak y se prepara como clon cuando se decida.
