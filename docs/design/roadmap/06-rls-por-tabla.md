# RLS por tabla

Estado: **implementado, apagado** (ronda 5): políticas en 23 tablas (migración 0041, RLS sin activar), contexto por
request detrás de `DB_RLS_CONTEXT` (por defecto `false`), suite completa verde con RLS encendida. Encenderlo es
acción manual del dueño: [../../security/rls-runbook.md](../../security/rls-runbook.md). Ficha previa:
[../innovacion/rls.md](../innovacion/rls.md). Rol de la app: [../../security/db-app-role.md](../../security/db-app-role.md).

## Ficha
- **Hipótesis:** una política por tabla, de a una y empezando por las de un solo dueño, cierra las fugas por un
  `WHERE` olvidado sin cambiar la API.
- **Orden propuesto:** `idempotency_keys` (hecha en local), después tablas con `user_id` directo y nunca compartidas
  (`agent_runs`, `agent_proposals`, `client_errors` si tiene dueño), y al final `trips` y sus hijas, que necesitan
  `EXISTS` sobre `trip_collaborators`.
- **Primer experimento:** el siguiente de la ficha previa: modo sombra en una base scratch con la suite del backend
  corriendo como `travelmap_app` y `SET LOCAL app.user_id` por request.
- **Métrica:** suite completa verde como rol de app; cero filas ajenas en los tests adversariales; p95 de rutas de
  viaje +5 % como máximo.
- **Riesgo:** una política mal escrita se ve como "no encontrado"; peor, un rol con `BYPASSRLS` o dueño sin `FORCE`
  la ignora en silencio. El barrido de claves vencidas de `idempotency.ts` borra de todos los usuarios y con RLS
  dejaría de hacerlo sin error.

## Implementado
Ronda 5 (rama `ux5/rls`).

- **Migración 0041** (`backend/src/db/migrations/0041_rls_policies.sql`): esquema `app_rls` con los lectores de ajustes
  (`app.user_id`, `app.auth_sub`, `app.share_slug`, `app.feed_token`, validados; vacío o mal formado = sin identidad) y
  los conjuntos de viajes (dueño, miembro, editor, gestor, compartido, feed) como funciones `SECURITY DEFINER` en
  PL/pgSQL. Políticas `rls_<tabla>_<comando>` en 23 tablas: `users`, `trips`, `trip_covers`, `trip_collaborators`,
  `pending_email_invitations`, `trip_transfers`, `invitation_blocks`, `trip_calendar_feeds`, `destinations`,
  `transits`, `hotels`, `days`, `activities`, `activity_authors`, `bank_places`, `trip_budgets`, `trip_expenses`,
  `trip_fx_rates`, `idempotency_keys`, `credential_leases`, `email_otp_codes`, `agent_runs`, `agent_proposals`.
  Fuera, a propósito (`RLS_EXCLUDED` en `backend/src/db/rls.ts`): `app_events`, `client_errors`, `otp_failures`,
  `pending_recovery` (sin dueño o anteriores a la identidad) y `trip_invite_links` (unirse va por un token de 256 bits de
  alguien que todavía no es miembro; con RLS prendido la unión corre con el rol de sistema, y el dueño se chequea en la app).
- **Backend** (`backend/src/db/rls.ts`, `middleware/db.ts`): con `DB_RLS_CONTEXT=true` cada request toma una conexión
  propia del pool al primer query y fija los ajustes (sesión, no `SET LOCAL`: una transacción por request abortaría
  la request entera ante un error y chocaría con `idle_in_transaction_session_timeout` en las rutas largas). Al
  terminar se borran; si falla el borrado o la request, la conexión se destruye. Las transacciones de las rutas corren
  en esa misma conexión. Requiere `DB_DRIVER=pg` (el driver HTTP de Neon no puede) y `DATABASE_URL_JOBS`.
- **Handle de sistema** (`DATABASE_URL_JOBS`, rol `travelmap_jobs` con `BYPASSRLS`,
  `deploy/selfhost/postgres/roles/jobs-role.sql`): barrido de cuentas (timer y CLI), barrido de `idempotency_keys`
  (se mudó del request al timer), purga de OTP viejos, recuperación, borrado de cuenta, curado de huérfanos y avisos de
  colaboración. Las purgas siguen como `postgres`; las migraciones como `travelmap`.
- **Script** `deploy/selfhost/scripts/rls.sh status|enable|disable <tabla|all> [--apply]`, en seco por defecto; se niega
  si el rol de la app es superusuario, tiene `BYPASSRLS` o es dueño, o si `DB_RLS_CONTEXT` no está en `true`.
- **Tests**: `rls-policies.test.ts` (por tabla: dueño, editor, viewer, invitado pendiente, receptor de traspaso,
  extraño, página pública, feed, sin ajuste = cero filas), `rls.test.ts`, `rls-script.test.ts`, `jobs-role.test.ts`,
  0041 en `migrations.test.ts`. `TEST_DB_RLS=1` corre la suite entera como rol no dueño con RLS en las 23 tablas;
  job `test-backend-rls` en `ci.yml`, no requerido.

### Decisiones (regla del dueño)
- **Apagado y sin `FORCE`.** 0041 crea las políticas sin activar RLS: mientras el backend sea dueño no aplicarían, y
  `FORCE` alcanzaría al servicio `migrate` y a las propias funciones auxiliares, que tienen que ver todo.
- **`users`**: cualquier llamador identificado lee filas de usuarios (las invitaciones buscan por correo en SQL, las
  listas de miembros muestran nombres); escribe solo la suya.
- **Editores** pueden `UPDATE` sobre `trips` (el lock de escritura `FOR NO KEY UPDATE` lo exige), sin mover al dueño.
- **Receptor de un traspaso** tiene derechos de gestor sobre miembros y feed (aceptar es una sola sentencia).
- **Un rechazo de política responde el 404 uniforme** (`http.rls_denied` en el log), como un recurso ajeno.
- Los ajustes protegen contra un `WHERE` olvidado, no contra inyección SQL (con inyección se puede fijar el ajuste).

### Medición
`RLS_BENCH=1 BACKEND_TEST_WORKERS=1 npx vitest run src/db/rls-bench.test.ts`, base de test local, 150 rondas por modo
intercaladas, ms (p50 / p95); viaje grande de 25 paradas, 150 días y 1200 actividades, 900 viajes ajenos:

| Ruta | apagado | solo contexto | encendido | p95 |
|---|---|---|---|---|
| `GET /api/trips` | 9.6 / 24.1 | 13.0 / 26.2 | 15.2 / 31.7 | +31.5 % |
| `GET /api/trips/:id` | 25.6 / 45.5 | 28.0 / 43.9 | 35.2 / 55.6 | +22.3 % |
| `GET /api/public/trips/:slug` | 19.4 / 32.3 | 25.1 / 39.5 | 25.8 / 44.3 | +37.0 % |
| `POST` actividad | 11.9 / 28.0 | 13.0 / 29.4 | 23.4 / 47.2 | +68.5 % |

No cumple la métrica de +5 %: en absoluto son 2 a 19 ms por request en local. Antes de pasar las funciones a
PL/pgSQL era +43 % a +123 %. Lo que queda: la conexión por request (columna "solo contexto") y las políticas de las
hijas, que pasan por las políticas de sus padres (actividad → día → parada). Siguiente paso si hace falta:
`trip_id` desnormalizado en `days` y `activities` (anexo 08) para que la política sea un índice.

### Pendiente (acción manual del dueño)
Crear `travelmap_app` y `travelmap_jobs`, fijar `DB_RLS_CONTEXT` y `DATABASE_URL_JOBS`, encender tabla por tabla con
`rls.sh` y medir en el servidor: [../../security/rls-runbook.md](../../security/rls-runbook.md). Decidir si el job
`test-backend-rls` pasa a requerido.
