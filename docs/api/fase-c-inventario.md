# BE-08 fase C: inventario de la compatibilidad y plan (sin borrar nada)

Estado: **plan**. Nada de esto se borró. Contexto: [status-codes-transition.md](status-codes-transition.md) (fases A,
B y C) y la ficha [../design/roadmap/08-openapi-fases.md](../design/roadmap/08-openapi-fases.md).

## Cuándo
Decidido el 2026-12-17 (ficha 08, con el motivo): **30 días corridos** con `API_STATUS_V2=true` en producción,
contados desde el redeploy que lo prende, y en los **últimos 14** ningún reporte nuevo en `client_errors` de un 409 o
412 (`stale_trip`, `ordering_mismatch`) ni de un 400/422 `invalid_order` de un bundle viejo. Apagar el flag vuelve el
reloj a cero. Prender el flag en producción es acción del dueño.

## Cómo se hace (un commit por bloque, en este orden)
1. **Backend:** dejar sólo la rama nueva en cada `apiStatusV2(...)` y borrar `http/status-v2.ts`, la variable de
   `SERVER_ENV_CONTRACT`, `types/index.ts`, el compose y `.env.example`. OpenAPI: el valor por defecto de `phase` en
   `backend/src/openapi/document.ts` pasa a `'c'` (ese documento ya se genera y se prueba en `phase-c.test.ts`; verlo
   antes con `npm run openapi --workspace=backend -- --phase c --out /tmp/fase-c.json`), después se borra la opción
   `compat` con `statusV2`/`problemsV2` del registro (los códigos `on` pasan a `problems`) y `npm run openapi`.
2. **Contratos:** en `contracts/*.json` el valor v2 pasa a ser el único status; los tests que corren cada caso con el
   flag apagado y prendido corren una sola vez.
3. **Frontend:** `api/statusCompat.ts` acepta sólo el status nuevo (o se borra y sus usuarios leen el `code`);
   ojo con el bundle viejo en PWA instaladas: por eso va después del backend y del plazo.
4. **E2E:** los fakes dejan de leer `API_STATUS_V2` (`tests/e2e/fixtures/contracts.ts`).
5. Este inventario queda vacío y el test que lo controla se borra con él.

A revisar a mano (no tienen marcador): `frontend/src/modules/changeQueue/send.ts` trata 409 y 412 como conflicto;
con la fase C el 409 `stale_trip` ya no llega, pero el 409 de otros códigos sí: no tocar sin mirar.

## Inventario
Archivos que mencionan la compatibilidad (`apiStatusV2`, `API_STATUS_V2`, `statusCompat`, `isStaleTrip`,
`isOrderingMismatch`, `statusV2`, `statusesV2` o la clave `"v2"`). `backend/src/http/status-v2-inventory.test.ts`
falla si el código y esta lista se separan: un archivo nuevo con compatibilidad tiene que sumarse acá, con su acción.

<!-- inventario:inicio -->
| Archivo | Acción en la fase C |
|---|---|
| `backend/src/http/status-v2.ts` | borrar |
| `backend/src/http/pagination.ts` | paginar siempre que lleguen `limit`/`cursor` |
| `backend/src/http/problem.ts` | comentario |
| `backend/src/node/config.ts` | quitar la variable del contrato |
| `backend/src/node/bootstrap.test.ts` | quitar la variable del fixture |
| `backend/src/types/index.ts` | quitar la variable |
| `backend/src/openapi/document.ts` | quitar "With API_STATUS_V2" |
| `backend/src/openapi/registry.ts` | `statusV2` pasa a ser el status de cada ruta |
| `backend/src/validation/responses.ts` | comentario de `pagedEnvelope` sin la frase del flag |
| `backend/src/test-utils/response-contract.ts` | sin el lado del flag: vale lo de `on` |
| `backend/src/routes/preconditions.ts` | 412 siempre |
| `backend/src/routes/agent.ts` | 412 siempre |
| `backend/src/routes/trips.ts` | reorden 409/422 y paginación siempre |
| `backend/src/routes/users.ts` | `GET /users/me` 200 siempre |
| `backend/src/routes/budget.ts` | comentario de paginación |
| `backend/src/http/error-contract.test.ts` | un solo pase por caso |
| `backend/src/routes/precondition-contract.test.ts` | un solo pase por caso |
| `backend/src/routes/agent.test.ts` | sólo el caso v2 |
| `backend/src/routes/location.test.ts` | sólo el caso v2 |
| `backend/src/routes/pagination.test.ts` | sin el caso "flag apagado" |
| `backend/src/routes/trips.test.ts` | sólo el caso v2 |
| `backend/src/routes/reorder-order-version.test.ts` | sólo el caso v2 |
| `backend/src/routes/stale-or-gone.test.ts` | sólo el caso v2 |
| `backend/src/routes/stale-or-gone-race.test.ts` | sólo el caso v2 |
| `backend/src/routes/users.test.ts` | sólo el caso v2 |
| `backend/src/routes/openapi-responses.test.ts` | sólo el pase con el flag |
| `backend/src/test-utils/response-contract.test.ts` | sin los casos del lado `off` |
| `backend/src/openapi/phase-c.test.ts` | borrar: el documento por defecto pasa a ser el de la fase C |
| `contracts/api-fidelity.json` | `statusesV2` pasa a ser el status |
| `contracts/api-preconditions.json` | `statusV2` pasa a ser el status |
| `contracts/api-problems.json` | `v2` pasa a ser el caso |
| `deploy/selfhost/docker-compose.prod.yml` | quitar la variable |
| `deploy/selfhost/.env.example` | quitar la variable |
| `frontend/src/api/statusCompat.ts` | sólo el status nuevo, o borrar |
| `frontend/src/api/client.ts` | comentario |
| `frontend/src/modules/deleteTripDialog.ts` | sólo 412 |
| `frontend/src/pages/trip-edit/agent/describe.ts` | sólo el status nuevo |
| `frontend/src/pages/trip-edit/saveQueue.ts` | sólo el status nuevo |
| `frontend/src/pages/trip-edit/views/budgetView.ts` | sin el 409 de `stale_trip` |
| `frontend/tests/api-status-v2.test.ts` | sólo los casos nuevos |
| `frontend/tests/api-problems-contract.test.ts` | un solo pase por caso |
| `tests/e2e/fake-preconditions.spec.ts` | un solo pase |
| `tests/e2e/fixtures/contracts.ts` | sin `apiStatusV2` |
| `tests/e2e/fixtures/mockApi.ts` | `/users/me` 200 siempre |
| `tests/e2e/fixtures/mockTripStore.ts` | 412 siempre |
| `tests/e2e/fixtures/preconditions.ts` | 412 siempre |
<!-- inventario:fin -->

## Cuerpos de éxito en OpenAPI
Hechos (ficha 08): cada ruta con cuerpo JSON tiene su schema de `backend/src/validation/responses.ts`, y las respuestas
reales de los tests se validan contra él con el lado del flag de cada respuesta ([README.md](README.md)).
