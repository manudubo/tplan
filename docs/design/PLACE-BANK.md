# Banco de lugares (ideas sin día)

Rediseño de la auditoría 2026-12-12 (README, "Rediseño propuesto"; UX-03; ficha 10 del roadmap, paso 4): destino y fechas,
después **ideas sin día**, después pasarlas a los días con UI optimista, optimizar, revisar y compartir. Este documento
cubre el banco. Interruptor: `VITE_FEATURE_PLACE_BANK`, **apagado por defecto** (`modules/placeBankFlag.ts`).

## 1. Modelo actual

- `activities.day_id` es `NOT NULL` con FK a `days` (`backend/src/db/schema.ts`). Un lugar no puede existir sin día.
- Un día cuelga de un destino (`days.destination_id`) y el destino del viaje. No hay ninguna tabla de lugares por viaje.
- Las rutas (`backend/src/routes/trips.ts`) resuelven la cadena viaje, destino, día y lugar con un rol
  (`db/queries/ownership.ts`, `access.ts`): `read` para todos los miembros, `edit_content` para dueño y editor.
- Las escrituras de filas que editan dos personas piden `If-Match` (`routes/preconditions.ts`, 428 sin él si hay editor,
  409 `stale_trip` si la versión no coincide). Las altas aceptan `Idempotency-Key` (`routes/idempotency.ts`). Las cuotas
  por viaje (`db/queries/trip-quotas.ts`, SV-03) se cuentan bajo el lock de escritura del viaje.
- El editor (`frontend/src/pages/trip-edit/store.ts`) aplica cada cambio en memoria al instante y lo encola
  (`saveQueue.ts`). Cada cambio se guarda antes como "intención" en la outbox de IndexedDB (`outbox.ts`): refs que
  sobreviven a una recarga (`c#`, `d#`, `a#` o `n:<Idempotency-Key>`), la versión vista (se reenvía como `If-Match`) y la
  `Idempotency-Key` de las altas. Al abrir el viaje se reaplican y se reenvían en orden (`replayOutbox`).
- Los contratos (`contracts/api-preconditions.json`) se corren contra el backend real y contra el fake de E2E
  (`tests/e2e/fixtures/mockTripStore.ts`, QA-01).

## 2. Opciones

| Opción | Qué es | A favor | En contra |
|---|---|---|---|
| A. `activities.day_id` nulo + `trip_id` | Un lugar sin día es una actividad sin día | Mover al día es un `UPDATE` | Toca todas las lecturas que suponen un día: árbol del viaje, cuotas, export, feed de calendario, página pública, impresión, agente, contador del panel. Riesgo alto de romper vistas |
| B. Tabla propia `bank_places` por viaje | Una fila por idea, con los mismos campos que un lugar | Nada de lo existente la ve; versión, cuota y CHECKs propios | Pasar a un día crea una actividad y borra la idea: hace falta una ruta atómica |
| C. Solo en el dispositivo | Las ideas en IndexedDB | Sin backend | No se comparte con el editor ni entre dispositivos; se pierde al cerrar sesión |

## 3. Decisión

**B**, con la migración `0039_place_bank` (aditiva: una imagen vieja del backend no la lee, la vuelta atrás es desplegar
la imagen anterior).

- Tabla `bank_places`: `id`, `version`, `trip_id` (FK con `ON DELETE CASCADE`), `name varchar(255)`, `lat`, `lng`,
  `notes` (5000), `maps_url` (2048), `created_at`. CHECKs de coordenadas y de largo de texto como 0036. Cuota: **200 ideas
  por viaje** (`TRIP_QUOTAS.bank_places`), 422 `trip_quota_exceeded`.
- `GET /trips/:id` trae `bank` (orden de alta) para todos los miembros. La página pública, el feed de calendario, la
  impresión y el panel no lo leen: el banco es planificación privada del viaje.
- Rutas nuevas: `GET /trips/:id/bank`, `POST /trips/:id/bank` (alta, `Idempotency-Key`, cuota), `DELETE
  /trips/:id/bank/:bankId` (`If-Match` requerido como un lugar) y `POST /trips/:id/bank/:bankId/schedule` con
  `{ day_id, index? }`: en una transacción, bajo el lock del viaje, borra la idea en su versión y crea la actividad en ese
  día (cuota de actividades), con `If-Match` requerido y `Idempotency-Key`, para que la outbox pueda reenviarla y recibir
  la primera respuesta si se perdió. El visor recibe 403 `insufficient_role`; un extraño, 404.
- "Descargar mis datos" sube a la versión 6 y lleva `bank` por viaje. Borrar la cuenta borra sus viajes y con ellos el
  banco (cascada); una idea no guarda autor, así que la baja de un colaborador no deja nada suyo.
- En el editor el banco es parte del viaje (`trip.bank`) y usa la misma cola y outbox: intenciones `bank.create`,
  `bank.delete` y `bank.schedule`, refs `b#<id>` o `n:<clave>`.

**Ronda 5** (migración `0043_bank_city`, aditiva como 0039):

- `bank_places.destination_id` (nullable, FK a `destinations` con `ON DELETE SET NULL`, índice). Null = idea de todo el
  viaje; si se borra la ciudad, sus ideas pasan a ser de todo el viaje en vez de perderse. `POST /bank` y el `PATCH`
  aceptan `destination_id`; una ciudad de otro viaje es 422 `validation_error` (issue `stop_not_in_trip`), verificado
  bajo el lock del viaje.
- `PATCH /trips/:id/bank/:bankId` (nombre, notas, coordenadas, link, ciudad), `If-Match` requerido, devuelve la idea y
  su `ETag`. Visor 403, extraño 404, versión vieja 409.
- `POST /trips/:id/destinations/:destId/days/:dayId/activities/:actId/to-bank`: el espejo de `schedule`. En una
  transacción, bajo el lock, borra el lugar en su versión (`If-Match` requerido) y crea la idea (cuota de 200, de la
  ciudad del lugar); `Idempotency-Key` para que la outbox la reenvíe y reciba la primera respuesta. Lo que solo tiene un
  lugar de un día (hora, orden, opcional, genérico, autor) no pasa al banco. Responde 200 con la idea.
- "Descargar mis datos" sube a la versión 7: cada idea lleva `stop` (índice de su ciudad en `destinations`, o null),
  como `from_stop` de un tramo.
- Intenciones nuevas en la outbox: `bank.patch` (con `destRef` si cambia la ciudad) y `act.toBank` (`ref` del lugar,
  `ideaRef` = `n:<clave>` de la idea que nace); `bank.create` guarda `destRef`. El id de la ciudad se resuelve al enviar,
  así una ciudad recién creada sin conexión también sirve.

## 4. Interacción

En la vista de una ciudad, delante de los días, un botón **"Ideas (n)"** (`aria-pressed`) muestra el banco en el panel
del día. Si el viaje todavía no tiene lugares en ningún día, la ciudad abre en el banco: lo primero es juntar ideas.

- **Agregar:** con el banco a la vista, el buscador de lugares, el link de Maps, el pin en el mapa y el "Agregar" de
  "Populares en X" guardan en el banco (el rótulo del buscador lo dice: "Agregar a ideas").
- **Pasar a un día (puntero, teclado y lector):** cada idea tiene **"Pasar a un día..."**, que abre un grupo de botones
  con los días de la ciudad (con el nombre de su pestaña). Un toque o Enter la pasa; Escape cierra el grupo y
  devuelve el foco; después de pasarla el foco va a la idea siguiente (o al buscador si no quedan). Se anuncia "X pasó al Día 2" en la región viva. Es la alternativa a arrastrar que pide WCAG 2.2
  (2.5.7): todo se hace sin arrastre.
- **Repartir:** "Repartir en los días" reparte todas las ideas de la ciudad entre sus días, por cercanía (un recorrido de
  vecino más cercano cortado en tramos) y equilibrando cuántos lugares queda por día. Cada idea viaja como un
  `bank.schedule` propio, así que se guarda igual sin conexión.
- **Quitar:** "Quitar" en cada idea; si la idea no llegó al servidor, su alta se saca de la cola y no se envía nada.
- **Visor:** ve el banco y no ve los botones: `ui/readOnly.ts` oculta las acciones como en el resto del editor; solo
  "Ideas (n)" queda usable (`data-allow-readonly`).
- **Varias ciudades (ronda 5):** una idea es de una ciudad o de todo el viaje. Cada ciudad muestra las suyas y las de
  todo el viaje (el contador de "Ideas (n)" también), y "Repartir" reparte esas. Con dos o más ciudades, una idea nueva
  queda en la ciudad abierta, la lista dice "Para Kioto" debajo del nombre y el formulario de edición tiene "Ciudad"
  ("Todo el viaje (se ve en cada ciudad)" o una ciudad). Con una sola ciudad no aparece nada de esto y el alta manda el
  mismo cuerpo que antes. Si una idea pasa a otra ciudad sale de la lista y el foco va a la siguiente.
- **Arrastrar (ronda 5, puntero y táctil):** cada idea tiene un asa ("Arrastrar X a un día") que se arrastra hasta la
  pestaña de un día o hasta un día de una lista "Pasar a un día..." abierta. Es el gesto de `ui/sortable.ts`
  (`ui/dragToTarget.ts`): captura del puntero, `elementFromPoint`, la pestaña marcada con `is-drop-target`, scroll al
  borde de la pantalla, Escape o `pointercancel` lo devuelven. La idea queda atenuada en su lugar y un fantasma con su
  nombre sigue al puntero (solo `transform`; aparece con `--jp-dur-press` y solo con
  `prefers-reduced-motion: no-preference`). El asa tiene `touch-action: none`, 44 px y no es parada de tabulación: un
  toque sin recorrido abre "Pasar a un día...", que sigue siendo el camino de teclado y lector (2.5.7). Una pista visible
  lo dice. El visor no ve asa ni pista.
- **Deshacer "Repartir" (ronda 5):** el reparto se ve al instante y abre una sola ventana de deshacer ("Se repartieron
  15 lugares"). Los días se crean enseguida; los `bank.schedule` esperan a que la ventana se cierre, y cualquier otro
  cambio la cierra antes de encolarse, para que nada corra antes de los lugares de los que depende. Deshacer devuelve
  cada idea a su lugar y saca los días hechos solo para ellas que no se enviaron.
- **Editar (ronda 5):** "Editar" abre en la fila un formulario con nombre (obligatorio, el error se dice en el lugar),
  notas y, con varias ciudades, ciudad. Guardar manda un `PATCH` con `If-Match`; Escape o Cancelar cierran y devuelven el
  foco. Lo escrito se conserva si la lista se redibuja.
- **Volver a ideas (ronda 5):** cada lugar de un día tiene "Volver a ideas" entre sus acciones (en "Más" en una fila
  angosta). Sale del día y aparece en el banco al instante, con deshacer ("“X” volvió a ideas"); al cerrarse la ventana
  se manda una sola llamada `to-bank`. Sin conexión queda en la outbox y se reenvía con la misma clave; si ya había
  llegado, no se repite.

## 5. Toques de la tarea Kioto (5 días, 3 lugares por día)

Contados sobre el código, con los interruptores como están desplegados (destino primero y atajo de 5 días ya existen).

**Antes** (código actual): crear el viaje 4 toques y 1 texto (Nuevo viaje, elegir Kioto en "¿A dónde?" después de
escribirlo, "5 días", Crear; el editor abre en Kioto, día 1). Lugares: 1 toque al buscador, 15 elecciones con 15 textos y
4 cambios de día (el foco va solo al buscador del día vacío). **Total: 24 toques y 16 textos**. Con "Populares en Kioto"
en lugar del buscador: 23 toques y 1 texto.

**Después** (banco encendido): crear igual, 4 toques y 1 texto; la ciudad abre en el banco. 1 toque al buscador, 15
elecciones con 15 textos, 1 toque en "Repartir en los días". **Total: 21 toques y 16 textos**; con "Populares": 20 toques
y 1 texto. Sin repartir, pasar idea por idea cuesta 2 toques cada una (30): el ahorro viene de juntar primero y asignar en
lote, no de la lista en sí. El objetivo de la auditoría era unos 20.

**Ronda 5:** la cuenta del camino principal no cambia (21 toques y 16 textos); los `schedule` salen 8 s después, al
cerrarse la ventana de deshacer. Pasar una idea suelta a un día cuesta 1 gesto de arrastre en vez de 2 toques; deshacer
el reparto es 1 toque (antes había que devolver 15 lugares uno por uno, y no existía la vuelta al banco). Volver un lugar
a ideas cuesta 1 toque (2 con "Más" en una fila angosta). Editar una idea: 1 toque, el texto y 1 toque en Guardar.

## 6. Pendiente

Hecho en la ronda 5: arrastrar a la pestaña del día, la ciudad de cada idea, deshacer "Repartir", editar una idea y
devolver un lugar al banco. Queda: mostrar el banco en el mapa (otra tarea), arrastrar a una posición dentro de la lista
de un día (hoy la lista de lugares no se ve mientras el banco está abierto, así que el destino es la pestaña). Faltan las
capturas de ui-review (vista de ciudad con el banco, con el formulario de edición abierto, con un arrastre en curso y con
la barra de deshacer del reparto; 390, 768, 1280 y 1920, claro y oscuro). El E2E `tests/e2e/place-bank.spec.ts`, con el
bloque "round 5", está escrito y sin correr (necesita un build con el interruptor encendido y un navegador).
