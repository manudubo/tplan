# Event sourcing liviano del itinerario

Estado: **solo ficha**.
Origen: anexo 13 X-BE-3 (y su uso en X-DB-3 local-first).

## Ficha
- **Hipótesis:** registrar cada cambio de viaje como evento (`activity_moved`, `day_relabeled`, ...) en la misma
  transacción que la escritura permite deshacer en un clic todo lo que hizo un agente, auditar quién cambió qué y
  reproducir estados para evals, sin cambiar el modelo actual (las tablas siguen siendo el estado).
- **Primer experimento:** tabla `trip_events (trip_id, seq, actor, kind, payload, created_at)` en una base
  scratch, escrita desde dos rutas (mover actividad y renombrar día) en la misma transacción; un "deshacer el run X"
  que aplica las compensaciones en orden inverso.
- **Métrica:** restaura el estado exacto (comparación de `GET` antes y después) en el 100 % de 50 secuencias
  aleatorias; filas por viaje por semana.
- **Riesgo:** crecimiento de la tabla (snapshots y retención); eventos que no se escriben en alguna ruta nueva
  (un test que recorra todas las rutas de escritura); payloads con notas privadas (mismo control de acceso que el viaje).
- **Dependencias:** escrituras en transacción en todas las rutas (el anexo 08 señala ramas sin transacción);
  `version` por fila ya existe (`backend/src/db/schema.ts`, migración 0028) y sirve de control de concurrencia.
  Base de `local-first.md`.
