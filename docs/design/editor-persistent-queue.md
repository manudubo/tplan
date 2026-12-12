# Cola persistida del editor (FP-01, UX-12): diseño pendiente

Estado al 2026-12-12: **pospuesto**. Este documento deja el diseño listo para hacerlo en un cambio propio.

## Qué hay hoy

- El editor (`frontend/src/pages/trip-edit/`) encola cada cambio en `SaveQueue`, en memoria. Cada operación es un
  cierre (`run: async () => ...`) que lee el estado vivo del store y resuelve ids temporales con `liveId`.
- Sin conexión, la cola espera y reintenta al volver. Mientras la pestaña viva, nada se pierde. El aviso
  `editor.banner.offlineDetail` dice la verdad ("no cierres la pestaña todavía") y `app.ts` ya pregunta en
  `beforeunload` si hay cambios sin guardar.
- Lo que se pierde: si el sistema descarta la pestaña en segundo plano (frecuente en móviles) o la persona la cierra
  igual, los cambios pendientes desaparecen.
- La página de viaje usa otra cola, `modules/changeQueue`, persistida en IndexedDB, con `Idempotency-Key` en las altas.

## Ya resuelto y que esto necesita

- FP-03 (commit 57b846f): las altas de destino, día y lugar llevan una `Idempotency-Key` creada al encolar, y el
  backend la honra en las tres rutas. Repetir una alta después de reabrir ya no duplica filas.
- COLLAB-02: los PATCH y DELETE llevan `If-Match`. Una operación vieja reenviada después de horas responde
  409 `stale_trip` en vez de pisar el cambio de otra persona.

## Diseño propuesto

1. **Operaciones como datos.** Cada `QueueOp` del store suma un `intent` serializable:
   `{ kind: 'activity.create', tripId, destRef, dayRef, body, key }`, `{ kind: 'activity.update', ref, patch, version }`,
   etc. Las referencias son el `_key` local de la fila, no el id del servidor.
2. **Diario en IndexedDB.** Al encolar, el intent se escribe en un store `editor-outbox` por viaje y por usuario (la
   misma base que `changeQueue`, otra tabla). Al confirmarse la operación se borra; al descartarse por un error
   permanente se borra y queda en `issues`.
3. **Mapa de ids.** Cuando una alta responde, se guarda `{ _key -> id del servidor }` en el diario, para que una
   operación posterior reabierta sepa a qué fila apunta.
4. **Reapertura.** Al montar el editor, si el diario de ese viaje tiene entradas, el store aplica los intents sobre el
   viaje recién leído (para mostrar los cambios) y los vuelve a encolar en orden. El aviso pasa a "Guardado en este
   dispositivo · se sincroniza al volver la conexión" solo cuando esto exista.
5. **Fuera de alcance del primer paso.** Reordenar (sin versión del orden del día, ver G) y el presupuesto, que hoy no
   es optimista (`budgetView.ts`). Ambos siguen como ahora.

## Por qué se pospuso

Es un cambio grande (esfuerzo L en la auditoría): convierte en datos cada una de las operaciones del store (destinos,
días, hotel, lugares, traslados, viaje), toca el camino más usado de la app y necesita pruebas de reapertura con
ids temporales encadenados (día nuevo, después un lugar en ese día). La parte que evita daños al reenviar (FP-03) ya
está hecha, así que el riesgo que queda es la pérdida al descartar la pestaña, que el aviso actual explica.
