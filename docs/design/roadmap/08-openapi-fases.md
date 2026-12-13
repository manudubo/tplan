# OpenAPI: fases pendientes (BE-08 fase C y cuerpos de éxito)

Estado: **plan e inventario con test**, sin borrar nada. Contexto: [../../api/README.md](../../api/README.md) y
[../../api/status-codes-transition.md](../../api/status-codes-transition.md).

## Pendiente
1. **Fase C:** borrar la mitad vieja de `API_STATUS_V2` cuando lleve prendido el plazo que elija el dueño.
2. **Cuerpos de éxito:** hoy cada 2xx se documenta como el sobre genérico `{ success: true, data }`.

## Ficha
- **Hipótesis:** con el inventario exacto de la compatibilidad, la fase C es un commit mecánico y revisable, y
  nada nuevo se suma a la mitad vieja sin que un test lo note.
- **Primer experimento:** hecho: [../../api/fase-c-inventario.md](../../api/fase-c-inventario.md) lista cada archivo
  con código de las dos fases y `backend/src/http/status-v2-inventory.test.ts` falla si el código y la lista se
  separan.
- **Cuerpos de éxito, siguiente paso:** un esquema zod de respuesta por ruta en `backend/src/openapi/registry.ts`,
  empezando por `GET /trips` y `GET /trips/:id`, y un test que valide las respuestas de los tests de ruta contra él.
- **Métrica:** fase C: el inventario queda vacío y la suite pasa con el flag borrado. Éxitos: operaciones con
  esquema propio sobre el total (hoy 0).
- **Riesgo:** fase C antes de que las PWA instaladas tomen el bundle nuevo rompe clientes viejos (por eso la fase A
  acepta los dos status). Los esquemas de éxito pueden mentir si no se validan contra respuestas reales.

## Implementado
Inventario y test (arriba). No se borró compatibilidad.
