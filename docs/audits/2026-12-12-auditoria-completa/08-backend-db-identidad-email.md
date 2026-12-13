# Backend: base de datos, identidad, email y cuenta

Revisé completo el esquema Drizzle, las 35 migraciones SQL, todas las queries de `backend/src/db/queries`, la validación de JWT y el cliente admin de Keycloak, el OTP por email, la recuperación, el borrado y el export de cuenta, el sweeper, el cliente SMTP propio, las plantillas de mail y el generador iCalendar. Además consulté en sólo lectura el Postgres local (127.0.0.1:55432) con `\d`, `pg_index`, `pg_constraint` y `EXPLAIN`.

Para el tamaño actual la calidad es alta. La atomicidad se resolvió con una sola sentencia porque el driver Neon HTTP no tiene transacciones interactivas: CTEs que escriben, triggers con advisory locks, `otp_issue` y fences para el borrado. La mayoría de las carreras clásicas ya están cerradas y documentadas.

Hay tres problemas de fondo:
1. **`schema.ts` dejó de ser la fuente de verdad.** Los snapshots de drizzle-kit se congelaron en la migración 0007, y el esquema TypeScript ya no declara índices ni CHECKs que sí existen en la base. Por eso `db:generate` y `db:push` son peligrosos.
2. **La autorización se resuelve en una sentencia y la escritura va en otra.** Entre las dos hay una ventana TOCTOU, y la base no aplica ninguna política propia: no hay RLS y la app se conecta con el rol dueño del esquema.
3. **Retención y portabilidad tienen huecos de GDPR.** Las invitaciones a direcciones de terceros no se purgan, y el export no incluye lo que la persona aportó en viajes ajenos.

En identidad, lo más importante es:
- el service account de recuperación tiene `manage-users` sobre todo el realm;
- el OTP de 6 dígitos admite unos 600 intentos fallidos por día y por cuenta, sin tope acumulado.

No hay hallazgos críticos ni altos. Hay 7 medios, 13 bajos y 8 informativos.

## Hallazgos

### Medio

#### DB-01 `schema.ts`, los snapshots y la base real divergieron: `db:generate` y `db:push` no son seguros

**Dónde:**
- `backend/src/db/migrations/meta/`: hay snapshots sólo de 0003 a 0007, mientras `_journal.json` llega a 0034.
- `backend/src/db/schema.ts`: faltan objetos que crearon las migraciones.
- `backend/package.json:14-17` define `db:generate` y `db:push`.
- `backend/src/db/README.md:39` recomienda `npm run db:generate`.

**Por qué importa:** drizzle-kit genera la próxima migración comparando contra el último snapshot, que es el 0007. El próximo `db:generate` va a volver a emitir el DDL de las migraciones 0008 a 0034 (tablas, columnas y constraints que ya existen): fallará o, peor, alguien lo va a "arreglar" a mano.

`schema.ts` no declara varios objetos que existen en la base. Lo confirmé con `pg_index` en la base local:
- los índices de FK de 0000: `trips_user_id_idx`, `destinations_trip_id_idx`, `days_destination_id_idx`, `activities_day_id_idx`;
- `trip_collaborators_notified_user_idx` (0029);
- los CHECK de dinero y moneda de 0019 (`base_currency`, `kind`, `category`, `amount`, `rate_e8`);
- los CHECK de portadas de 0033 (`width`, `height`, regex de `version`);
- los CHECK de `pending_email_invitations` (0034).

`drizzle-kit push` (con `strict: true`, pide confirmación sólo para pérdida de datos) compara `schema.ts` contra la base real. Borraría esos índices y CHECKs sin decir nada que suene a peligro. La documentación (SETUP.md, DEVELOPMENT.md, db/README.md) prohíbe `push` sólo porque no crea funciones ni triggers; no avisa que además destruye integridad. El script `db:push` sigue en `package.json`.

`schema-guard.ts` no detecta esta deriva: chequea una lista escrita a mano (ver DB-15).

**Cómo arreglarlo:**
1. Declarar en `schema.ts` todo lo que existe: índices, `check()` y `uniqueIndex().where()`. Por ejemplo:
   ```ts
   // trips
   userIdx: index('trips_user_id_idx').on(table.user_id),
   // trip_expenses (0019)
   amountCheck: check('trip_expenses_amount_check', sql`${table.amount} > 0`),
   ```
2. Regenerar el snapshot contra una base migrada hasta 0034 (en scratch: `drizzle-kit migrate` y después `drizzle-kit generate --custom` vacío, o `drizzle-kit pull` para comparar). Commitear el `0034_snapshot.json` resultante. Desde ahí, generar un snapshot por migración.
3. Agregar un job de CI: migrar una base vacía y correr `drizzle-kit generate` en seco; si produce un diff, falla. Es la prueba de que `schema.ts` y las migraciones coinciden.
4. Borrar el script `db:push` de `package.json`, o hacerlo fallar con un mensaje.

**Esfuerzo:** M

#### DB-02 `refreshProfile` decide el orden de los tokens en JS y escribe sin condición: la última escritura gana

**Dónde:** `backend/src/db/queries/users.ts:235-271`.

**Por qué importa:**
- **La comparación por `iat` (ID-D01) se hace en memoria.** Se compara contra `existing.claims_issued_at` leído antes, y el `UPDATE` (`updateUser`) filtra sólo por `keycloak_id`. Si llegan dos requests concurrentes, uno con un token viejo (email anterior) y otro con uno nuevo, los dos pasan el chequeo y se aplica el que escribe último. El email viejo puede volver a quedar guardado, que es justo lo que ID-D01 quería evitar.
- **Los OTP se borran (línea 256) antes del `UPDATE`.** Si el `UPDATE` falla por el índice único de email, los códigos pendientes de la dirección vieja ya se perdieron. Es poco dañino, pero son dos sentencias sin atomicidad.

**Cómo arreglarlo:** mover el orden a la base y hacer el borrado de OTP en la misma sentencia:
```ts
const { rows } = await db.execute<User>(sql`
  WITH u AS (
    UPDATE users SET
      email = coalesce(${changes.email ?? null}, email),
      name  = coalesce(${changes.name ?? null}, name),
      email_verified_at = CASE WHEN ${addressChanged} AND ${claims.email_verified !== true}
                               THEN NULL ELSE email_verified_at END,
      claims_issued_at = coalesce(${claims.issued_at ?? null}::timestamptz, claims_issued_at)
    WHERE keycloak_id = ${claims.keycloak_id}
      AND (${claims.issued_at ?? null}::timestamptz IS NULL
           OR claims_issued_at IS NULL OR claims_issued_at <= ${claims.issued_at ?? null}::timestamptz)
    RETURNING *
  ), o AS (
    DELETE FROM email_otp_codes WHERE ${addressChanged} AND user_id IN (SELECT id FROM u)
  )
  SELECT * FROM u`);
return rows[0] ?? (await getUserByKeycloakId(db, claims.keycloak_id)) ?? existing;
```

**Esfuerzo:** S

#### DB-03 La autorización se resuelve en una sentencia y la escritura va en otra, sin volver a chequear

**Dónde:**
- `backend/src/db/queries/ownership.ts:40-82` (`resolveChain`).
- Las escrituras que vienen después filtran sólo por id, por ejemplo `activities.ts:87-102` (`updateActivity WHERE id = $actId [AND version]`), `deleteActivity`, `updateDestination`, `updateTransit`, `budget.ts` y `covers.ts`.

**Por qué importa:** `resolveChain` lee el rol (dueño, o colaborador `accepted` con `role`) y el handler escribe después en otra sentencia. Entre las dos, el dueño puede quitar al editor (`removeCollaborator`), bajarlo a lector o aceptar una transferencia; la escritura igual se aplica.

- La ventana es de milisegundos. Pero un editor removido que tiene un request colgado, o que reintenta con `Idempotency-Key`, escribe después de perder el permiso.
- La columna `version` no lo cubre: sólo se usa cuando el cliente manda `If-Match` (B1 ya registró que los DELETE no lo exigen).
- La base no tiene ninguna barrera propia (ver DB-14 e Innovación).

**Cómo arreglarlo:** a corto plazo, meter la condición de permiso en la propia escritura, con un lock de lectura sobre la membresía. Así un `removeCollaborator` concurrente espera a que termine la escritura:
```sql
UPDATE activities a SET ..., version = a.version + 1
  FROM days d JOIN destinations ds ON ds.id = d.destination_id JOIN trips t ON t.id = ds.trip_id
 WHERE a.id = $actId AND a.day_id = d.id AND t.id = $tripId
   AND (t.user_id = $uid OR EXISTS (
        SELECT 1 FROM trip_collaborators c
         WHERE c.trip_id = t.id AND c.user_id = $uid
           AND c.status = 'accepted' AND c.role = 'editor'
         FOR SHARE))
RETURNING a.*;
```
Una helper `canEditTripSql(tripId, uid)` reutilizable en Drizzle evita repetirlo. A mediano plazo, RLS (ver Innovación) cierra esto para todas las tablas de una vez.

**Esfuerzo:** M (helper más unos 15 call sites) o L (RLS)

#### DB-04 Retención: direcciones de terceros e invitaciones vencidas sin purga

**Dónde:**
- `backend/src/db/queries/email-invitations.ts:22`: sólo se borran las invitaciones vencidas del mismo viaje, y sólo cuando se crea otra.
- `trip_collaborators` con `status = 'pending'` y `expires_at` pasado: no hay `DELETE` en ningún lado; lo verifiqué con grep en `backend/src`.
- `backend/src/account/sweeper.ts:47-55`: la purga de `pending_recovery` está después de `if (!deletionAvailable(env)) return result`.
- `deploy/selfhost/scripts/purge-events.sh` purga `app_events` y `client_errors` a los 90 días, pero no estas tablas.

**Por qué importa:**
- `pending_email_invitations` guarda la dirección de email de una persona que no tiene cuenta y nunca aceptó nada. Es un dato personal de un tercero, sin base de retención una vez vencida la invitación; el principio de limitación del plazo de conservación es el art. 5.1.e del RGPD.
- Las invitaciones vencidas en `trip_collaborators` atan a dos usuarios para siempre.
- En una instalación sin credenciales de admin de Keycloak (`deletionAvailable = false`), `pending_recovery` (email más hash del código) no se purga nunca.

**Cómo arreglarlo:** agregar las purgas al sweeper (ya corre por cron en self-hosted, `src/sweep-accounts.ts`) y sacar la de `pending_recovery` de atrás del guard:
```sql
DELETE FROM pending_email_invitations WHERE expires_at < now() - interval '7 days';
DELETE FROM trip_collaborators
 WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < now() - interval '30 days';
```
Si la tabla crece, agregar `CREATE INDEX ... ON pending_recovery (expires_at)`; hoy la purga hace un seq scan, que con este tamaño no importa. Documentar los plazos en la política de privacidad.

**Esfuerzo:** S

#### DB-05 El export de cuenta (portabilidad) está incompleto y no es una foto consistente

**Dónde:** `backend/src/account/export.ts:153` en adelante (`buildAccountExport`).

**Por qué importa:**
- **Faltan datos.** El export incluye los viajes propios, sus colaboradores, el presupuesto, las preferencias y los bloqueos. No incluye:
  - los viajes ajenos en los que la persona es miembro, con su rol;
  - las actividades que creó en viajes ajenos (`activity_authors`): son datos que "proporcionó" en el sentido del art. 20 del RGPD;
  - las invitaciones enviadas por email (`pending_email_invitations`) y las transferencias pendientes (`trip_transfers`).
- **No es una foto consistente.** Son varias queries sueltas sin transacción `REPEATABLE READ`. Un export que corre mientras un colaborador edita puede mostrar un día sin las actividades que ya se movieron a otro.

**Cómo arreglarlo:**
- Agregar `account.memberships[]` (trip name, owner display name, role, joined_at), `contributions[]` (actividades con `activity_authors.user_id = me` en viajes ajenos: nombre, día y notas) y `sent_invitations[]` (sin la dirección completa del tercero, o enmascarada con `mask-email.ts`).
- En Node, envolver todo en `db.transaction(fn, { isolationLevel: 'repeatable read', accessMode: 'read only' })`. En Workers, sumarlo a la migración de driver (ver Propuestas).
- Subir el campo de versión del formato del export.

**Esfuerzo:** M

#### AU-01 El service account de recuperación puede tomar cualquier cuenta del realm

**Dónde:**
- `backend/src/auth/keycloak-admin.ts:13-16` y `:109`: `client_credentials` con `realm-management/view-users + manage-users`.
- `:373` y `:495` reutilizan el mismo rol para borrar credenciales y para deshabilitar.

**Por qué importa:** `manage-users` permite cambiar la contraseña, borrar passkeys, cambiar el email y deshabilitar cualquier usuario del realm. Eso incluye a quien tenga roles de admin, si comparte el realm.

Con el secreto del cliente (que vive en el `.env` del backend; ver M3 sobre backups sin cifrar) o con RCE en el backend, se toma cualquier identidad, no sólo los datos de la app. El código usa sólo cuatro operaciones:
- buscar por email;
- resetear la contraseña;
- borrar credenciales;
- deshabilitar.

**Cómo arreglarlo:**
1. Keycloak 26.2 trae Fine-Grained Admin Permissions v2: hay que activar "Admin Permissions" en el realm. Con eso se crea un permiso `Users` con scopes `view`, `manage` y `reset-password`, limitado a los miembros de un grupo `travelmap-users`, y se le asigna al service account en lugar del rol global. Las cuentas administrativas quedan fuera del grupo.
2. Separar los clientes por función: `travelmap-recovery` (reset) y `travelmap-account` (deshabilitar o borrar credenciales). Así un secreto filtrado tiene la mitad de alcance.
3. Activar los Admin Events de Keycloak con alerta sobre operaciones de esos service accounts fuera del patrón esperado. Es fácil de detectar: un reset sin `pending_recovery` previo.
4. En Terraform, sumar una client policy que exija autenticación del cliente con `private_key_jwt` (RFC 7523) en lugar de un secreto compartido. Se puede rotar sin redeploy y no se filtra en un `.env`.

**Esfuerzo:** M

#### AU-02 OTP de 6 dígitos sin tope acumulado de intentos fallidos

**Dónde:**
- `backend/src/db/queries/otp.ts:120` en adelante: `OTP_MAX_ATTEMPTS = 5` por código.
- `OTP_MAX_PER_HOUR = 5` códigos por hora.
- `backend/src/auth/pending-recovery.ts:16-45`: la recuperación usa los mismos límites por dirección.
- `backend/src/auth/otp-core.ts:24-37`: HMAC sobre el código solo.

**Por qué importa:**
- **El presupuesto de intentos es grande.** Son 5 códigos por hora con 5 intentos cada uno: 25 intentos por hora y 600 por día contra un espacio de 10^6. La chance de acertar en un día es del 0,06%; en 30 días, alrededor del 1,8%; en un año sostenido, cerca del 20%. Contra muchas cuentas en paralelo, la tasa esperada de tomas crece en proporción.
- **Hay un precedente normativo.** NIST SP 800-63B §5.2.2 pide limitar a 100 los intentos fallidos consecutivos por cuenta.
- **La recuperación es la puerta de mayor impacto.** Termina en un reset de contraseña que además degrada passkeys (M5).
- **El HMAC no está atado al contexto.** Calcularlo sólo sobre el código permite que quien tenga escritura en la tabla copie un hash entre filas o propósitos. Es menor, pero vale atar `user_id || purpose || otp_id`.

**Cómo arreglarlo:**
1. Agregar un contador de fallos por cuenta y propósito en una ventana de 24 h, en la base (columna `failed_24h` y `window_start` en `users`, o una tabla `otp_failures`). Con más de 10 fallos, bloquear el propósito 24 h y mandar un aviso al titular, usando la plantilla de `security-notice.ts`.
2. Para recuperación, usar 8 dígitos o 10 caracteres Crockford base32. El copy-code de Gmail sigue funcionando con códigos de 8 dígitos.
3. Atar el HMAC al contexto:
   ```ts
   const msg = `${purpose}\x1f${userId}\x1f${otpId}\x1f${code}`;
   const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
   ```
   Requiere insertar primero y calcular el hash con el id, o usar un nonce aleatorio por fila.

**Esfuerzo:** M

### Bajo

#### DB-06 La base no tiene `statement_timeout`, `lock_timeout` ni `idle_in_transaction_session_timeout`

**Dónde:**
- `backend/src/db/index.ts:63-91`: `PgPoolOptions` sólo tiene `max`, `idleTimeoutMillis` y `connectionTimeoutMillis`.
- En la base local, los tres parámetros valen `0` (consultado con `SHOW`).

**Por qué importa:**
- Una query lenta, un lock esperando detrás de una migración o una transacción que quedó abierta porque se abortó el request (`runIdempotent`, export) ocupan un cliente del pool, de 10 por defecto, sin límite de tiempo.
- Con triggers que toman advisory locks (BIZ-07), un bloqueo se propaga.

**Cómo arreglarlo:** node-postgres acepta estos parámetros en la config del cliente:
```ts
pool = new Pool({ connectionString, ...pgPoolOptions,
  statement_timeout: 10_000, lock_timeout: 3_000, idle_in_transaction_session_timeout: 15_000 });
```
Como alternativa, ponerlos con `ALTER ROLE travelmap SET ...` en el init. Para migraciones, usar `SET lock_timeout = '5s'` explícito (ver DB-15).

**Esfuerzo:** S

#### DB-07 Cupos chequeados en una sentencia y aplicados en otra (TOCTOU)

**Dónde:**
- `collaborators.ts:43` (`invitationLimitReached`) antes de `inviteByEmail` (`:81`) o `storeEmailInvitation`.
- `covers.ts:40` (`coverBytesUsedBy`) antes de `putCover` (`:52`).
- `budget.ts:48-64` (`setBaseCurrency`: lee, hace upsert y borra en tres sentencias).
- `activities.ts:140` (`reorderActivities`: lee los ids, valida `isCompleteOrdering` y escribe).

**Por qué importa:** con requests paralelos del mismo dueño se pasa el cupo de invitaciones o de bytes de portadas. Que el límite sea "por dueño" y no global acota el impacto. En `reorderActivities`, una actividad creada entre la lectura y la escritura queda con un `order_index` duplicado.

**Cómo arreglarlo:** serializar por dueño con un advisory lock dentro de la misma sentencia, que es el mismo patrón que ya usan los triggers BIZ-07. Por ejemplo, para portadas:
```sql
WITH l AS (SELECT pg_advisory_xact_lock(hashtext('covers'), $owner)),
     used AS (SELECT coalesce(sum(octet_length(c.data)),0) AS b
                FROM trip_covers c JOIN trips t ON t.id = c.trip_id, l
               WHERE t.user_id = $owner AND c.trip_id <> $trip)
INSERT INTO trip_covers (...) SELECT ... FROM used WHERE used.b + $len <= $cap
ON CONFLICT (trip_id) DO UPDATE SET ...
RETURNING trip_id;
```

**Esfuerzo:** S, cada uno

#### DB-08 `storeEmailInvitation` no puede usar el índice de email: seq scan sobre `users`

**Dónde:** `backend/src/db/queries/email-invitations.ts:26`. La condición es `WHERE lower(u.email) = $1 AND u.email_verified_at IS NOT NULL` y le falta `u.email <> ''`.

**Por qué importa:** `users_email_unique_idx` es parcial (`WHERE email <> ''`), así que el planner no lo puede usar si la query no repite el predicado.

Lo confirmé con `EXPLAIN` en la base local y `enable_seqscan = off`:
- sin el predicado: `Seq Scan on users u (cost=10000000000.00..)`;
- con `AND u.email <> ''`: `Index Scan using users_email_unique_idx`.

La misma condición está bien escrita en `collaborators.ts:92-93` y en `users.ts:69`. Hoy no importa (26 filas), pero es un seq scan en una ruta que cualquier dueño puede disparar.

**Cómo arreglarlo:**
```diff
-     WHERE NOT EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = ${args.email} AND u.email_verified_at IS NOT NULL)
+     WHERE NOT EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = ${args.email} AND u.email <> '' AND u.email_verified_at IS NOT NULL)
```

**Esfuerzo:** S

#### DB-09 Reintento por deadlock anidado dentro de la transacción idempotente: termina en 500

**Dónde:**
- `backend/src/db/queries/idempotency.ts:96-107` envuelve en `withConcurrencyRetry` la transacción entera.
- Las funciones que corre `create(t)` tienen su propio `withConcurrencyRetry`: `destinations.ts:61`, `days.ts:62`, `transits.ts:96`, etc.
- `backend/src/db/retry.ts:26`.

**Por qué importa:** si dentro de la transacción ocurre un `40P01`, el retry interno repite la sentencia sobre una transacción ya abortada. Eso da `25P02 in_failed_sql_transaction`, que no es reintentable: la transacción hace rollback, el retry externo tampoco reintenta (el código ya es `25P02`) y la persona recibe un 500. Justo en la ruta con `Idempotency-Key`, que es la que pretende ser robusta, el reintento por deadlock no funciona.

**Cómo arreglarlo:** que el retry interno no actúe dentro de una transacción.
```ts
export async function withConcurrencyRetry<T>(label: string, fn: () => Promise<T>, opts: { inTx?: boolean } = {}) {
  if (opts.inTx) return fn();
  // ...
}
// en cada query: withConcurrencyRetry('createDay', fn, { inTx: db instanceof PgTransaction })
```
Otra opción: que `retry.ts` vuelva a lanzar el error original cuando el siguiente intento da `25P02`.

**Esfuerzo:** S

#### DB-10 `releaseCredentialLease` libera sin token: puede soltar el lease de otro request

**Dónde:** `backend/src/db/queries/credential-lease.ts:14-26`.

**Por qué importa:** si un request se pasa del TTL de 30 s (por ejemplo, Keycloak lento), otro request toma el lease. Cuando el primero termina, borra la fila por `user_id` y libera el lease del segundo, que pierde la exclusión mutua. Es el problema clásico del fencing token (Kleppmann, "How to do distributed locking", 2016).

**Cómo arreglarlo:**
```sql
-- acquire: INSERT ... (user_id, token, expires_at) VALUES ($u, gen_random_uuid(), ...) ... RETURNING token
DELETE FROM credential_leases WHERE user_id = $u AND token = $token;
```

**Esfuerzo:** S

#### DB-11 `invited_by ... ON DELETE CASCADE`: borrar a quien invitó borra membresías

**Dónde:**
- `backend/src/db/schema.ts:173-175` (`trip_collaborators.invited_by`).
- `:235-237` (`pending_email_invitations.invited_by`).

**Por qué importa:**
- Si se borra la fila de un usuario que invitó gente a un viaje que ya no es suyo (por ejemplo, después de transferirlo), se borran por cascada las membresías aceptadas de terceros en el viaje del dueño nuevo.
- Hoy está mitigado: `acceptTransfer` reasigna `invited_by` en `trip_collaborators` y `deletion.ts` borra en orden. Pero depende de que cada camino lo recuerde.
- `acceptTransfer` (`transfers.ts`) no reasigna ni borra `pending_email_invitations`. Después de una transferencia quedan invitaciones a nombre del dueño anterior, que cuentan contra su cupo, y cuando se materializan crean miembros con `invited_by` = dueño anterior.

**Cómo arreglarlo:** hacer `invited_by` nullable con `ON DELETE SET NULL` (o `RESTRICT` si se prefiere que falle ruidosamente). En `acceptTransfer`, agregar:
```sql
pe AS (UPDATE pending_email_invitations SET invited_by = $newOwner WHERE trip_id = $trip)
```

**Esfuerzo:** S

#### DB-12 `createActivity` registra el autor en una segunda sentencia

**Dónde:** `backend/src/db/queries/activities.ts:49-80`; el insert en `activity_authors` está en la línea 75.

**Por qué importa:** si el segundo insert falla (por timeout, o porque el proceso se corta), la actividad queda sin autor. En un viaje compartido se pierde el "Agregado por X" y la actividad tampoco aparece en el export de contribuciones (DB-05).

**Cómo arreglarlo:**
```sql
WITH a AS (INSERT INTO activities (...) VALUES (...) RETURNING *),
     au AS (INSERT INTO activity_authors (activity_id, user_id) SELECT id, $uid FROM a ON CONFLICT DO NOTHING)
SELECT * FROM a;
```

**Esfuerzo:** S

#### DB-13 Un índice redundante y FKs compuestas sin índice exacto

**Dónde:**
- `destinations_trip_id_idx (trip_id)` es redundante con `destinations_trip_id_id_idx UNIQUE (trip_id, id)`.
- `transits_to_stop_fk` y `transits_from_stop_fk` (`(trip_id, to_destination_id)` y `(trip_id, from_destination_id)`) no tienen índice con esas columnas. Lo confirmé con una consulta a `pg_constraint` contra `pg_index`.

**Por qué importa:**
- El índice redundante es costo de escritura sin beneficio.
- Al borrar un destino, la cascada busca en `transits` con el prefijo `trip_id` de `transits_trip_id_idx (trip_id, order_index, id)` y filtra el resto. Mientras haya pocos tramos por viaje está bien.

**Cómo arreglarlo:**
- En una migración nueva, `DROP INDEX CONCURRENTLY destinations_trip_id_idx;` (fuera de transacción; ver DB-15).
- Los índices de `transits` sólo hacen falta si un viaje llega a tener cientos de tramos.

**Esfuerzo:** S

#### DB-14 La app opera con el rol dueño del esquema, y el stack local con superusuario

**Dónde:**
- `deploy/selfhost/postgres/init/10-create-databases.sh:15-22`: `travelmap` es dueño de la base y del schema `public`, y se usa tanto para migrar como para servir.
- En el stack local, `current_user = postgres`, con `rolsuper` y `rolbypassrls` en `t`.

**Por qué importa:**
- Con una inyección SQL o un RCE, el atacante puede hacer DDL: `DROP`, `ALTER`, desactivar triggers de integridad.
- El dueño de una tabla ignora RLS salvo `FORCE ROW LEVEL SECURITY`, así que cualquier política futura (ver Innovación) arrancaría anulada.
- El stack local con superusuario esconde errores de permisos que aparecerían en producción.

**Cómo arreglarlo:**
```sql
CREATE ROLE travelmap_owner NOLOGIN;            -- dueño de objetos, lo usa sólo el migrador vía SET ROLE
CREATE ROLE travelmap_app LOGIN PASSWORD :'app_pw';
GRANT USAGE ON SCHEMA public TO travelmap_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO travelmap_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO travelmap_app;
GRANT EXECUTE ON FUNCTION otp_issue(...) TO travelmap_app;
ALTER DEFAULT PRIVILEGES FOR ROLE travelmap_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO travelmap_app;
```
`schema-guard` y `preflight` sólo leen, así que funcionan con el rol de app.

**Esfuerzo:** M

#### AU-03 El token del feed de calendario se guarda en claro

**Dónde:** `backend/src/db/queries/calendar.ts:24-30` y `:96-100`; la columna `trip_calendar_feeds.token` tiene índice único.

**Por qué importa:** el token (256 bits, generado con CSPRNG) es la única credencial del feed, que trae el itinerario con hotel y notas. Un dump de la base, un backup (M3) o una réplica de lectura entregan todos los feeds vivos. Con un hash, el dump no sirve para leerlos.

**Cómo arreglarlo:** guardar `token_hash bytea UNIQUE` con `sha256(token)` y buscar por el hash. Alcanza SHA-256 sin sal porque el token tiene 256 bits de entropía. El costo es de producto: la UI no podría volver a mostrar el link, sólo rotarlo, que es el mismo trato que GitHub da a sus tokens. Si se quiere seguir mostrándolo, la alternativa es cifrar la columna (ver Innovación, cifrado de columnas).

**Esfuerzo:** S (más un cambio de UX)

#### AU-04 Cliente admin de Keycloak: criterios inconsistentes y un token por operación

**Dónde:** `backend/src/auth/keycloak-admin.ts`:
- `:176` trata como habilitado todo lo que no sea `enabled !== false`;
- `:400` (`findRecoveryIdentity`) exige `enabled === true`;
- cada operación pide un token nuevo (`:109`);
- `disableKeycloakUser` hace un `PUT` con un cuerpo parcial.

**Por qué importa:**
- Si Keycloak omite `enabled` en alguna representación, una ruta considera a la cuenta habilitada y la otra no.
- Pedir un token por operación agrega latencia y carga en Keycloak.
- Un `PUT` parcial sobre `/users/{id}` funciona en Keycloak 26 porque fusiona los campos, pero en versiones anteriores pisaba atributos.

**Cómo arreglarlo:**
- Un solo predicado `isEnabled(u) = u.enabled === true` (fail-closed) en todos lados.
- Cachear el token de admin hasta `exp - 30s`.
- Para deshabilitar, hacer GET, aplicar el cambio y hacer PUT de la representación completa.

**Esfuerzo:** S

#### AU-05 Si cambia el email y el token ya lo trae verificado, las invitaciones pendientes no se materializan

**Dónde:** `backend/src/db/queries/users.ts:252-257`.

**Por qué importa:** cuando el token trae `email_verified: true` con una dirección nueva, se conserva el `email_verified_at` de la dirección vieja. El camino que materializa `pending_email_invitations` (al verificar el email) no se vuelve a ejecutar para la dirección nueva. Las invitaciones hechas a esa dirección quedan sin aplicar hasta que vencen.

**Cómo arreglarlo:** en ese caso, poner `email_verified_at = now()` y llamar a `materializeEmailInvitations(userId)` en la misma ruta.

**Esfuerzo:** S

#### AU-06 Validaciones de OTP desparejas entre runtimes y entre propósitos

**Dónde:**
- `node/config.ts` exige un `OTP_SECRET` de al menos 32 caracteres sólo en producción Node. Workers no valida la longitud.
- `backend/src/db/queries/otp.ts:82-88`: el `UPDATE` que retira el código pendiente cuenta el cupo horario de todos los propósitos (falta `AND c.purpose = ...`), mientras que `otp_issue` cuenta por propósito.

**Por qué importa:**
- Un deploy de Workers con un secreto corto debilita el HMAC sin aviso.
- Si alguien gastó el cupo en `login`, no puede reenviar el código de `recovery`: recibe `otp_pending` aunque `otp_issue` lo habría permitido.

**Cómo arreglarlo:**
- Mover la validación de `OTP_SECRET` a `otp-core.ts` (común a ambos runtimes): `if (secret.length < 32) throw`.
- Agregar `AND c.purpose = ${purpose}` en la subconsulta del retiro.

**Esfuerzo:** S

### Info

#### DB-15 Migraciones: sólo hacia adelante, sin guía de locks, y un guard escrito a mano

**Dónde:**
- `backend/src/db/migrations/0005*.sql` y `0007*.sql` crean índices sin `CONCURRENTLY`.
- `0006` hace un `UPDATE` completo y valida un CHECK sin `NOT VALID`.
- `0019` no tiene marcadores `--> statement-breakpoint` y arrastra un comentario viejo ("Number 0018"). Anda sólo porque el protocolo simple de pg acepta varias sentencias.
- `backend/src/db/schema-guard.ts` no chequea 0034 y mantiene la lista a mano.

**Por qué importa:** hoy las tablas son chicas, pero no hay una convención para cuando dejen de serlo. Además, un guard con lista manual se desactualiza (ya pasó con 0034).

**Cómo arreglarlo:**
- Documentar la convención en `db/README.md`:
  - `SET lock_timeout = '5s'`;
  - índices con `CONCURRENTLY`, en un archivo propio (drizzle-kit corre cada archivo en una transacción);
  - CHECK con `NOT VALID` y después `VALIDATE CONSTRAINT`;
  - backfills por lotes.
- Que el guard compare `count(*)` y el último `hash` de `drizzle.__drizzle_migrations` contra `_journal.json`, que se empaqueta en el build.

**Esfuerzo:** S

#### DB-16 `seed.ts`: no es transaccional, no se protege del entorno y trae datos reales

**Dónde:** `backend/src/db/seed.ts`.

**Por qué importa:**
- Si falla a la mitad, el guard de "ya sembrado" deja un seed parcial.
- Corre contra cualquier `DATABASE_URL`, producción incluida.
- Contiene el itinerario real del dueño del repo (hoteles, fechas y horarios de reservas) en un repo público.

**Cómo arreglarlo:**
- Envolverlo en `db.transaction`.
- Negarse a correr si `ENVIRONMENT=production` o si el host no es local.
- Reemplazar los datos por un itinerario ficticio.

**Esfuerzo:** S

#### DB-17 `transits.depart_at` y `arrive_at` son `timestamp without time zone` y no guardan la zona

**Dónde:** `transits.depart_at` y `transits.arrive_at` (lo confirmé en `information_schema.columns`); `backend/src/calendar/ics.ts:336-341`.

**Por qué importa:** guardar hora "de pared" es correcto para un itinerario, pero sin la zona IANA de cada extremo no se puede calcular la duración real de un vuelo entre husos ni ordenar tramos de distintos husos.

`ics.ts` se defiende: si la llegada es anterior a la salida, deja una hora por defecto. El caso del propio repo lo muestra: un vuelo Buenos Aires–Tokio en hora local aparece de una hora en el calendario.

**Cómo arreglarlo:**
- Agregar `depart_tz text` y `arrive_tz text` (IANA, con un CHECK de formato), derivables de las coordenadas del destino.
- En el `.ics`, emitir `DTSTART;TZID=Asia/Tokyo:...` con el `VTIMEZONE` correspondiente (RFC 5545 §3.6.5).

**Esfuerzo:** M

#### AU-07 No se revocan sesiones por `sid` y la reautenticación no usa `acr`/`amr`

**Dónde:** `backend/src/auth/keycloak.ts` (validación) y `backend/src/account/deletion.ts:49` (`hasRecentSignIn` con `auth_time` menor o igual a 300 s).

**Por qué importa:**
- La revocación actual es un epoch por usuario (`middleware/user.ts`, fail-closed, bien hecho): invalida todo. No se puede cerrar una sola sesión robada.
- `auth_time` reciente no dice cómo se autenticó la persona: una contraseña reciente pasa igual que una passkey.

**Cómo arreglarlo:**
- Para revocar sesiones individuales, implementar OIDC Back-Channel Logout (Keycloak lo soporta) guardando los `sid` revocados.
- Para operaciones destructivas (borrar la cuenta o una passkey), pedir step-up según RFC 9470 (OAuth 2.0 Step Up Authentication Challenge): responder `WWW-Authenticate: Bearer error="insufficient_user_authentication", acr_values="..."` y exigir `acr` de passkey.

**Esfuerzo:** M

#### AU-08 El `keycloak_id` aparece en mensajes de error y logs

**Dónde:** `backend/src/db/queries/users.ts` (`updateUser` lo incluye en el mensaje de error) y la línea 263 (`log.warn` con `keycloak_id`).

**Por qué importa:** es un pseudónimo estable de la persona. Si los logs se comparten o se mandan a un servicio externo, sirve para correlacionar.

**Cómo arreglarlo:** loguear un hash truncado (por ejemplo, HMAC con una clave de logs) o el `users.id` interno.

**Esfuerzo:** S

#### EM-01 SMTP: el display name codificado va dentro de comillas

**Dónde:** `backend/src/email/smtp.ts:122-124` (`formatMailbox`).

**Por qué importa:** con un `MAIL_FROM_NAME` que no sea ASCII, el header queda `From: "=?UTF-8?B?...?=" <addr>`. RFC 2047 §5 prohíbe un encoded-word dentro de un quoted-string, y varios clientes muestran el texto literal.

El resto del cliente está muy bien:
- rechaza CR/LF y otros caracteres de control en direcciones, asunto y headers extra;
- STARTTLS es obligatorio y no hace downgrade;
- descarta el buffer en texto plano después de STARTTLS, lo que lo protege del tipo de inyección de CVE-2011-0411;
- exige TLS 1.2 o superior y verifica el certificado con SNI;
- hace dot-stuffing y manda el cuerpo en base64;
- no permite `SMTP_SECURE=none` fuera de desarrollo.

**Cómo arreglarlo:**
```diff
-  return m.name ? `"${encodeHeaderWord(m.name)}" <${m.address}>` : `<${m.address}>`;
+  if (!m.name) return `<${m.address}>`;
+  const enc = encodeHeaderWord(m.name);
+  return enc === m.name ? `"${m.name}" <${m.address}>` : `${enc} <${m.address}>`;
```

**Esfuerzo:** S

#### EM-02 Los avisos de colaboración no tienen `List-Unsubscribe`

**Dónde:** `backend/src/email/collab-notice.ts` y `backend/src/auth/collab-notice.ts`.

**Por qué importa:** son mails opcionales y la baja hoy se hace desde el panel. Gmail y Yahoo exigen desde 2024 la baja en un clic (RFC 8058) para remitentes masivos. Más allá del volumen, el header mejora la reputación del remitente y le da a la persona un botón nativo de baja.

**Cómo arreglarlo:** mandar `List-Unsubscribe: <https://.../api/notices/unsubscribe?t=...>` y `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, con un token HMAC firmado por usuario y tipo de aviso. El header pasa la validación de `extraHeaders`. No va en los mails de OTP ni de seguridad.

**Esfuerzo:** S

#### EM-03 iCalendar: detalles de formato y de privacidad

**Dónde:** `backend/src/calendar/ics.ts`.

**Por qué importa:**
- **`GEO` puede salir en notación exponencial.** `GEO:${lat};${lng}` (línea 411) usa `Number#toString`. Con `numeric(10,7)`, una coordenada como `0.0000005` sale como `5e-7` (lo probé con node), y RFC 5545 §3.3.7 no admite exponente.
- **Los UIDs exponen ids secuenciales.** `activity-123@travelmap.invalid` revela la cantidad aproximada de filas del sistema.
- **Faltan `SEQUENCE` y `LAST-MODIFIED`.** Algunos clientes no actualizan un evento si no cambian.
- **`DESCRIPTION` de un tramo incluye las notas libres.** Ahí la gente suele escribir el código de reserva que el resto del sistema cuida de no publicar.

El escapado TEXT (§3.3.11) y el folding a 75 octetos sin partir secuencias UTF-8 (§3.1) están bien implementados.

**Cómo arreglarlo:**
- Formatear `GEO` con `toFixed(6)`.
- Usar UIDs con un HMAC del id.
- Agregar `LAST-MODIFIED` desde `updated_at` y `SEQUENCE` desde `version`.
- En la UI del feed, avisar que las notas de los tramos se publican.

**Esfuerzo:** S

## Lo que está bien

- **Atomicidad sin transacciones.** Para que el driver Neon HTTP sea correcto se usan CTEs que escriben, `ON CONFLICT` y condiciones en el `WHERE`, todo documentado. `acceptTransfer`, `inviteByEmail`, `moveActivityToDay` y `consumeOtpAttempt` (incremento condicionado y `RETURNING`) son un buen ejemplo.
- **`otp_issue` en SQL:** el enfriamiento, el cupo y la emisión se hacen en una sola llamada y con el reloj de la base.
- **Coherencia de fechas en la base** (BIZ-07), con triggers que serializan con advisory locks.
- **FK compuesta `(trip_id, destination_id)` en `transits`:** garantiza que las paradas pertenezcan al mismo viaje sin código de aplicación.
- **Borrado de cuenta:** usa un fence (`deletion_state`), un epoch de revocación, un ledger reanudable y un sweeper con dry-run.
- **CHECKs de privacidad** en `app_events` y `client_errors`, que impiden guardar datos identificatorios, y purga a los 90 días.
- **Columnas exclusivas del dueño** (código de reserva, slug) separadas en proyecciones públicas (`PUBLIC_TRANSIT_COLUMNS`); el feed `.ics` no las incluye.
- **Criptografía y JWT:**
  - todos los tokens salen de `crypto.getRandomValues` o `randomUUID`;
  - la comparación HMAC es en tiempo constante;
  - el sesgo de módulo del generador OTP es despreciable;
  - la validación JWT revisa `typ`, `aud`, `azp`, `exp`, `nbf`, `iat` con tolerancia y `crit`, y refresca el JWKS con un cooldown.
- **Concurrencia optimista** con columnas `version`.
- **Mail:**
  - `layout.ts` escapa HTML en todos los bloques y `safeHref` admite sólo http(s);
  - los asuntos no llevan datos personales;
  - los nombres de usuario se limpian de controles y de marcas bidi (`mailSafeName`);
  - se llama a `isSafeAddress` antes de cada envío;
  - el header experimental `OTP-Token` sale sólo con un origen https válido.
- **Política de contraseñas con NFKC** y avisos de seguridad sin secretos ni links que cambien algo. La IP se enmascara y no se guarda.
- **Índices**: las queries calientes están bien cubiertas: OTP por `(user_id, expires_at)`, colaboradores por `(trip_id, user_id)` y `(user_id, status)`, idempotencia por `expires_at` y transits por `(trip_id, order_index, id)`.

## Propuestas de mejora y modernización

### Arquitectura de datos objetivo

1. **Una sola fuente de verdad del esquema.** `schema.ts` tiene que reflejar todo: índices, CHECKs y, para funciones y triggers, `sql` en migraciones custom referenciadas. El snapshot se regenera en cada migración y CI falla ante cualquier deriva (DB-01).
2. **Transacciones reales también en Workers.** El driver HTTP de Neon obliga a resolver todo en una sentencia. Hay dos alternativas:
   - `@neondatabase/serverless` con `Pool` sobre WebSocket, que soporta transacciones interactivas en Workers;
   - Cloudflare Hyperdrive con `pg`.

   Con cualquiera de las dos, `detectAtomicity` deja de bifurcar el código: el export consistente (DB-05), los cupos (DB-07) y `refreshProfile` (DB-02) pasan a ser transacciones normales, y se puede usar `SET LOCAL` para RLS.
3. **`trip_id` desnormalizado en `days` y `activities`**, consistente gracias a una FK compuesta como la de `transits`. Hoy autorizar una actividad cuesta cuatro joins (`resolveChain`). Con `trip_id` en la fila, la verificación y una política RLS son un `EXISTS` sobre un índice.
4. **Roles separados** de migrador y de app (DB-14), con timeouts por rol (DB-06).
5. **Portadas en object storage** (S3, R2 o MinIO en self-hosted), con una URL firmada de corta vida; en la base queda sólo `key`, `etag`, `bytes` y `version`. Profundiza B5: los backups dejan de cargar binarios, `trip_covers` deja de inflar el TOAST y la CDN sirve las imágenes.
6. **Historial del itinerario.** Una tabla `itinerary_events (trip_id, actor_id, entity, entity_id, op, before jsonb, after jsonb, at)`, alimentada por triggers, permite deshacer, ver "quién cambió qué" en viajes compartidos y auditar. También es la base del sync en tiempo real (ver Innovación).
7. **Outbox de mails.** Los avisos de colaboración y de seguridad se insertan en `email_outbox` dentro de la misma escritura y un worker los envía con reintentos. Hoy un fallo de SMTP después del commit pierde el aviso, y uno antes del commit lo manda de más.

### Plan de migración (por etapas, sin cortar el servicio)

| Etapa | Qué | Riesgo | Reversible |
|---|---|---|---|
| 0 | Declarar en `schema.ts` los índices y CHECKs que faltan, regenerar el snapshot 0034, sumar el chequeo de deriva en CI y sacar `db:push` (DB-01) | Bajo: no cambia la base | Sí |
| 1 | Timeouts (DB-06), purgas (DB-04), `email <> ''` (DB-08), fencing (DB-10), autor atómico (DB-12), `SET NULL` en `invited_by` (DB-11) | Bajo | Sí |
| 2 | Separar roles `travelmap_owner` y `travelmap_app` (DB-14); en el stack local, dejar de usar `postgres` | Medio: permisos | Sí (revocar y volver) |
| 3 | Driver con transacciones en Workers, o retirar Workers (sale de mantener dos runtimes) | Medio | Sí, con feature flag |
| 4 | `trip_id` en `days` y `activities`: columna nullable, backfill por lotes, `NOT NULL` con `NOT VALID` y después `VALIDATE`, FK compuesta | Medio: locks | Sí |
| 5 | RLS en modo sombra sobre `trips` y `trip_collaborators`, después sobre el resto (ver Innovación) | Medio | Sí (`DISABLE ROW LEVEL SECURITY`) |
| 6 | Portadas a object storage con lectura doble (primero storage, después bytea), copia en background y borrado de la columna | Bajo | Sí hasta el `DROP` |

## Innovación

### Idea principal: Row-Level Security atada a la identidad del request

**Idea.** Pasar la regla "sólo el dueño o un colaborador aceptado con el rol adecuado puede leer o escribir este viaje" de `resolveChain` (código) a políticas RLS de Postgres. Cada request fija `app.user_id` con `set_config(..., true)` al empezar su transacción, y la base filtra cada `SELECT`, `UPDATE` y `DELETE`.

**Base teórica.**
- PostgreSQL, "Row Security Policies" (docs, cap. 5.9) y `CREATE POLICY`.
- El patrón de Supabase y PostgREST: claims del JWT expuestos con `request.jwt.claims` y `current_setting()`.
- Defensa en profundidad: OWASP ASVS v4 V4.1.3 y V4.2.1 (control de acceso aplicado en una capa confiable, por objeto).

**Cómo se aplica acá.**
- **Cierra DB-03.** La verificación pasa a ser parte de la misma sentencia que escribe, sin ventana.
- **Una sola regla.** Sirve para las 15 tablas hijas en lugar de una cadena de joins por ruta.
- **Contiene una inyección SQL** dentro de los viajes de la persona.
- **Viene casi gratis** porque ya existe la tabla `access.ts`, que mapea acción a rol. Requiere las etapas 2 a 4 del plan: un rol no dueño, transacciones en todos los runtimes y `trip_id` en las tablas hijas.

Las rutas públicas (link público y feed `.ics`) siguen funcionando con una política aparte que admite el acceso por `public_slug` o por token cuando `app.user_id` está vacío, o con una función `SECURITY DEFINER` acotada.

**Primer experimento** (en una base scratch, no en el stack compartido: `createdb rls_lab` y `drizzle-kit migrate` hasta 0034):
```sql
-- 1) Rol de app sin privilegios de dueño
CREATE ROLE rls_app LOGIN PASSWORD 'lab';
GRANT USAGE ON SCHEMA public TO rls_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON trips, trip_collaborators, destinations TO rls_app;

-- 2) Función estable de acceso (se planifica como InitPlan, una vez por sentencia y no por fila)
CREATE FUNCTION app_uid() RETURNS int LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.user_id', true), '')::int $$;

CREATE FUNCTION app_can(trip int, need text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM trips t WHERE t.id = trip AND t.user_id = app_uid())
      OR EXISTS (SELECT 1 FROM trip_collaborators c
                  WHERE c.trip_id = trip AND c.user_id = app_uid() AND c.status = 'accepted'
                    AND (need = 'read' OR c.role = 'editor'))
$$;

-- 3) Políticas
ALTER TABLE trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE destinations ENABLE ROW LEVEL SECURITY;
CREATE POLICY trips_read  ON trips FOR SELECT USING (app_can(id, 'read'));
CREATE POLICY trips_write ON trips FOR UPDATE USING (user_id = app_uid()) WITH CHECK (user_id = app_uid());
CREATE POLICY dest_read   ON destinations FOR SELECT USING (app_can(trip_id, 'read'));
CREATE POLICY dest_write  ON destinations FOR ALL USING (app_can(trip_id, 'edit')) WITH CHECK (app_can(trip_id, 'edit'));

-- 4) Prueba: como rls_app
BEGIN; SELECT set_config('app.user_id', '2', true);
SELECT id FROM trips;                                  -- sólo los propios y compartidos
UPDATE destinations SET city_name = 'x' WHERE id = 1;  -- 0 filas si no es editor
COMMIT;

-- 5) Costo
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM destinations WHERE trip_id = 1;
```
En Drizzle (pg), un middleware de Hono abre la transacción y fija la identidad:
```ts
await db.transaction(async (tx) => {
  await tx.execute(sql`SELECT set_config('app.user_id', ${String(userId)}, true)`);
  c.set('db', tx); await next();
});
```
Con Neon HTTP la misma idea funciona con `db.batch([...])`, que es una transacción no interactiva, si `set_config` es la primera sentencia del lote.

Para dar el experimento por exitoso:
- la suite actual pasa con RLS activo;
- un test nuevo prueba que un editor removido entre la verificación y la escritura no escribe;
- `EXPLAIN` muestra que `app_can` se evalúa una vez por sentencia.

**Riesgo.**
- **Rendimiento.** Una política mal escrita se evalúa por fila; se mitiga con `STABLE`, `trip_id` desnormalizado e índices.
- **Conexiones compartidas.** Si un `SET` (sin `LOCAL`) se queda pegado a una conexión del pool, la identidad se filtra a otro request; por eso sólo `set_config(..., true)` dentro de una transacción, y un test que lo verifique.
- **Bypass por dueño.** Si la app sigue siendo dueña de las tablas, RLS se ignora en silencio; hay que hacer la etapa 2 o usar `FORCE ROW LEVEL SECURITY`.
- **Depuración.** Más difícil: "0 filas" en lugar de 403, así que la app debe distinguir "no existe" de "no podés", como ya hace `resolveChain`.

### Ideas secundarias (por valor decreciente)

1. **Colaboración en tiempo real con logical replication.** Con `itinerary_events` (Propuestas, punto 6) y `LISTEN/NOTIFY`, o un slot `pgoutput` consumido por el backend, los cambios de un editor llegan por SSE a los demás miembros.

   El paso siguiente es sync local-first: ElectricSQL ("shapes" sobre logical replication) o Zero sincronizan subconjuntos de filas por viaje al cliente, y la app funciona offline en el avión, que es justo donde un itinerario se necesita.

   Las dos soluciones hacen el filtrado por usuario fuera de Postgres, así que RLS no les sirve directamente. Por eso la regla de acceso tiene que vivir en un solo lugar (`app_can`) y reutilizarse.

   Primer experimento: un trigger `AFTER INSERT OR UPDATE OR DELETE` en `activities` que hace `pg_notify('trip_' || trip_id, json_build_object('op', TG_OP, 'id', NEW.id)::text)`, y un endpoint SSE que hace `LISTEN`.

2. **Cifrado de columnas sensibles** (`transits.reference_code`, notas, token del feed si se mantiene visible). Se haría con cifrado envolvente en la app: AES-GCM con una DEK por viaje, envuelta por una KEK fuera de la base (KMS, o el `.env` sólo en Node). `pgcrypto` deja la clave en la sesión de la base, así que no conviene.

   Protege dumps y backups (M3), que son el vector más probable acá. El costo es que esas columnas dejan de poder buscarse.

3. **PostGIS** (`geography(Point, 4326)` en lugar de `lat`/`lng numeric`), con índice GiST. Habilita "actividades cerca del hotel", la ruta sugerida por distancia y el clustering en el mapa. Además, derivar la zona IANA de un punto (DB-17) se resuelve con una tabla de polígonos de husos (timezone-boundary-builder).

## Manifiesto de cobertura

Leí cada archivo completo, línea por línea, salvo donde se indica otra cosa.

| Archivo | Líneas |
|---|---|
| backend/drizzle.config.ts | 12 |
| backend/src/db/schema.ts | 727 |
| backend/src/db/README.md | 188 |
| backend/src/db/index.ts | 128 |
| backend/src/db/pg-errors.ts | 53 |
| backend/src/db/preflight-cli.ts | 47 |
| backend/src/db/preflight.ts | 138 |
| backend/src/db/retry.ts | 56 |
| backend/src/db/schema-guard.ts | 237 |
| backend/src/db/seed.ts | 677 |
| backend/src/db/migrations/*.sql (35 archivos, 0000 a 0034) | 1.007 |
| backend/src/db/migrations/meta/_journal.json | 251 |
| backend/src/db/migrations/meta/0003_snapshot.json | 612 |
| backend/src/db/migrations/meta/0004_snapshot.json a 0007_snapshot.json (ver nota) | 2.630 |
| backend/src/db/queries/access.ts | 52 |
| backend/src/db/queries/activities.ts | 261 |
| backend/src/db/queries/budget.ts | 143 |
| backend/src/db/queries/calendar.ts | 149 |
| backend/src/db/queries/collab-notices.ts | 98 |
| backend/src/db/queries/collaborators.ts | 332 |
| backend/src/db/queries/covers.ts | 120 |
| backend/src/db/queries/credential-lease.ts | 26 |
| backend/src/db/queries/days.ts | 110 |
| backend/src/db/queries/destinations.ts | 211 |
| backend/src/db/queries/email-invitations.ts | 55 |
| backend/src/db/queries/idempotency.ts | 121 |
| backend/src/db/queries/import.ts | 132 |
| backend/src/db/queries/invitation-blocks.ts | 100 |
| backend/src/db/queries/otp.ts | 193 |
| backend/src/db/queries/ownership.ts | 174 |
| backend/src/db/queries/transfers.ts | 189 |
| backend/src/db/queries/transits.ts | 158 |
| backend/src/db/queries/trips.ts | 409 |
| backend/src/db/queries/users.ts | 272 |
| backend/src/db/queries/versioning.ts | 45 |
| backend/src/auth/collab-notice.ts | 93 |
| backend/src/auth/jwt-test-fixtures.ts | 97 |
| backend/src/auth/keycloak-admin.ts | 541 |
| backend/src/auth/keycloak.ts | 434 |
| backend/src/auth/mask-email.ts | 12 |
| backend/src/auth/otp-core.ts | 140 |
| backend/src/auth/otp-email.ts | 260 |
| backend/src/auth/password-policy.ts | 34 |
| backend/src/auth/pending-recovery.ts | 54 |
| backend/src/auth/security-notice.ts | 188 |
| backend/src/email/collab-notice.ts | 143 |
| backend/src/email/layout.ts | 267 |
| backend/src/email/otp-message.ts | 119 |
| backend/src/email/otp-token-header.ts | 38 |
| backend/src/email/security-notice.ts | 346 |
| backend/src/email/smtp.ts | 430 |
| backend/src/account/deletion.ts | 268 |
| backend/src/account/export.ts | 305 |
| backend/src/account/orphans.ts | 52 |
| backend/src/account/sweeper.ts | 145 |
| backend/src/calendar/ics.ts | 443 |
| backend/src/sweep-accounts.ts (entrada del sweeper, fuera del alcance nominal) | 20 |
| **Total** | **14.542** |

**Nota sobre los snapshots.** `0003_snapshot.json` lo leí completo. Los de 0004 a 0007 (634, 650, 665 y 681 líneas) los revisé a través de los diffs entre snapshots consecutivos más la búsqueda puntual de índices (DB-01). Son JSON generado por la herramienta y casi idéntico entre versiones.

**Lectura complementaria (fuera del alcance, sólo para confirmar hallazgos):**
- `middleware/user.ts` (`isTokenRevoked`), `node/config.ts` (validación de `OTP_SECRET`) y `routes/trips.ts:950-985`. Esta última confirma que la ruta impide mover una actividad al mismo día, así que descarté un hallazgo candidato sobre `moveActivityToDay`.
- `deploy/selfhost/postgres/init/10-create-databases.sh` (roles), `deploy/selfhost/scripts/purge-events.sh` (sólo la referencia) y `backend/package.json` (scripts).

**Base local (sólo lectura, con `default_transaction_read_only=on`):**
- índices (`pg_index`);
- FKs sin índice;
- constraints no validados (no hay ninguno);
- triggers (3, BIZ-07);
- RLS (ninguna tabla);
- rol actual;
- timeouts;
- tipos de columnas;
- `EXPLAIN` de la búsqueda de email (DB-08).

**Fuera del alcance:**
- **35 archivos de test** (`*.test.ts` y `__tests__`) dentro de las carpetas del alcance: el brief pide sólo código que no sea test.
- **Twin del front** `frontend/src/modules/icsExport.ts`: es de otra área; `ics.ts` declara que la salida es idéntica byte a byte.
- **Rutas HTTP en general**: las revisa el área de API. Sólo las leí donde hizo falta confirmar un guard.
