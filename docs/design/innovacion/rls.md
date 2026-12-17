# Row-Level Security en Postgres

Estado: **implementado, apagado** (ronda 5, migración 0041; ver [../roadmap/06-rls-por-tabla.md](../roadmap/06-rls-por-tabla.md)
y el runbook `docs/security/rls-runbook.md`). Lo que sigue es la prueba local original sobre una tabla; los puntos 2 y 5
de la lista se resolvieron distinto: ajustes de sesión en una conexión por request (no `SET LOCAL`) y sin `FORCE`.
Origen: anexo 08 (DB, "Idea principal: Row-Level Security atada a la identidad del request"), anexo 13 (X-DB-1,
aislar por `user_id`). Rol de la app: `docs/security/db-app-role.md`.

## Qué hice
- `backend/src/db/experiments/rls-idempotency-keys.sql`: `ENABLE` y `FORCE ROW LEVEL SECURITY` y una política
  `FOR ALL` con `USING` y `WITH CHECK` sobre `user_id = app.user_id` (setting de sesión, vacío o ausente = sin filas).
- `backend/src/db/experiments/rls-idempotency-keys.test.ts`: aplica el SQL a una copia de la tabla en un esquema
  descartable, dentro de una transacción que siempre se revierte, con un rol de app y un rol dueño sin superusuario.
  Prueba que el dueño de las filas las lee, que otro usuario no las lee, ni modifica, ni borra, ni inserta a su
  nombre, que sin `app.user_id` no se ve nada y que `FORCE` alcanza al dueño de la tabla. Sin la política, el rol
  de app lee todo (el test de línea base lo fija).

## Por qué `idempotency_keys`
Una sola columna de dueño (`user_id`), nunca compartida entre usuarios (a diferencia de `trips` y sus
colaboradores), y todas las consultas del request ya filtran por `user_id` (`backend/src/db/queries/idempotency.ts`):
la política es defensa en profundidad pura, sin joins.

## Ficha
- **Hipótesis:** mover "sólo el dueño ve sus filas" a la base cierra de una vez las fugas por un `WHERE`
  olvidado, sin cambiar el comportamiento de la API.
- **Primer experimento:** hecho en local (arriba). El siguiente: modo sombra sobre `trips` y
  `trip_collaborators` en una base scratch, como describe el anexo 08, con toda la suite corriendo como rol de app.
- **Métrica:** la suite del backend pasa entera con RLS activo y conectada como rol de app; cero filas de otro
  usuario en los tests adversariales; costo de latencia p95 de las rutas de viaje menor al 5 %.
- **Riesgo:** una política mal escrita oculta datos (falla cerrada, se ve como "no encontrado") o, peor, el rol
  ignora RLS en silencio (superusuario, `BYPASSRLS` o dueño sin `FORCE`).
- **Dependencias:** ver la lista de abajo.

## Qué haría falta para usarlo de verdad
1. **Rol de app.** Hoy el backend se conecta como `travelmap`, dueño de las tablas (y en local como `postgres`,
   superusuario con `BYPASSRLS`). RLS no aplica a superusuarios ni a roles con `BYPASSRLS`, y al dueño sólo con
   `FORCE`. Primero el rol `travelmap_app` de `docs/security/db-app-role.md` (preparado, acción manual del dueño).
2. **`SET LOCAL` por request.** Cada request autenticado abre una transacción y fija
   `set_config('app.user_id', <id>, true)` al empezar. Nunca un `SET` de sesión: la conexión vuelve al pool y la
   siguiente request heredaría la identidad. Consultas fuera de transacción pierden el valor (fallan cerradas).
3. **Pool y drivers.** Con `pg` el valor vive en la transacción de esa conexión. El driver `neon` (HTTP) no tiene
   transacciones interactivas: con RLS haría falta mandar el `set_config` en el mismo lote de cada consulta o
   dejar ese driver.
4. **Borrados sin usuario.** `claim()` en `backend/src/db/queries/idempotency.ts` barre claves vencidas de todos
   los usuarios dentro del request (`DELETE ... WHERE expires_at < now()` sin `user_id`). Con RLS ese barrido
   borraría sólo las del usuario actual, sin error, y las demás quedarían para siempre: hay que moverlo a un job
   con un rol propio (con su política, o `BYPASSRLS` acotado a ese rol). Lo mismo para cualquier otro job.
5. **`FORCE ROW LEVEL SECURITY`** en cada tabla, para que una conexión como dueño (migraciones, restore) no
   saltee las políticas sin que nadie lo note; las migraciones corren como dueño y no leen filas de usuarios.
6. **Migraciones.** Pasar el SQL a una migración numerada de drizzle-kit, una tabla por vez, con rollback
   `DISABLE ROW LEVEL SECURITY`; `schema-drift.test.ts` y el test del rol (`app-role.test.ts`) tienen que cubrirla.
7. **Tablas compartidas.** Para `trips` la política necesita un `EXISTS` sobre `trip_collaborators`; el anexo 08
   propone `trip_id` desnormalizado en `days` y `activities` para que sea un índice y no cuatro joins.

## Acción manual del dueño
Decidir si se avanza a migración; antes, aplicar el rol de app (`docs/security/db-app-role.md`).
