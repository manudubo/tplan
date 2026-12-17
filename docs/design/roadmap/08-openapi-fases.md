# OpenAPI: fases pendientes (BE-08 fase C y cuerpos de éxito)

Estado: **cuerpos de éxito hechos (89 de 89); fase C preparada y con plazo decidido**, sin borrar nada: borrar la
mitad vieja espera a que el dueño prenda `API_STATUS_V2` en producción y se cumpla el plazo. Contexto: [../../api/README.md](../../api/README.md) y
[../../api/status-codes-transition.md](../../api/status-codes-transition.md).

## Pendiente
1. **Fase C:** borrar la mitad vieja de `API_STATUS_V2` cuando se cumpla el plazo de abajo. Acción del dueño:
   prender el flag en producción; el commit de la fase C va después del plazo.
2. ~~**Cuerpos de éxito:** hoy cada 2xx se documenta como el sobre genérico `{ success: true, data }`.~~ Hecho.

## Plazo de API_STATUS_V2 prendido antes de la fase C (decidido 2026-12-17)
**30 días corridos** con `API_STATUS_V2=true` en producción, contados desde el redeploy que lo prende, y en los
**últimos 14** ningún reporte nuevo en `client_errors` de un 409 o 412 (`stale_trip`, `ordering_mismatch`) ni de un
400/422 `invalid_order` que venga de un bundle viejo. Apagar el flag (rollback) vuelve el reloj a cero.

Motivo: una PWA instalada toma el bundle nuevo la próxima vez que se abre; 30 días cubren a quien abre la app una vez
por mes y dan unas cuatro veces la ventana habitual de actualización del service worker (una semana). Es reversible:
hasta el commit de la fase C el flag se apaga con una variable y un reinicio, y ese commit se revierte con `git revert`.

Sirve en los dos casos: el documento y la validación de los tests describen hoy los dos lados del flag (cada respuesta
de un solo lado lo dice, también en `x-api-status-v2`), y el documento de la fase C ya se genera y se prueba
(`buildOpenApiDocument(ROUTES, { phase: 'c' })`, `backend/src/openapi/phase-c.test.ts`). Si el flag nunca se prende,
nada cambia; si se cumple el plazo, la fase C es mecánica: cambiar el valor por defecto de `phase` y seguir el
inventario.

## Ficha
- **Hipótesis:** con el inventario exacto de la compatibilidad, la fase C es un commit mecánico y revisable, y
  nada nuevo se suma a la mitad vieja sin que un test lo note.
- **Primer experimento:** hecho: [../../api/fase-c-inventario.md](../../api/fase-c-inventario.md) lista cada archivo
  con código de las dos fases y `backend/src/http/status-v2-inventory.test.ts` falla si el código y la lista se
  separan.
- **Cuerpos de éxito, siguiente paso:** un esquema zod de respuesta por ruta en `backend/src/openapi/registry.ts`,
  empezando por `GET /trips` y `GET /trips/:id`, y un test que valide las respuestas de los tests de ruta contra él.
- **Métrica:** fase C: el inventario queda vacío y la suite pasa con el flag borrado. Éxitos: operaciones con
  esquema propio sobre las que responden JSON: **89 de 89** (93 rutas; las otras 4 responden iCalendar, imagen o 204).
- **Riesgo:** fase C antes de que las PWA instaladas tomen el bundle nuevo rompe clientes viejos (por eso la fase A
  acepta los dos status). Los esquemas de éxito pueden mentir si no se validan contra respuestas reales.

## Implementado
- Inventario y test (arriba). No se borró compatibilidad.
- **Cuerpos de éxito:** `backend/src/validation/responses.ts` tiene un schema zod por respuesta, atado por tipo a las
  tablas drizzle y a las interfaces de las rutas (`tsc` falla si se separan); cada ruta del registro lo nombra en
  `response` y el documento lo publica como componente, sin `additionalProperties` (los clientes toleran campos
  nuevos). Cada ruta declara sus errores problem+json con el lado del flag.
- **Test de completitud:** `backend/src/openapi/response-coverage.test.ts` falla si una ruta nueva no trae
  `response` o sus `problems`, y el mensaje dice qué escribir y dónde.
- **Respuestas reales:** `call()` y el harness adversarial pasan cada respuesta por
  `backend/src/test-utils/response-contract.ts` (status documentado, lado del flag, cuerpo con parse estricto y
  profundo, código de problema documentado); `backend/src/routes/openapi-responses.test.ts` recorre las rutas
  principales con el flag apagado y prendido.
- **Fase C preparada:** `buildOpenApiDocument(ROUTES, { phase: 'c' })` y
  `npm run openapi --workspace=backend -- --phase c --out <archivo>`; `phase-c.test.ts` prueba que es exactamente el
  lado `on`, sin rastro del flag y con las mismas operaciones. El documento publicado no cambió de fase.
- No hay cliente generado del documento (frontend ni `tools/mcp-tplan`): nada que regenerar.
