# API: OpenAPI y formato de errores

Auditoria 2026-12-12, `07-backend-api.md`, hallazgo BE-08 y Propuestas 2 y 3.

## El documento OpenAPI

`docs/api/openapi.json` es OpenAPI 3.1 y **se genera desde el codigo**. No se edita a mano.

- Las rutas estan en `backend/src/openapi/registry.ts`: metodo, ruta, parametros, cuerpo y codigos de error propios.
- El cuerpo de cada ruta es el mismo esquema zod con el que la ruta valida (`validation/*.ts`), convertido con
  `zod-to-json-schema`. No hay `@hono/zod-openapi`: las rutas no cambian.
- `backend/src/openapi/document.ts` arma el documento y agrega lo comun: `Problem`, `ValidationProblem`, `If-Match`,
  `Idempotency-Key`, `ETag`, `Retry-After` y los errores que comparten todas las rutas (auth, rate limit, ids).

Regenerar despues de cambiar una ruta o un esquema:

```
npm run openapi --workspace=backend
```

y commitear `docs/api/openapi.json` junto con el cambio. `backend/src/openapi/openapi.test.ts` falla cuando:

- el archivo commiteado no es lo que genera el codigo;
- una ruta montada en la app no esta en el registro ni en `EXCLUDED` (o el registro nombra una ruta que no existe);
- la politica `If-Match` del registro no coincide con `contracts/api-preconditions.json`;
- hay un `$ref` roto o una forma de JSON Schema que no es 2020-12.

Una ruta nueva se agrega a `ROUTES`. Si no es parte de la API publica va a `EXCLUDED` con el motivo (hoy: las sondas
de salud, `/internal/signup-gate` y el propio documento).

Con `ENVIRONMENT=development` el backend sirve el documento, armado en el momento, en `GET /api/openapi.json`. En
cualquier otro entorno esa ruta responde el mismo 404 que una ruta inexistente.

Pendiente: el `data` de las respuestas exitosas se documenta como un sobre generico `{ success: true, data }`; falta
describir cada uno. Tambien quedan para despues los tipos del frontend con `openapi-typescript` y las pruebas de
contrato con `schemathesis`.

## Formato de errores (RFC 9457, fase 0)

Toda respuesta de error de `/api` sale de `backend/src/http/problem.ts` con
`Content-Type: application/problem+json`:

```json
{
  "type": "tag:manudubo.github.io,2026:tplan/problems/stale-trip",
  "title": "Stale trip",
  "status": 409,
  "detail": "Someone else changed this trip. Reload to see their changes.",
  "instance": "/api/trips/12/destinations/3",
  "code": "stale_trip",
  "success": false,
  "error": "Someone else changed this trip. Reload to see their changes."
}
```

- `type`: el `code` con guiones, como URI `tag:` (RFC 4151). Es un identificador, no un enlace.
- `title`: fijo por tipo, el codigo en palabras.
- `status`: el mismo que el status HTTP. Los status no cambiaron respecto de antes de la fase 0.
- `detail`: la frase en ingles si la habia, si no el titulo.
- `instance`: solo donde nombra la fila del problema (`stale_trip`, `precondition_required` y los conflictos de
  `Idempotency-Key`). Un 404 no lo lleva, para que un viaje ajeno y uno inexistente respondan igual (SEC-22) y para no
  repetir un token de la ruta (feed de calendario).
- Campos legados que el frontend lee hoy: `code`, `success: false` y `error` (el codigo o la frase de antes).
- Extensiones: todo 422 lleva `issues` (`[]` si no hay); todo 429 lleva `retryAfter`, igual al header `Retry-After`;
  algunas rutas agregan las suyas (`reason`, `sent_to`, `limit`, `role`, `max_bytes`).

Los codigos de cada ruta estan en `docs/api/openapi.json`, en la descripcion de cada respuesta.

Quedan fuera del formato, a proposito: `GET /`, `/api/health` y `/api/health/ready` (sondas) y `/internal/signup-gate`
(solo lo consulta el proxy; su 429 es texto).

Las pruebas que sostienen el formato:

- `backend/src/test-utils/app.ts` y `backend/tests/adversarial/harness.ts` revisan cada error de cada test de rutas.
- `backend/src/http/problem-guard.test.ts` falla si una ruta vuelve a armar un error a mano.
- `contracts/api-problems.json` tiene casos que corren contra el backend real
  (`backend/src/http/error-contract.test.ts`) y contra el cliente del frontend
  (`frontend/tests/api-problems-contract.test.ts`).
- Los fakes de e2e (`tests/e2e`) modelan solo los campos legados; `tests/e2e/contract-api.spec.ts` exige el formato
  completo al backend real.

## Fases pendientes

Los cambios de status de BE-08 (puntos 4 a 9) estan decididos y listos detras del flag `API_STATUS_V2`, apagado
por defecto; `Location` en los 201 ya va prendido. Decisiones, fases y orden de despliegue (accion manual del
dueno): [status-codes-transition.md](status-codes-transition.md).

- **Fase 1:** el frontend lee `code` y `type` en lugar de `error`, y el cliente HTTP manda
  `Accept: application/problem+json`.
- **Fase 2:** se sacan `success` y `error` de los errores. (`stale_trip` como 412 ya esta listo detras de
  `API_STATUS_V2`, con el mismo `code`: ver status-codes-transition.md, punto 7.)
- Los errores de zod pasan a la extension `errors: [{ pointer: "/name", detail }]` (JSON Pointer), conviviendo con
  `issues` hasta que el frontend deje de leerlo.

## If-Match en los DELETE de contenido y clientes viejos (SV-02, revision ronda 3)

Desde SV-02 (3b16029) borrar un destino, dia, lugar, traslado u hotel exige `If-Match` a un editor y al dueno de un
viaje compartido (428 `precondition_required` sin el); el dueno de un viaje sin editores sigue pudiendo borrar sin el.
Una version vieja es 409 `stale_trip` (412 con `API_STATUS_V2`); una fila que ya no esta es el 404 de la ruta (el
hotel: 200, como sin hotel).

Decision (revision ronda 3, punto 3): el servidor no se afloja. Por que alcanza:

- **Frontend actual.** Todo borrado del editor lleva la version: las filas del servidor la traen en el GET, las creadas
  en la pagina la toman de la respuesta de su alta (el borrado espera detras de la alta en la cola y lee la version al
  salir), y la cola guardada en el dispositivo se reenvia sobre el viaje recien leido o detras de su alta reenviada con
  la misma `Idempotency-Key`. El editor no borra dias. Tests: `frontend/tests/row-versions.test.ts` (filas recien
  creadas) y `frontend/tests/trip-edit-outbox.test.ts` (alta y borrado guardados).
- **Builds viejos.** El frontend empezo a mandar la version en el mismo commit que el servidor la exige, y la cola
  guardada (FP-01) es posterior: no hay build con cola que borre sin version, y una cola vieja la reenvia el build nuevo.
  El orden de despliegue de siempre (frontend y backend juntos, `deploy.sh` en el servidor) mas el service worker
  (navegacion primero a la red con 3 s de espera, `skipWaiting` y `clients.claim`; en el self-hosted Caddy revalida el html y `sw.js` en
  cada carga) hacen que la proxima carga con conexion ya traiga el build nuevo.
- **Lo que queda.** Una pestana abierta desde antes del despliegue, o una carga que cayo a la copia guardada, puede
  mandar un borrado sin version. Si la persona es editora (o el viaje es compartido) recibe 428, que esos builds ya
  muestran como "Alguien más cambió este viaje. Recargá para ver sus cambios." (permanente, listado, la fila no se
  borra). Al recargar toma el build nuevo. No se pierde ni se borra nada de mas, asi que no hace falta un flag ni una
  ventana de gracia.
