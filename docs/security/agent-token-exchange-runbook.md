# Token exchange para el agente planner (ficha 05): runbook del dueño

Estado: **implementado en el repo, apagado.** Nada cambia hasta que hagas los pasos de abajo. Ficha:
[../design/roadmap/05-token-exchange-agente.md](../design/roadmap/05-token-exchange-agente.md).

## Qué hace

Hoy el agente (`/api/agent`, apagado con `AI_AGENT_ENABLED`) lee el viaje con el acceso de la persona. Con
`AGENT_TOKEN_EXCHANGE=on`, antes de cada run el backend cambia el access token de la persona por uno propio del agente
(OAuth 2.0 Token Exchange, RFC 8693; en Keycloak, *standard token exchange* v2):

| | Token de la persona | Token del agente |
|---|---|---|
| Cliente (`azp`) | `japan-trip-frontend` | `tplan-agent-runtime` |
| Audiencia | `japan-trip-frontend` (y `tplan-agent-runtime`) | `japan-trip-api` |
| Scope | todo (cliente de primera parte) | `tplan:read` |
| Vida | 5 min | 5 min (el backend rechaza más de 10) |

El backend controla la respuesta y **falla cerrado**: si el token vuelve para otra persona, otro cliente, otra
audiencia, con un `tplan:*` que no pidió o con más de 10 minutos, no lo usa. En `on`, sin token no hay run (503
`agent_delegation_unavailable`, antes del límite diario, sin llamar al modelo) y cada lectura del agente pide al token
el mismo scope que pediría `GET /api/trips/:id`. Aceptar una propuesta sigue siendo un acto de la persona con su
propio token.

Código: `backend/src/auth/token-exchange.ts` (pedido, controles, cache), `backend/src/agent/delegation.ts` (interruptor
y lector), `backend/src/routes/agent.ts`. Terraform: `terraform/keycloak/agent-token-exchange.tf`. Tests:
`token-exchange.test.ts` (token endpoint falso en un puerto local), `delegation.test.ts`, `token-exchange-terraform.test.ts`,
el bloque "ficha 05" de `routes/agent.test.ts` y `terraform/keycloak/tests/agent-token-exchange.tftest.hcl`
(**escrito, sin correr**: no hay terraform en la máquina donde se preparó).

Nunca se registra: el token de la persona, el del agente, el secreto del cliente ni el `error_description` de Keycloak.
Lo que sí queda en el log: `agent.token_exchange` (ttl y scopes), `agent.token_exchange_failed` (`kind`: `not_configured`,
`unavailable`, `refused`, `bad_response`, `too_broad`, con el código OAuth si lo hubo) y `agent.delegation` (`outcome`:
`granted`, `failed`, `denied`).

## Interruptores

| Dónde | Nombre | Valores | Default |
|---|---|---|---|
| Backend (`.env`) | `AGENT_TOKEN_EXCHANGE` | `off`, `shadow`, `on` | `off` |
| Backend | `AGENT_TOKEN_EXCHANGE_CLIENT_SECRET` | el secreto del cliente | vacío |
| Backend | `AGENT_TOKEN_EXCHANGE_CLIENT_ID`, `_AUDIENCE`, `_SCOPE` | sólo si cambiás los nombres | `tplan-agent-runtime`, `japan-trip-api`, `tplan:read` |
| Terraform | `api_scopes` | crea `tplan:read`, `tplan:write`, `tplan:account` | `false` |
| Terraform | `agent_token_exchange` | crea `tplan-agent-runtime` y suma su audiencia al token de la SPA | `false` |

El pedido va al endpoint interno (`KEYCLOAK_ADMIN_URL`, como la recuperación), y `iss` se compara con el issuer público.

## Acción manual del dueño (en este orden)

Cada cambio de Terraform: `identity.auto.tfvars.json`, `./scripts/keycloak-apply.sh --dry-run`, leer el plan, aplicar.
Nunca dos pasos en un mismo apply.

1. **Scopes.** `"api_scopes": true`. El plan crea tres client scopes y no los asigna a nadie. Si ya lo hiciste por
   IDP-03, saltealo.
2. **Cliente del agente.** `"agent_token_exchange": true`. El plan crea `tplan-agent-runtime` (confidencial, sin flujos
   propios, token exchange prendido, vida de token 300 s), sus scopes (`basic` por defecto, `tplan:read` opcional), el
   mapper de audiencia `japan-trip-api` en ese cliente y el mapper `audience-agent-runtime` en el token de la SPA. No
   debe destruir ni recrear nada.
   - Verificá en la consola (Clients > `tplan-agent-runtime` > Settings > Capability config) que "Standard Token
     Exchange" esté prendido. Lo prende el atributo propio del provider, `standard_token_exchange_enabled` (el
     provider 5.10.0 rechaza `standard.token.exchange.enabled` dentro de `extra_config`). No se probó contra un Keycloak
     real; si el switch quedó apagado, prendelo a mano y avisá.
3. **La prueba del grant la hace el smoke test.** No hace falta copiar ningún token: con `AGENT_TOKEN_EXCHANGE=shadow`
   (paso 4), `./scripts/smoke.sh` entra con el usuario de smoke (`SMOKE_USERNAME`/`SMOKE_PASSWORD` en `.env`), canjea
   su access token con `tplan-agent-runtime` igual que el backend y verifica `iss`, `sub` (el del usuario), `azp`
   `tplan-agent-runtime`, `aud` con `japan-trip-api`, vida de a lo sumo 600 s (el cliente da 300) y `scope` con
   `tplan:read` y sin nada más de `tplan:`. Después pide `tplan:read tplan:write`: pasa si Keycloak lo rechaza o lo
   devuelve sin `tplan:write`; si vuelve con `tplan:write`, falla con la indicación de agregar un perfil de client
   policy con `downscope` antes de pasar a `on`. El secreto va por la config de curl en stdin, nunca en la línea de
   comandos, y no se imprime ningún token. Shadow no le cambia nada a la persona si el canje falla, así que es seguro
   probar así. Con `AGENT_TOKEN_EXCHANGE=off` el smoke no prueba el canje.
4. **Shadow una semana.** `./scripts/keycloak-apply.sh --yes` lee el secreto de `tplan-agent-runtime` del estado de
   Terraform y lo escribe en `.env` como `AGENT_TOKEN_EXCHANGE_CLIENT_SECRET` (sin mostrarlo, modo 600), y la primera
   vez agrega `AGENT_TOKEN_EXCHANGE=shadow`; si `.env` ya tiene una línea `AGENT_TOKEN_EXCHANGE`, no la toca. Después
   `./scripts/deploy.sh --no-build`, que reinicia el backend y corre el smoke: tiene que pasar con las dos líneas
   `agent token exchange`. Cada run
   del agente hace el exchange y lo registra; si falla, el run sigue como antes.
   ```bash
   docker compose logs backend --since 168h | grep -c '"agent.delegation".*"outcome":"granted"'
   docker compose logs backend --since 168h | grep '"agent.token_exchange_failed"'
   ```
   Criterio: cero `agent.token_exchange_failed` y cero `outcome":"denied"` con al menos 20 runs en la semana.
5. **On.** `AGENT_TOKEN_EXCHANGE=on`, deploy. Desde ese momento un exchange fallido es un 503 para la persona, con
   el mensaje genérico del editor.

## Rollback

`AGENT_TOKEN_EXCHANGE=off` en `.env` y deploy (keycloak-apply no vuelve a cambiarlo): el agente vuelve a leer con el acceso de la persona. Recién después, si querés
sacar el cliente, `"agent_token_exchange": false` y apply (borra el cliente y el mapper de la SPA; los tokens ya
emitidos con la audiencia extra siguen siendo válidos para la API, que acepta cualquier `aud` de `VALID_AUDIENCES`).

## Límites conocidos y siguientes pasos

- **Autenticación del cliente:** `client_secret_basic`, como `travelmap-recovery`. `private_key_jwt` (sin secreto
  compartido, como proponía el diseño) queda para cuando haya un replanificador en segundo plano: necesita una clave
  propia del backend y su JWKS; no lo vale mientras el exchange corre sólo dentro del request de la persona.
- **Cache en memoria:** por proceso, por hash del token de la persona, como máximo 1000 entradas, reusado sólo si le
  quedan más de 130 s (el límite de un run más 10 s). Un reinicio sólo cuesta un exchange más.
- **Firma:** el backend no re-verifica la firma del token del agente porque lo recibe directo del token endpoint por
  su propia conexión; nunca viene de un llamador.
- **Delegación con `act`:** sigue en preview en Keycloak (C-14); no se usa. Quién es el agente queda en `azp` y en
  la auditoría propia (`agent_runs`).
- **La API HTTP:** el token del agente nunca sale del backend. Si algún día lo hiciera (MCP remoto, ficha 09), la API ya
  lo limita: `azp` `tplan-agent-runtime` no está en `FULL_ACCESS_AZP`, así que sólo pasa con `tplan:read` en GET.
