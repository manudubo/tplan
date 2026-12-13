# Cola persistida del editor (FP-01, UX-12)

Estado al 2026-12-12: **hecho** (rama `wip/olaB-b1`). Antes este documento era el diseño "pospuesto"; ahora describe lo
que se construyó, las decisiones tomadas y lo que queda fuera.

## Qué hace

- Cada cambio del editor (`frontend/src/pages/trip-edit/`) sigue entrando a `SaveQueue` como antes, y además se guarda
  como un **intent serializable** en IndexedDB, en su propia base `tplan-editor-outbox` (store `entries`, índice
  `scope` = `<sub>|<tripId>`). Una cuenta nunca lee las entradas de otra. El cierre de sesión borra la base
  (`auth/clientState.ts`, junto con `travelmap-offline`).
- Al confirmarse la operación, la entrada se borra. Al descartarse por un error permanente, también, y queda en
  `issues` como hasta ahora.
- **Reapertura.** Al montar el editor, la cola se detiene (`hold`), se leen las entradas de ese viaje y el store las
  aplica sobre el viaje recién leído, así la pantalla ya muestra los cambios. Después se reencolan al frente
  (`enqueueStored`) y la cola se suelta. Un aviso dice "Recuperamos N cambios hechos en este dispositivo"; cuando
  llegan al servidor, el aviso se borra y se anuncia "Los cambios recuperados ya llegaron al servidor". El borrador de
  sesión (F2, `draft.ts`) se ofrece recién después.
- **Estado visible.** Pendientes y "guardado en este dispositivo" sin conexión (`editor.outbox.statusOffline`,
  `offlineStored`), reintentando y fallido con su botón de reintento (banners existentes, ahora con el conteo de lo que
  espera), y conflicto (`editor.outbox.conflictTitle`, `data-conflict="true"`, con Recargar). Si todo lo pendiente está
  en el dispositivo, salir de la página no pregunta.

## Piezas

| Archivo | Qué |
|---|---|
| `pages/trip-edit/outbox.ts` | Tipos `Intent` (13 clases: viaje, destino, día, hotel, lugar, mover, reordenar), `createOutbox` (escrituras en serie, nunca lanza), puerto IndexedDB y puerto en memoria para tests. |
| `pages/trip-edit/saveQueue.ts` | Diario (`setJournal`), `hold`/`release`, `enqueueStored`, `entryIds`, `addIssues`, 412 como conflicto (`isConflict`: 409 `stale_trip`, 412, 428). |
| `pages/trip-edit/store.ts` | Cada operación lleva su `entry`; `replayOutbox` aplica las entradas; `rebind` y `rebase` al confirmar. |
| `pages/trip-edit/status.ts`, `app.ts` | Textos y avisos; `connectOutbox` al montar y al cambiar de viaje. |

## Decisiones (tomadas por el agente, reversibles)

1. **Base propia** en vez de una versión 4 de `travelmap-offline`: evita choques de versión con la cola de la página de
   viaje y con los tests que fijan `DB_VERSION 3`. Borrar la base no rompe nada.
2. **Referencias que sobreviven a la recarga.** `c#id`, `d#id`, `a#id` para filas del servidor; `n:<Idempotency-Key>`
   para filas creadas en el dispositivo y aún sin confirmar. Al confirmarse una alta, `rebind` cambia `n:` por la
   referencia real en las entradas que esperan. La alta reenviada lleva la misma `Idempotency-Key` (FP-03), así que
   nunca duplica; si ya había llegado, la fila "gemela" se une a la existente. La alta de un lugar se reenvía aunque el
   lugar se haya quitado después (revisión ronda 3, punto 3): pudo haber llegado antes de que se cerrara la pestaña, y el
   borrado que espera detrás necesita el id y la versión que contesta la alta para su If-Match. Antes se salteaban los
   dos y el lugar quedaba en el servidor.
3. **If-Match se conserva.** Cada entrada guarda la versión con la que se armó. Al reenviar, la primera entrada de cada
   fila pone esa versión en la fila: si otra persona guardó en el medio, el servidor responde 409 (o 412) y se muestra
   el conflicto. Nunca se pisa en silencio. Para que los guardados seguidos del mismo dispositivo no choquen entre sí,
   cuando un guardado responde una versión nueva, las entradas siguientes de esa fila la toman (`rebase`). Reordenar
   usa `days.order_version`.
4. **Falla suave.** Modo privado (`SecurityError`), sin espacio (`QuotaExceededError`) o sin IndexedDB: el editor sigue,
   cada llamada resuelve, y el aviso dice que los cambios viven solo en esta pestaña (`storageOff`, `storageFull`).
5. **Fila que ya no existe** al reabrir: se lista en `issues`, no se reenvía.
6. **Falla al leer la cola** (ronda 3). `loadReport` dice si no se pudo leer (`failed`: sin IndexedDB, error de lectura)
   y cuántos registros eran ilegibles (`unreadable`; se borran para no avisar en cada apertura). Un solo aviso:
   `editor.outbox.loadFailed` o `editor.outbox.unreadable` como toast; si el aviso sin conexión o el de error ya está
   arriba, la frase va dentro de ese aviso y no hay toast (UX-14). Si el viaje no abre sin conexión
   (`pages/trip-edit.ts`, `loadEditor`) y el dispositivo guarda cambios de ese viaje, el toast lo dice
   (`editor.outbox.loadOffline`, con el número) y la vuelta a Mis viajes espera 6 s en vez de 1,5 s para poder leerlo.

## Fuera de alcance (siguen como antes, solo en memoria)

- Publicar o despublicar (`is_public`): es un cambio de visibilidad, no se repite solo después de una recarga.
- Traslados: llevan precio y datos de reserva; no se guardan en el dispositivo en este paso.
- Presupuesto: no es optimista (`budgetView.ts`).
- En esos casos el estado sigue siendo honesto: si hay pendientes que no están en el dispositivo, el aviso sigue
  diciendo "no cierres la pestaña" y salir de la página pregunta.

### Decisión de la ronda 3 (2026-12-13): traslados y publicar siguen fuera, con plan

Revisado contra el código. **No** se pasan a la cola persistida en este paso, por dos motivos que no son de tamaño de
texto sino de seguridad del reenvío:

1. **Publicar no se repite solo, por diseño.** Hacer público un viaje después de una recarga, horas más tarde y sin que
   la persona lo vea, es un cambio de visibilidad que no pidió en ese momento. Despublicar sí sería seguro de repetir,
   pero tener solo una de las dos mitades confunde ("¿por qué se despublicó y no se publicó?"). Queda en memoria y el
   aviso sigue diciendo "no cierres la pestaña". No hay plan de moverlo: es una decisión, no una deuda.
2. **Traslados: el alta no es idempotente.** `POST /api/trips/:tripId/transits` (`backend/src/routes/trips.ts`) no
   lee `Idempotency-Key`, a diferencia de destinos, días y lugares (FP-03). Reenviar un alta guardada cuya respuesta se
   perdió crearía el tramo dos veces. Además `TransitEditor` (`pages/trip-edit/transitEditor.ts`) lleva su propio
   estado pendiente (borradores, ediciones en espera del alta, timers por tramo) fuera de las entradas del store, así
   que el reenvío necesita su propio `replay`, no una línea más en `replayOutbox`. Y el intent guardaría la referencia
   de reserva y el precio (datos del dueño) en el dispositivo, algo que hoy solo pasa en memoria.

Plan concreto, en este orden (cada paso es un commit con su prueba):

1. Backend: el POST de traslados acepta `Idempotency-Key` con `readIdempotencyKey` y `respondIdempotent`, igual que
   el de destinos (aditivo, sin migración: la tabla `idempotency_keys` ya existe). Prueba en `transits.test.ts`: dos
   POST con la misma clave crean un tramo y responden lo mismo.
2. Frontend: `createTransit(tripId, body, { idempotencyKey })` y `TransitEditor.commit` manda `leg._key` como clave.
   Esto solo ya arregla el duplicado al reintentar un alta cuya respuesta se perdió, con o sin cola persistida.
3. Intents `transit.create` (`ref` `n:<clave>`, `fromRef`/`toRef` de destino, `idem`, `body`), `transit.patch`
   (`ref` `t#id`, `fields`, `version`) y `transit.delete`. `rebindIntent` cambia también `fromRef`/`toRef`;
   `versionRow` devuelve el `ref` del tramo; la fila de un destino borrado deja el tramo en `issues` como hoy.
4. `TransitEditor` usa `store.entry(...)` al encolar y gana `replay(entries)` para reponer los tramos en
   `trip.transits` antes de soltar la cola (`hold`/`release` ya existen).
5. Datos del dueño en el dispositivo: el intent guarda referencia y precio tal como se mandan; la base ya es por cuenta
   y se borra al cerrar sesión (`auth/clientState.ts`). El servidor descarta la referencia de un colaborador que
   no es dueño (`withoutReference`), así que el intent la omite en ese caso.
6. Pruebas: las de `trip-edit-outbox.test.ts` para el alta reenviada con la misma clave, el If-Match del PATCH y el
   conflicto; E2E de `editor-offline-outbox.spec.ts` con un tramo (escrito, sin correr hasta tener navegador).

## Pendiente

- E2E `tests/e2e/editor-offline-outbox.spec.ts`: **escrito, sin correr** (no hay navegador en el entorno donde se
  escribió).
- Capturas de UI pendientes (sin navegador): `trip-edit.html` con el aviso sin conexión, el de cambios recuperados y el
  de conflicto, y el aviso de reanudar del planificador con IA, a 390, 768, 1280 y 1920 de ancho, en claro y oscuro.

## Tests

- `frontend/tests/trip-edit-outbox.test.ts`: puerto y fallas de almacenamiento, reenvío con If-Match, altas encadenadas
  (día nuevo y lugar en ese día), conflicto, rebase, fila perdida, alta gemela, mover y reordenar, cola detenida,
  `is_public` no se guarda.
- `frontend/tests/trip-edit-outbox-ui.test.ts`: textos de estado, aviso de recuperados, sin conexión, modo privado,
  conflicto.
