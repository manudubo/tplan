# PostGIS para los lugares

Estado: **solo ficha**. Ficha previa: [../innovacion/postgis-pgvector.md](../innovacion/postgis-pgvector.md).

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

## Implementado
Nada: necesita otra imagen y una migración. Decisión del dueño junto con la ficha 01.
