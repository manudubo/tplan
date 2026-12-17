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
- **Varias ciudades:** las ideas son del viaje, no de una ciudad (la tabla no tiene destino). Cada ciudad muestra todas
  y "Repartir" las reparte entre los días de la ciudad que está abierta.
- **Arrastrar** una idea a la pestaña de un día queda fuera de esta entrega (opcional en el pedido).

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

## 6. Pendiente

Arrastrar a la pestaña del día, elegir la ciudad de cada idea, deshacer "Repartir" en un toque, editar una idea (nombre, notas) sin pasarla a un día,
devolver un lugar de un día al banco, mostrar el banco en el mapa. Faltan las capturas de ui-review (vista de ciudad con el banco, 390, 768, 1280 y 1920,
claro y oscuro). El E2E `tests/e2e/place-bank.spec.ts` está escrito y sin correr (necesita un build con el interruptor
encendido y un navegador).
