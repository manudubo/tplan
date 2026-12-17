# API: OpenAPI y formato de errores

Auditoria 2026-12-12, `07-backend-api.md`, hallazgo BE-08 y Propuestas 2 y 3.

## El documento OpenAPI

`docs/api/openapi.json` es OpenAPI 3.1 y **se genera desde el codigo**. No se edita a mano.

- Las rutas estan en `backend/src/openapi/registry.ts`: metodo, ruta, parametros, cuerpo, **cuerpo de exito**
  (`response`) y codigos de error propios.
- El cuerpo de cada ruta es el mismo esquema zod con el que la ruta valida (`validation/*.ts`), convertido con
  `zod-to-json-schema`. No hay `@hono/zod-openapi`: las rutas no cambian.
- El cuerpo de cada exito es un esquema zod de `backend/src/validation/responses.ts` (ficha 08). Cada esquema
  exportado ahi que una operacion alcanza es un componente con nombre (`TripDetail`, `DestinationRow`, ...). Los
  objetos no dicen `additionalProperties`: un campo nuevo no rompe a un cliente estricto.
- `backend/src/openapi/document.ts` arma el documento y agrega lo comun: `Problem`, `ValidationProblem`, `If-Match`,
  `Idempotency-Key`, `ETag`, `Retry-After` y los errores que comparten todas las rutas (auth, rate limit, ids).

Regenerar despues de cambiar una ruta o un esquema:

```
npm run openapi --workspace=backend
```

y commitear `docs/api/openapi.json` junto con el cambio. El documento de despues de la fase C de BE-08 (sin el lado
viejo de `API_STATUS_V2`) se puede ver sin publicarlo con
`npm run openapi --workspace=backend -- --phase c --out /tmp/fase-c.json`; `backend/src/openapi/phase-c.test.ts` lo
mantiene valido ([fase-c-inventario.md](fase-c-inventario.md)). `backend/src/openapi/openapi.test.ts` falla cuando:

- el archivo commiteado no es lo que genera el codigo;
- una ruta montada en la app no esta en el registro ni en `EXCLUDED` (o el registro nombra una ruta que no existe);
- la politica `If-Match` del registro no coincide con `contracts/api-preconditions.json`;
- hay un `$ref` roto o una forma de JSON Schema que no es 2020-12.

`backend/src/openapi/response-coverage.test.ts` falla cuando una ruta no declara el cuerpo de sus exitos JSON o no tiene
errores propios, y el mensaje dice que linea agregar.

Una ruta nueva se agrega a `ROUTES` con:

- `response`: el cuerpo de sus exitos, por ejemplo `R.envelope(R.TripRow)`, `R.envelope(z.array(R.DayRow))`,
  `R.MessageResponse` (`{ success, message }`), `R.AckResponse` (`{ success }`) o `R.pagedEnvelope(...)`. Si la forma
  es nueva, el esquema va en `validation/responses.ts`. Un exito con otro cuerpo lo dice con `body` en `ok`.
- `problems`: los codigos propios por status (los comunes los agrega el generador).
- si algo depende de `API_STATUS_V2`: `statusV2: 'off' | 'on'` en el exito y `problemsV2` en los errores.

Si no es parte de la API publica va a `EXCLUDED` con el motivo (hoy: las sondas de salud, `/internal/signup-gate` y
el propio documento).

### Las respuestas reales se validan contra el documento

`call` (`backend/src/test-utils/app.ts`) y el arnes adversarial (`backend/tests/adversarial/harness.ts`) pasan cada
respuesta de cada test de rutas por `backend/src/test-utils/response-contract.ts`:

- un exito con un status que el registro no lista para esa ruta, o del lado equivocado de `API_STATUS_V2`, falla;
- su cuerpo JSON se valida con el esquema zod, **estricto y en profundidad**: un campo que el esquema no nombra, o uno
  que falta, falla el test que lo recibio, con la ruta del campo y el archivo a cambiar;
- un error cuyo `code` no esta documentado para esa ruta y ese status (o solo del otro lado del flag) falla y dice
  que agregar a `problems`.

`backend/src/routes/openapi-responses.test.ts` recorre las rutas principales (viaje completo con hotel, tramo, idea y
gasto; vista de un editor; listas paginadas) con el flag apagado y prendido y comprueba que la validacion corrio.

Ademas `tsc` ata los esquemas al codigo (`validation/responses.ts`, al final): una columna nueva en una tabla sin su
campo en el esquema de fila, o un cambio en los tipos de resultado de geocode, sugerencias, noticias, el agente o el
export, no compila.

Con `ENVIRONMENT=development` el backend sirve el documento, armado en el momento, en `GET /api/openapi.json`. En
cualquier otro entorno esa ruta responde el mismo 404 que una ruta inexistente.

Cuerpos de exito: hechos (ficha 08), las 89 operaciones con cuerpo JSON de las 93 (las otras 4 responden un iCalendar, una imagen o 204). Formas reales que el documento describe tal cual
y que un cambio de contrato podria ordenar despues: `expires_at` de las transferencias es texto de Postgres
(`2026-12-31 14:43:12.902063+00`), no ISO; los horarios de los tramos son hora local sin zona; las coordenadas son
texto decimal. Quedan para despues los tipos del frontend con `openapi-typescript` (no hay cliente generado hoy) y
correr `schemathesis` (`scripts/verify/local-verify.sh fuzz`), que ahora tambien valida los cuerpos de exito.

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
