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
