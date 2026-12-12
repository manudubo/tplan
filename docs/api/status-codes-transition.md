# Transicion de codigos de estado y forma de la API (BE-08, puntos 4 a 9)

Auditoria 2026-12-12, `07-backend-api.md`, hallazgo BE-08. Los puntos 1 a 3 ya estan hechos (fase 0 de RFC 9457, ver
`docs/api/README.md`). Este documento es el plan para los puntos 4 a 9. **Nada de esto esta aplicado.** Cada punto
cambia lo que un cliente recibe, asi que es **decision del dueno**: aprobar, cambiar o descartar cada uno antes de
tocar codigo.

## Como se haria cada cambio sin romper clientes

Un solo mecanismo para todos los puntos que cambian un status:

1. **Fase A (sin efecto):** el backend aprende el comportamiento nuevo detras de un pedido explicito del cliente, el
   header `Prefer: tplan-api=2` (o una variable `API_V2_STATUS=1` para pruebas). Sin el header, todo sigue igual. Los
   contratos (`contracts/*.json`) ganan el caso nuevo al lado del viejo, y los dos lados de cada contrato (backend real
   y fakes de e2e) cubren ambos.
2. **Fase B (clientes migrados):** el frontend, el servidor MCP y los scripts mandan el header y leen el status nuevo.
   Las respuestas viejas llevan `Deprecation: true` y `Sunset: <fecha>` (RFC 9745 y RFC 8594), y se registra en el log
   cada respuesta vieja servida, para saber si queda algun cliente.
3. **Fase C (corte):** cuando el log muestra cero respuestas viejas durante el plazo acordado, el comportamiento nuevo
   pasa a ser el unico y el header se ignora.

Una app instalada (PWA, service worker en `frontend/public/sw.js`) puede seguir corriendo una version vieja durante
dias: por eso la fase B dura al menos lo que tarda en renovarse el service worker, y la fase C nunca va en el mismo
despliegue que la B.

## Punto 4: `GET /users/me` responde 201 cuando crea la fila

- **Cambio:** siempre 200. Que la fila se creo ya lo dice `onboarding.is_new` en el cuerpo.
- **Fase:** A y B con el header; corte en C.
- **Clientes afectados:**
  - Frontend: `frontend/src/modules/passkeyCampaign.ts` lee `onboarding.is_new`, no el status (no cambia). Revisar
    cualquier `res.status === 201` sobre `/users/me` (hoy no hay ninguno; el de `pages/dashboard.ts` es de
    `/auth/otp-request`).
  - Contratos: `contracts/api-fidelity.json` (`statuses.meFirstCall: 201`), con su spec
    `tests/e2e/contract-api.spec.ts` y los fakes `tests/e2e/fixtures/mockApi.ts`.
  - Tests del backend que esperan 201 en la primera llamada (`backend/src/routes/users*.test.ts`).
  - MCP (`tools/mcp-tplan/server.mjs`): usa `res.ok`, no le afecta.

## Punto 5: ningun 201 lleva `Location`

- **Cambio:** agregar `Location: /api/trips/{tripId}/...` a cada alta (viaje, destino, dia, lugar, tramo, gasto,
  importacion). Es aditivo: ningun cliente lee hoy ese header.
- **Fase:** se puede aplicar directo (no cambia ningun status), pero va con este plan porque toca la respuesta
  guardada de las altas idempotentes: `backend/src/routes/idempotency.ts` guarda `{ status, body }` y una repeticion
  con la misma `Idempotency-Key` tendria que devolver el mismo `Location`. Hay que guardar el header o recalcularlo.
- **Clientes afectados:** ninguno lo lee. Actualizar `docs/api/openapi.json` (`backend/src/openapi/registry.ts`,
  `created()`), `contracts/api-fidelity.json` si se quiere fijar, y CORS `exposeHeaders` si el frontend lo va a leer.

## Punto 6: un reorder invalido es 400 con el mensaje crudo

- **Cambio:** `409 { code: 'ordering_mismatch' }` cuando el conjunto de ids no es el del dia (otro agrego o quito un
  lugar), `422` si el cuerpo esta mal formado (ids repetidos). Hoy los dos son `400 invalid_order`.
- **Nota:** desde SV-04 el reorder exige `If-Match` con `days.order_version`. Un orden basado en una vista vieja ya da
  `409 stale_trip` antes de llegar a comparar ids, asi que el caso `ordering_mismatch` queda para clientes sin version.
- **Fase:** A, B, C.
- **Clientes afectados:**
  - Frontend: `frontend/src/pages/trip-edit/saveQueue.ts` (`classifyError`): un 400 cae en "refused", un 409 que no
    es `stale_trip` en "conflict". Hay que decidir el texto para `ordering_mismatch`.
  - Fakes de e2e: `tests/e2e/fixtures/mockTripStore.ts` (reorder).
  - OpenAPI: `problems: { 400: ['invalid_order'] }` en `registry.ts`.
  - Tests del backend: `backend/tests/adversarial/reorder.test.ts`, `backend/src/routes/trips.test.ts`,
    `backend/src/routes/owner-row-versions.test.ts`.

## Punto 7: `stale_trip` es 409 y RFC 9110 dice 412

- **Cambio:** 412 Precondition Failed cuando un `If-Match` no coincide. El 428 (`precondition_required`) y el 400
  (`invalid_if_match`) quedan igual.
- **Alternativa:** dejar 409 y documentarlo como decision del proyecto (es lo que hace hoy `docs/api/README.md`, fase 2).
  Es la opcion barata: ningun cliente cambia.
- **Fase:** A, B, C, con `Deprecation` y `Sunset` en los 409 viejos.
- **Clientes afectados:**
  - Frontend: `frontend/src/pages/trip-edit/saveQueue.ts` (409 `stale_trip`), `frontend/src/modules/changeQueue/sync.ts`
    (cola offline: un 409 no pisa nunca), `frontend/src/modules/changeQueue/send.ts` (`classifyError`),
    `frontend/src/pages/trip-edit/views/budgetView.ts` (mapa de mensajes por status) y `frontend/src/api/budgetApi.ts`.
    Todos tienen que aceptar 409 y 412 durante la fase B.
  - Contratos: `contracts/api-preconditions.json` (todas las politicas: required, optional, honoured),
    `contracts/api-problems.json`.
  - Fakes de e2e: `tests/e2e/fixtures/preconditions.ts` (`STALE_TRIP`), `mockTripStore.ts`, `mockBudget.ts`, y la spec
    sin navegador `tests/e2e/fake-preconditions.spec.ts`.
  - Specs contra el stack real: `tests/e2e/real-stack-collab.spec.ts`.
  - Backend: `backend/src/routes/preconditions.ts` (`staleTripResponse`), `backend/src/openapi/document.ts`.
  - MCP: hoy solo lee, no le afecta.

## Punto 8: sin paginacion y sin version en la ruta

- **Cambio A, paginacion:** `GET /trips` y `GET /trips/:id/expenses` con `?limit=&cursor=` y `Link: rel="next"`. Sin
  parametros se sigue devolviendo todo (con los topes de SV-03 y `MAX_EXPENSES_PER_TRIP` el peor caso es acotado), asi
  que es aditivo.
- **Cambio B, `/api/v1`:** montar las mismas rutas tambien bajo `/api/v1` y dejar `/api` como alias con `Deprecation`.
- **Fase:** paginacion aditiva; el prefijo en A (alias), B (clientes a `/api/v1`), C (se quita el alias, si se quiere).
- **Clientes afectados:**
  - Frontend: `VITE_API_URL` y `frontend/src/config/configUrl.ts`, `frontend/src/api/client.ts` (`apiUrl`), el
    dashboard, `modules/userSearchIndex.ts` y `modules/offlineTrip/save.ts` (leen `GET /trips` entero).
  - Service worker `frontend/public/sw.js` (rutas que cachea o deja pasar).
  - Proxy y despliegue: `deploy/selfhost/caddy/*.caddy`, `deploy/selfhost/.env.example`, la CSP `connect-src`.
    **Accion manual del dueno** en el servidor cuando se aplique.
  - MCP: `tools/mcp-tplan/server.mjs` (`/trips`, `/trips/{id}`).
  - Scripts de CI: `scripts/ci/local-real-stack.sh`, `registration-stack.sh`, `keycloak-flow.sh`.
  - Contratos: `contracts/api-fidelity.json` y `contracts/api-problems.json` (rutas).

## Punto 9: rutas RPC mezcladas con REST

- **Rutas:** `POST /trips/:id/share/revoke`, `POST .../activities/reorder`, `POST .../activities/:actId/move`,
  `POST .../calendar/reset`, y `/trips/:id/transfer` frente a `/transfers/:tripId/accept`.
- **Propuesta:** no renombrar. Son acciones, no recursos, y el costo de moverlas (frontend, fakes, contratos, MCP) no
  compra nada al usuario. Documentarlas en OpenAPI como acciones (ya estan) y unificar solo el par de transferencias
  si se hace el corte de `/api/v1` (punto 8), donde todos los clientes cambian de ruta igual.
- **Clientes afectados si se renombran:** `frontend/src/api/client.ts` (`revokeTripShare`, `reorderActivities`,
  `moveActivityToDay`, transferencias), las vistas de calendario, `tests/e2e/fixtures/mockTripStore.ts`,
  `contracts/api-preconditions.json` (reorder y move), `backend/src/openapi/registry.ts`.

## Resumen para decidir

| Punto | Cambio | Rompe clientes | Propuesta |
| --- | --- | --- | --- |
| 4 | `GET /users/me` siempre 200 | No (nadie lee el 201) | Aplicar con fase A/B/C corta |
| 5 | `Location` en los 201 | No (aditivo) | Aplicar, guardando el header en la idempotencia |
| 6 | Reorder 409 `ordering_mismatch` / 422 | Si (frontend, fakes) | Aplicar con A/B/C |
| 7 | `stale_trip` 412 | Si (frontend, cola offline, contratos, fakes) | Decidir: migrar o fijar 409 por escrito |
| 8 | Paginacion y `/api/v1` | Paginacion no; prefijo si, con accion en el servidor | Paginacion si; prefijo solo con motivo |
| 9 | Rutas RPC | Si | No renombrar |
