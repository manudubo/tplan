# PostGIS y pgvector

Estado: **PostGIS: primer experimento implementado (2026-12-17), ver [ficha 07](../roadmap/07-postgis-lugares.md);
pgvector: solo ficha**. Las dos son extensiones que la imagen actual (`postgres:16-alpine`,
`deploy/selfhost/docker-compose.prod.yml`) no trae: probarlas cambia la imagen, por eso no hay prueba local.
Origen: anexo 08 (Innovación, PostGIS), anexo 13 X-DB-1 (pgvector). Citas: README, C-13, C-19.

## PostGIS
- **Hipótesis:** guardar los lugares como `geography(Point, 4326)` con índice GiST habilita "cerca del hotel",
  ordenar por distancia en la base y derivar la zona horaria de un punto, sin cálculo en el cliente.
- **Primer experimento:** base scratch con la extensión; columna `geog` calculada desde `lat`/`lng` de
  `activities` (sin borrar las columnas actuales) y una consulta "a menos de 1 km del hotel" sobre los viajes de seed.
- **Métrica:** misma lista que el cálculo actual en el cliente para 10 viajes de seed; latencia de la consulta.
- **Riesgo:** imagen más pesada y otra extensión que actualizar; dos fuentes de coordenadas mientras convivan.
- **Dependencias:** cambio de imagen de Postgres (decisión de infraestructura del dueño); migración numerada.
  Ninguna de estas afirmaciones sobre PostGIS la revalidé contra su documentación (C-19).
- **Implementado (2026-12-17):** sin columna `geog`; un índice GiST de expresión sobre `lat`/`lng` (migración 0042,
  no-op sin la extensión) y la consulta "cerca del hotel" con fallback haversine, detrás de
  `PLACES_NEARBY_ENABLED`. Imagen `postgis/postgis:18-3.7-alpine` (Docker Hub, 2026-12-17). Zona horaria de un punto
  y pgvector: no (pgvector sigue pendiente; no revisé si esa imagen lo trae).

## pgvector
- **Hipótesis:** embeddings por actividad permiten "algo como el museo que me gustó en Kioto" mejor que la
  búsqueda por texto.
- **Primer experimento:** tabla `activity_embeddings (activity_id, model, embedding vector(384))` con índice HNSW
  en una base scratch; embeddings de los viajes de seed; recall@5 de "actividades similares" contra texto.
- **Métrica:** recall@5 frente a la búsqueda por texto en un set etiquetado a mano de 20 consultas.
- **Riesgo:** privacidad (nada de notas privadas en los embeddings); toda búsqueda filtrada por `user_id` o por
  viajes accesibles (ver `rls.md`); costo de calcular embeddings (en el cliente sería una dependencia nueva).
- **Dependencias:** pgvector soporta índices HNSW y los indexa hasta 2.000 dimensiones, así que 384 entra
  (C-13, confirmado); cambio de imagen; memoria explícita (AI-12) para decidir qué se embebe.
