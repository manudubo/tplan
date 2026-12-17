# PostGIS para los lugares

Estado: **primer experimento implementado (2026-12-17), detrás de `PLACES_NEARBY_ENABLED` (apagado)**. Ficha previa: [../innovacion/postgis-pgvector.md](../innovacion/postgis-pgvector.md).

## Hoy
`destinations`, `hotels` y `activities` guardan `lat` y `lng` como `numeric(10,7)` con un `CHECK` de rango
(`backend/src/db/schema.ts`). La imagen `postgres:16-alpine` no trae PostGIS.

## Ficha
- **Hipótesis:** una columna `geography(Point, 4326)` con índice GiST, derivada de `lat`/`lng`, permite "cerca del
  hotel" y ordenar por distancia en la base.
- **Primer experimento:** base scratch con la imagen `postgis/postgis` de la misma mayor que prod, columna generada
  en `activities` sin tocar las actuales y la consulta "a menos de 1 km del hotel" sobre los viajes de seed.
- **Métrica:** el mismo resultado que el cálculo en el cliente en 10 viajes de seed; latencia p95 de la consulta.
- **Riesgo:** cambia la imagen de Postgres (más pesada, otra extensión que actualizar) y se cruza con el upgrade de
  la ficha 01: hacerlos en el mismo cambio de imagen o PostGIS después, nunca dos cambios de imagen seguidos.
  Afirmaciones sobre PostGIS sin revalidar (C-19).

## Implementado (2026-12-17)
Rama `ux5/upgrade`, en el mismo cambio de imagen que la ficha 01 (`postgis/postgis:18-3.7-alpine`), sin columna nueva:

- **Migración 0042** (`0042_postgis_places.sql`): define `tplan_postgis_apply()` y la llama. Sin PostGIS en la
  imagen (hoy, `postgres:16-alpine`) devuelve `unavailable` y no cambia nada; sin superusuario, `needs_superuser`
  (las migraciones corren como `travelmap`). Con la extensión, la crea en el esquema `postgis` y agrega un índice
  GiST de expresión `activities_geog_gist_idx` sobre `geography(st_setsrid(st_makepoint(lng, lat), 4326))`, parcial
  a coordenadas no nulas. Expresión en vez de columna generada: no hay dos fuentes de coordenadas y la tabla no
  cambia. `schema-drift.test.ts` trata ese índice como opcional.
- **Consulta** `placesNear` (`backend/src/db/queries/nearby.ts`): actividades del viaje a menos de X metros del hotel
  del destino, por distancia. Con PostGIS usa `st_dwithin`/`st_distance` sobre la esfera (`use_spheroid = false`) y
  la misma expresión del índice; sin PostGIS, haversine en SQL con el mismo radio terrestre. Distancias redondeadas
  al centímetro para ordenar (empates por id) y al metro al responder.
- **Endpoint** `GET /api/nearby/trips/:tripId/destinations/:destId?radius_m=&limit=` (1 a 50 000 m, default 1000;
  1 a 200, default 50), detrás de `PLACES_NEARBY_ENABLED` (default `false`: 404 igual a una ruta inexistente,
  antes de autenticar). Lectura con los permisos del viaje; 409 si el hotel no tiene coordenadas. En OpenAPI.
- **Métrica:** `nearby.test.ts` arma un viaje por cada parada del seed (`seed.ts`: hoteles y lugares, al menos 8) y
  compara con un cálculo de referencia en TypeScript en radios de 500 m a 50 km: misma lista y mismos metros. El test
  "PostGIS da lo mismo que haversine" y el `EXPLAIN` que muestra el índice se saltean sin PostGIS. Latencia p95: sin
  medir (necesita la imagen).

**Escrito, sin correr:** la rama PostGIS de la migración y de la consulta. Corren en el job `postgres18-backend`
(`REQUIRE_POSTGIS=1` hace fallar, no saltear). **Decisión del dueño:** prender `PLACES_NEARBY_ENABLED`. **Acción
manual:** el upgrade (`docs/security/upgrade-postgres-18-postgis.md`, paso 6 instala la extensión). No hay UI.
