# RLS por tabla

Estado: **prueba local** sobre una tabla (commit 38e19d3a). Ficha previa con la lista completa de lo que falta:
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
Nada nuevo. Bloqueante: el rol sin DDL está preparado y no aplicado (acción manual del dueño). Cada tabla es una
migración numerada que tiene que asignar el coordinador; esta ronda no crea migraciones.
