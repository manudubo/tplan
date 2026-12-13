# Backend API (Hono, rutas, middleware, validación, runtime Node/Workers)

Revisé las 8.108 líneas que entran en el alcance (59 archivos, sin contar tests), con `tsc --noEmit` en verde, probes de los schemas zod, un dump de las 86 rutas montadas, un micro-benchmark de `createDb` y llamadas `curl` al backend local (sólo localhost).

En seguridad, el backend está por encima del promedio:
- Authz por rol centralizada, con 404 en lugar de 403 para no confirmar que el objeto existe.
- If-Match/428 con UPDATE guardado por `version`.
- Recovery anti-enumeración, logger con scrubbing, CORS fail-closed y validación de config al boot.

Los problemas que quedan son de bordes:
- La rama de recovery para usuarios de la app no ata el reset al sujeto de Keycloak (la rama "pending" sí).
- Los campos de texto libre y las URLs no tienen límite, ni en zod ni en la base, y no hay cuotas por trip.
- En Workers, sin las variables de IP confiable, todo el rate limit colapsa en un único bucket `ip:unknown`.
- Cada recovery anónimo pega dos veces contra el Admin API de Keycloak y alimenta la alerta de anomalía.
- Postgres no tiene `statement_timeout`.

El resto es deuda de consistencia de API y de capas:
- Dos formatos de error de validación.
- Mezcla de códigos y mensajes en `error`.
- No hay paginación, versionado ni `Location`.
- `trips.ts` tiene 1.508 líneas.
- Helpers duplicados y un `drizzle()` nuevo por request.

Recomiendo:
- Quedarse en Hono sobre Node.
- Bajar Workers a "no soportado" o a "best effort" con su propia config validada.
- Migrar por fases a errores RFC 9457 y OpenAPI generado desde zod.

Conteo: 0 críticos, 0 altos, 5 medios, 14 bajos, 7 info.

## Hallazgos

### Crítico

Ninguno nuevo en este alcance. A4 (hono <= 4.13.15) ya figura en el informe anterior y sigue aplicando: `backend/package.json` fija `hono` 4.13.14.

### Alto

Ninguno.

### Medio

#### BE-01: El reset de recovery para usuarios de la app no está atado al sujeto de Keycloak

**Dónde:**
- `backend/src/routes/recovery.ts:224-227` es la rama app-user.
- La rama pending, en `recovery.ts:177-180`, sí pasa `expectedUserId`.
- El reset está en `backend/src/auth/keycloak-admin.ts:156-186`.

**Por qué importa:**

La rama pending llama a `resetKeycloakPassword(..., { expectedUserId: pendingSubject, ... })` y además rechaza si `user.deletion_state` está seteado. La rama de un usuario que ya existe en la app llama `resetKeycloakPassword(c.env, user.email, password, { purgeOtherCredentials })`, sin `expectedUserId`. Por eso Keycloak resetea a quien tenga **hoy** ese email, no a `user.keycloak_id`.

`users.email` sólo se sincroniza cuando la persona vuelve a entrar a la app (`upsertUser`/`refreshProfile`). Esta es la secuencia problemática:
1. A cambia su email en Keycloak y no vuelve a la app.
2. El email viejo queda libre en Keycloak y lo toma otra cuenta B.
3. Un recovery del email viejo resetea la contraseña de B, marca a A como verificado, revoca los tokens de A y le avisa al email viejo.

Por un lado, el OTP llega al buzón viejo, así que no es una toma de cuenta directa. Por otro, mezcla dos identidades: se escribe estado en A por una acción que ocurrió sobre B.

Hay un segundo problema en la misma rama: no se mira `user.deletion_state`. Se le puede cambiar la contraseña a una cuenta que está en proceso de borrado (ACC-01), algo que la rama pending sí impide.

**Cómo arreglarlo:**
```diff
-    if (!user) {
+    if (!user || user.deletion_state) {
       await getLatestUnexpiredOtp(db, 0, 'recovery');
 ...
       await resetKeycloakPassword(c.env, user.email, password, {
+        expectedUserId: user.keycloak_id,
         purgeOtherCredentials: user.email_verified_at === null,
       });
```
Con esto, `user_not_found` ya cae en la rama `recovery_unavailable` (422) que existe hoy. Conviene agregar un test con dos sujetos de Keycloak y la fila de la app con un email desactualizado.

**Esfuerzo:** S

#### BE-02: Texto libre y URLs sin límite de tamaño, y sin cuotas por trip

**Dónde:**
- `backend/src/validation/schemas.ts:117`: el `httpUrl` no tiene `.max()`.
- `:196` `trips.description` y `:260` `activities.notes` usan `text()` sin `.max()`.
- `:263` `maps_url` y `:408` `avatar_url` también quedan sin límite.
- Lo mismo `cover_image_url`.
- En la base, sólo `transits.notes` tiene `CHECK (char_length <= 2000)` (lo valida `schemas.ts:353`). Las demás columnas son `text` sin límite.

**Por qué importa:**

El probe ((entorno de la auditoría, no incluido)) aceptó:
- Notas de actividad y descripción de trip de 900 KB.
- Un `maps_url` de 100 KB.

El único freno es el límite de body global. Con la política `api` de 600 req/min por usuario, una cuenta verificada puede escribir del orden de cientos de MB por minuto en el único Postgres self-hosted. Ese texto después se multiplica en:
- `GET /trips/:id`.
- El export JSON.
- El feed ICS y la vista pública (M6).
- Los backups (M3).

Tampoco hay tope de destinos, días o actividades por trip en las rutas manuales. El import sí tiene topes (`validation/import.ts`), lo que muestra que la intención existe pero no se aplicó de forma pareja.

**Cómo arreglarlo:**
```ts
// schemas.ts
const LIMITS = { name: 200, description: 5000, notes: 5000, url: 2048 } as const;
const httpUrl = field().max(LIMITS.url).url()/* ...refine https|http existente... */;
description: text().max(LIMITS.description).nullable().optional(),
notes: text().max(LIMITS.notes).nullable().optional(),
```
Además, una migración con `CHECK (char_length(x) <= N)` (la defensa en profundidad que ya existe para transits). Las cuotas por trip, por ejemplo 60 destinos y 2.000 actividades, se chequean con `SELECT count(*)` dentro de la misma transacción del insert y responden `422 { code: 'trip_quota_exceeded' }`.

**Esfuerzo:** M

#### BE-03: En Workers, el rate limit por IP colapsa en un único bucket compartido

**Dónde:**
- `backend/wrangler.toml` (18 líneas) no define `TRUSTED_PROXY_HOPS` ni `CLIENT_IP_HEADER`.
- La documentación de esas variables está en `backend/src/middleware/client-ip.ts:8-24`.
- El bucket por defecto es `backend/src/middleware/rate-limit.ts:125-127` (`'ip:unknown'`).

**Por qué importa:**

Con `TRUSTED_PROXY_HOPS=0` (el default), `clientIp` no lee ningún header y en Workers no hay socket. Todas las políticas `byIp` (recovery, signup, geocode, client-errors, calendar feed) caen en la misma clave `ip:unknown` dentro de cada isolate. Las consecuencias:
- Un solo cliente que agota `recoveryRequestPerIp` o `calendarFeedPerIp` le deja sin servicio a todos los usuarios atendidos por ese isolate.
- A la inversa, como el store es por isolate (B4), el límite real es N veces el nominal.

El propio comentario de `client-ip.ts:24` dice qué configurar, pero `wrangler.toml` no lo hace y el boot de Workers no lo valida. El de Node sí valida su config (`node/config.ts`).

**Cómo arreglarlo:**
```toml
# wrangler.toml
[vars]
TRUSTED_PROXY_HOPS = "1"
CLIENT_IP_HEADER = "cf-connecting-ip"
```
También hay que agregar un chequeo en `index.ts`, en el primer request en Workers: si `TRUSTED_PROXY_HOPS` es 0 en un runtime sin socket, loguear `error` y responder 503 en las rutas con `byIp`, en lugar de compartir un bucket. Para límites globales de verdad en Workers, ver la sección de Innovación (Durable Objects).

**Esfuerzo:** S

#### BE-04: Un recovery anónimo amplifica las llamadas al Admin API de Keycloak y dispara la alerta de anomalía

**Dónde:**
- `backend/src/routes/recovery.ts`, rama `/request` para un email desconocido (`findRecoveryIdentity`).
- `backend/src/auth/keycloak-admin.ts`: `serviceToken` pide un token `client_credentials` nuevo en cada llamada (no hay cache).
- `noteRecoveryClientUse` en `observability/recovery-usage.ts` (umbral de 5 por hora).

**Por qué importa:**

Por cada `POST /auth/recovery/request` con un email que no está en la app, el backend:
1. Pide un token al endpoint de tokens de Keycloak.
2. Hace un `GET /admin/realms/.../users?email=` con un cliente que tiene `manage-users`.

El límite por IP (10/h) y el global acotan el volumen, pero con pocas IPs alcanza para:
- Generar carga sobre Keycloak, que comparte host con la app en self-host.
- Hacer que `recovery-usage` emita `recovery.client_anomaly` sin esfuerzo, porque cuenta lecturas como "usos" del cliente privilegiado.

Una alarma que se dispara sola entrena a ignorarla, y eso tapa el abuso real (un reset efectivo).

**Cómo arreglarlo:**
- Cachear el token del service account hasta `exp - 30 s`, en memoria y por isolate o proceso.
- Usar para el lookup un cliente distinto con sólo `view-users`. El de `manage-users` queda para `reset-password` y la limpieza de credenciales.
- En `noteRecoveryClientUse`, contar para la anomalía sólo las operaciones de escritura (`reset_password`, `delete_credential`, `logout`), con un umbral separado para lecturas.

**Esfuerzo:** M

#### BE-05: Postgres sin `statement_timeout` ni `idle_in_transaction_session_timeout`

**Dónde:** `backend/src/db/index.ts:83` (`new Pool({ connectionString, ...pgPoolOptions })`) y `:98` (`neon(...)`). La opción viene de `node/config.ts`, que tampoco la define.

**Por qué importa:**

`server.requestTimeout` (30 s) corta el socket HTTP, pero la query sigue corriendo y retiene la conexión del pool. Unos pocos requests que disparen planes lentos alcanzan para agotar el pool y tirar abajo toda la API. Algunos ejemplos: un import grande, un `reorder` con muchos ids o el export de un trip inflado por BE-02. Además, una transacción abandonada (por ejemplo la idempotencia en `routes/idempotency.ts`) puede dejar locks tomados sin límite de tiempo.

**Cómo arreglarlo:**
```ts
new Pool({
  connectionString: databaseUrl,
  ...pgPoolOptions,
  statement_timeout: 10_000,          // ms, por sesión
  idle_in_transaction_session_timeout: 15_000,
  query_timeout: 12_000,              // lado cliente
  connectionTimeoutMillis: 5_000,
});
```
O bien `ALTER ROLE app SET statement_timeout = '10s'` en la migración del rol, que también cubre a neon.

**Esfuerzo:** S

### Bajo

#### BE-06: Los proxies upstream no aplican la época de revocación ni el fence de borrado

**Dónde:** `backend/src/routes/geocode.ts:201`, `suggestions.ts:156` y `city-feed.ts:323`.

**Por qué importa:**

Estas rutas encadenan `authMiddleware` y `requireVerifiedEmail`, pero no `ensureUserProvisioned`, que es el que mira `tokens_valid_after` (RI-01) y `deletion_state` (ACC-01). Un access token emitido antes de un cambio de contraseña o de un pedido de borrado sigue usando los proxies hasta que expira. El impacto es bajo (son lecturas públicas), pero rompe la invariante "un token revocado no hace nada". El test tabla-driven sobre `app.routes` sólo cubre el gate de email.

**Cómo arreglarlo:** agregar `ensureUserProvisioned` (o un `requireLiveSession` liviano que sólo lea esas dos columnas) en las tres cadenas, y extender el test tabla-driven para que afirme las dos invariantes en todas las rutas autenticadas.

**Esfuerzo:** S

#### BE-07: `auth.ts` usa el `zValidator` de la librería y no el wrapper del proyecto

**Dónde:** `backend/src/routes/auth.ts:2` hace `import { zValidator } from '@hono/zod-validator'`. El wrapper está en `validation/validator.ts`, y `password-change.ts:2` sí lo usa.

**Por qué importa:**

Ante un error de validación, el default de la librería hace `c.json(result, 400)` con el objeto `ZodError` completo. En `otp-verify` y `email-verify/confirm` esto implica:
- El status es 400 y no 422.
- La forma del body es distinta.
- No se llama `setValidationIssues`, así que el log no registra el error.
- Se expone la estructura interna del schema.

**Cómo arreglarlo:**
```diff
-import { zValidator } from '@hono/zod-validator';
+import { zValidator } from '../validation/validator';
```
Agregar una regla de lint (`no-restricted-imports`) que prohíba `@hono/zod-validator` fuera de `validation/validator.ts`.

**Esfuerzo:** S

#### BE-08: El formato de error y la semántica HTTP son inconsistentes

**Dónde (casos concretos):**

1. `error` es a veces un mensaje para humanos ("Invalid id", `STALE_TRIP_MESSAGE` en `routes/preconditions.ts:21-24`) y a veces un código (`invalid_code`, `weak_password`). Además, a veces hay `code` y a veces no.
2. `suggestions` devuelve un array pelado y errores `{ error }` sin `success`.
3. Los 429 de OTP no mandan `Retry-After`, sólo `retryAfter` en el body: `auth.ts:63-66`, `auth.ts:122` y `password-change.ts:85`. Los 429 del middleware y de geocode (`geocode.ts:231`) sí lo mandan.
4. `GET /users/me` responde 201 cuando crea la fila (`users.ts:85`). Un GET no debería devolver 201.
5. Ningún 201 lleva `Location`.
6. Un reorder inválido es 400 con `err.message` crudo (`trips.ts:929`). Sería 409 si el conjunto de ids cambió, o 422 si está mal formado.
7. `stale_trip` es 409 cuando falla un `If-Match`. RFC 9110 §13.1.1 indica 412. Es una decisión deliberada del proyecto, pero conviene documentarla o migrarla.
8. No hay paginación: `GET /trips` devuelve todo y los gastos van hasta 1000. Tampoco hay versionado (`/api/...` sin `/v1`).
9. Hay rutas RPC mezcladas con REST: `/share/revoke`, `/activities/reorder`, `/:actId/move`, `/calendar/reset`, y `/transfer` frente a `/transfers/:tripId/accept`.

**Por qué importa:** el frontend tiene que mapear cada variante a mano, un cliente genérico no puede reintentar bien un 429 sin header, y cualquier SDK u OpenAPI futuro va a heredar estas excepciones.

**Cómo arreglarlo:** el plan está en "Propuestas", punto 2 (RFC 9457 con fase de compatibilidad). Como pasos inmediatos:
- Mandar `Retry-After` en todo 429.
- `GET /users/me` siempre 200.
- `Location` en los 201.
- Reorder inválido como `409 { code: 'ordering_mismatch' }`.

**Esfuerzo:** M

#### BE-09: Capas salteadas y duplicación de helpers

**Dónde:**
- `trips.ts:1020-1034` consulta el hotel con drizzle directo, aunque existe `getHotelByDestination` en `db/queries`.
- `trips.ts` tiene unos 70 `parseId` con unos 40 bloques casi idénticos de respuesta 400.
- `ownedTrip` está duplicado en `budget.ts:59` y `calendar-link.ts:59`.
- `denied` está en `trips.ts:139` y `cover.ts:90`.
- `tryAgainLater` está en `recovery.ts` y `password-change.ts`.
- `sha256Hex` está en `routes/idempotency.ts` y `db/queries/calendar.ts`.
- El mapeo de resultados de OTP a HTTP aparece 3 veces (`auth.ts` dos veces y `password-change.ts`).
- El chequeo `isTokenRevoked` + `deletion_state` se repite unas 5 veces en `users.ts`.

**Por qué importa:** cada copia es un lugar donde una corrección de seguridad se aplica a medias. BE-01 y BE-07 son ejemplos de esto.

**Cómo arreglarlo:** un helper `withTrip(action)` que resuelva `parseId`, rol y 404/403 y deje `c.var.trip` tipado; un módulo `http/errors.ts` con `tryAgainLater`, `denied` y `invalidId`; un `crypto.ts` con `sha256Hex`; y un `otpOutcomeToResponse`. Ver "Propuestas", punto 1.

**Esfuerzo:** M

#### BE-10: Tres clientes upstream, cada uno con su propio tope de lectura (o ninguno)

**Dónde:**
- `routes/geocode.ts:252-253` hace `await res.text()` y recién después chequea `text.length`. No es un tope real: lee todo, y cuenta caracteres, no bytes.
- `routes/suggestions.ts` usa `res.json()` sin ningún tope.
- Sólo `city-feed.ts` tiene `readCapped`.

**Por qué importa:** si un upstream comprometido o con un bug devuelve un cuerpo enorme, todo ese cuerpo termina en memoria del proceso. Además, cada cliente tiene su propio cache, timeout y User-Agent, y eso lleva a que se desalineen.

**Cómo arreglarlo:** sacar `readCapped` de `city-feed.ts` a `upstream/http.ts`, con una función `fetchUpstream(url, { timeoutMs, maxBytes, accept, cacheTtl })` que usen los tres.

**Esfuerzo:** S

#### BE-11: El import hace N+1 (inserts fila por fila)

**Dónde:** `backend/src/db/queries/import.ts:50-95`, que se llama desde la ruta de import en `trips.ts`.

**Por qué importa:** un import en el tope que permite `validation/import.ts` genera unos 760 statements, y alrededor de 1.400 si hay autores. Sobre `neon-http`, cada uno es un round-trip HTTP. En Node mantiene la transacción abierta varios segundos, lo que agrava BE-05.

**Cómo arreglarlo:** un insert por nivel con `.values([...]).returning({ id })`, mapeando por índice: destinos, después días, después actividades y transits.

**Esfuerzo:** M

#### BE-12: Una instancia nueva de drizzle por request

**Dónde:** `middleware/db.ts` llama a `getDb` en cada request, y `getDb` crea `drizzle(...)` cada vez.

**Por qué importa:** `drizzle()` corre `extractTablesRelationalConfig` en el constructor. El micro-benchmark ((entorno de la auditoría, no incluido)) dio unos 133 µs de CPU por llamada. No es grave en Node, pero en Workers cuenta contra el límite de CPU y no aporta nada.

**Cómo arreglarlo:** guardar la instancia en un `Map<string, Db>` indexado por `${driver}:${url}` a nivel de módulo. El pool de pg ya se reutiliza, así que no cambia la semántica.

**Esfuerzo:** S

#### BE-13: Muchas queries secuenciales por escritura

**Dónde:** las rutas de escritura de `trips.ts` y `budget.ts`.

**Por qué importa:** cada escritura hace entre 4 y 6 queries secuenciales: upsert/SELECT del usuario en `ensureUserProvisioned`, `resolveX` para el rol, `tripHasEditors`, el `UPDATE` con versión y el chequeo de schema (cacheado). En Node con un pool local no se nota. Sobre `neon-http` desde Workers son 4 a 6 round-trips de 20 a 80 ms cada uno.

**Cómo arreglarlo:**
- Fusionar la resolución del rol y la lectura del trip en una sola query con JOIN.
- Cachear el usuario aprovisionado por `sub` + `iat` durante el request.
- En Workers, usar Hyperdrive + `pg` en lugar de `neon-http`. Hyperdrive mantiene un pool cerca del origen y además soporta transacciones, con lo que desaparece el fallback no transaccional de la idempotencia.

**Esfuerzo:** M

#### BE-14: Los tokens del feed de calendario se guardan en claro

**Dónde:** `backend/src/db/queries/calendar.ts:24-98` (`token` en `tripCalendarFeeds` y lookup por igualdad).

**Por qué importa:** el token es la única credencial del feed ICS, que contiene el itinerario completo. Con M3 (backups sin cifrar), quien obtenga un dump puede suscribirse a cualquier feed activo hasta que el dueño lo rote.

**Cómo arreglarlo:**
- Guardar `token_hash = sha256(token)`, con índice único, y buscar por hash.
- Mostrar el token una sola vez, al crearlo o rotarlo.
- Como el token tiene 256 bits de entropía, alcanza con un SHA-256 simple, sin KDF.
- Para la migración, agregar la columna, hacer el backfill con `encode(digest(token,'sha256'),'hex')` y borrar la columna vieja.

**Esfuerzo:** S

#### BE-15: Las tareas en background se pierden al apagar Node

**Dónde:**
- `routes/recovery.ts:63` (`const background = new Set<Promise<void>>()`).
- `observability/app-events.ts:49` (`pending`).
- Las notificaciones de cambio de contraseña.
- `node/runtime.ts:105-125` (`gracefulShutdown`) y `server.ts:71`.

**Por qué importa:** en Workers estas tareas van a `waitUntil`. En Node quedan en Sets de módulo, y `gracefulShutdown` sólo drena los sockets HTTP y cierra los pools: no espera esos Sets. Un `SIGTERM` durante un deploy pierde mails de recovery, avisos de cambio de contraseña (PWD-NOTIFY-01) y eventos de auditoría. Peor todavía, `closeDbPools` puede correr mientras esas promesas siguen usando el pool.

**Cómo arreglarlo:** exportar `drainBackground(timeoutMs)` desde un registro común (`runtime/background.ts`), registrar ahí los tres Sets y llamarla en `gracefulShutdown` antes del `cleanup`.

**Esfuerzo:** S

#### BE-16: `/internal/signup-gate` se monta en todos los runtimes

**Dónde:** `backend/src/index.ts:53` (`app.route('/internal', signupGate)`).

**Por qué importa:**
- Con `curl` al puerto 8787, `GET /internal/signup-gate` con `X-Signup-Client` respondió 204: es alcanzable directo en el puerto del backend.
- En self-host lo protege Caddy, que sólo publica `/api` y `/auth` y sobrescribe el header.
- En Workers no hay nada delante, así que la ruta queda pública. La protección depende de la topología y no del código.

**Cómo arreglarlo:** montar la ruta sólo desde `server.ts`, o exigirle un secreto compartido (`X-Internal-Auth` comparado en tiempo constante contra una variable de entorno, sin loguearlo) y validar en el boot que esté presente.

**Esfuerzo:** S

#### BE-17: El rate limit falla abierto también en los endpoints de credenciales

**Dónde:** `backend/src/middleware/rate-limit.ts:190-191` ("fail open, loudly").

**Por qué importa:** para `api` o `geocode`, fallar abierto es razonable. Para `otpVerify`, `recoveryConfirm`, `passwordChange` y `signup` significa que, si el store falla, el brute-force del OTP queda limitado sólo por el contador de intentos en la base. El store en memoria no falla hoy, pero el código está preparado para uno compartido (B4).

**Cómo arreglarlo:** agregar un flag `failClosed: true` en las `POLICIES` de credenciales, que responda 503 con `Retry-After`.

**Esfuerzo:** S

#### BE-18: Carreras menores sin control de concurrencia

**Dónde:**
- `PUT` del hotel en `trips.ts`: cuando `existing` es null hace upsert sin `If-Match`, y dos creaciones simultáneas se pisan.
- `reorder` (`trips.ts:~900-935`) y `move` no piden `If-Match`.
- `PATCH /users/me` (preferencias) hace last-write-wins.
- `DELETE /users/me` lee un body en un DELETE, algo que algunos proxies descartan (RFC 9110 §9.3.5).

**Por qué importa:** con dos editores, un reorder concurrente se pierde sin que nadie se entere. Es justo la situación que el resto del código previene con `version`.

**Cómo arreglarlo:** reusar `requireIfMatch` en `reorder`, `move` y el hotel (con `If-None-Match: *` para crear), y pasar la confirmación del DELETE a un header o a `POST /users/me/deletion`.

**Esfuerzo:** S

#### BE-19: Detalles de validación

**Dónde:**
- `schemas.ts:221/258/287`: se acepta `lat` sin `lng` y al revés.
- `validation/budget.ts:49` (`isoDate`) no hace `.trim()`, a diferencia de `schemas.ts`.
- `reorder.ordered_ids` (`schemas.ts:271`) no tiene `.max()` ni tope int4. El probe aceptó 200.000 ids y valores mayores que int4. La base los rechaza recién en `isCompleteOrdering`, después de parsear y cargar todo.

**Cómo arreglarlo:**
```ts
.refine(v => (v.lat == null) === (v.lng == null), { message: 'lat_lng_pair' })
ordered_ids: z.array(z.number().int().positive().max(2_147_483_647)).max(2000)
```
El tope int4 es el mismo `MAX_INT4` de `validation/ids.ts`; conviene exportarlo desde ahí. A `isoDate` le falta agregar `.trim()`.

**Esfuerzo:** S

### Info

- **BE-20:** `users.ts:215-216` tiene un comentario desactualizado. Dice que export y DELETE están gateados por email verificado, pero no lo están, y es intencional según `tests/adversarial/email-verification.test.ts`. Hay que corregir el comentario.
- **BE-21:** `backend/package.json`:
  - La `description` está desactualizada.
  - Falta `engines`.
  - No declara `@types/node`, que se resuelve desde la raíz del monorepo.
  - Las versiones están atrasadas: wrangler 3, vitest 2, `@neondatabase/serverless` 0.10 y `compatibility_date = "2024-09-23"` en `wrangler.toml`.
- **BE-22:** `tsconfig.json` mezcla `types: ["@cloudflare/workers-types"]` con código que usa `node:*`. Propuesta: `tsconfig.worker.json` (incluye `index.ts`, sin tipos de Node) y `tsconfig.node.json` (`server.ts`, `node/*`), para que el compilador impida importar `node:fs` desde código compartido.
- **BE-23:** `node/config.ts` arma los bindings pasando todo `process.env` tal cual. Mejor una allow-list explícita, para que una variable inesperada no le cambie el comportamiento a la app. `KC_ADMIN_*` tampoco se valida al boot: hoy falla recién en el primer recovery con `tryAgainLater`.
- **BE-24:** el `403 reauth_required` es ad hoc. RFC 9470 (OAuth 2.0 Step-Up Authentication Challenge) define `WWW-Authenticate: Bearer error="insufficient_user_authentication", max_age=...`, y keycloak-js lo puede honrar con `prompt=login&max_age=`. Ver Innovación.
- **BE-25:** los colaboradores reciben el `user_id` interno del owner dentro del trip. No es explotable (los ids no son credenciales), pero es un identificador estable y enumerable. Conviene exponer un id opaco o nada.
- **BE-26:** no hay `/v1` ni política de deprecación (`Deprecation` y `Sunset`, RFC 9745 y RFC 8594). Mientras el único cliente sea el SPA del mismo repo alcanza, pero es requisito antes de un MCP o de clientes de terceros.

## Lo que está bien

- **IDs y entrada:**
  - `parseId` es estricto (sólo decimal canónico, `^[1-9][0-9]{0,9}$`), con tope int4, y rechaza `0x10`, `1e1`, `1.5` y `010`.
  - Se rechazan NUL y fechas año 0000.
  - Las preferencias tienen tope de profundidad y tamaño.
- **Portadas:** se normalizan, se verifican por firma de bytes y se sirven con `Content-Security-Policy: sandbox` y `nosniff`.
- **CORS:** allow-list exacta, sin `credentials`, fail-closed, con `Vary: Origin`. Lo confirmé con `curl` sobre `/api/health`.
- **Headers de seguridad:** completos. HSTS sólo cuando el request llegó por https confiable.
- **IP del cliente:** cuenta hops desde la derecha y agrupa IPv6 en /64. La documentación de las variables es excelente, aunque falte aplicarla en Workers (BE-03).
- **Rate limit:** sliding window acotada con evicción, y respuestas 429 genéricas.
- **Logs:**
  - El `request id` lo genera el servidor.
  - Se loguea el *pattern* de la ruta, nunca la query ni un path con token.
  - El logger scrubbea los parámetros de Drizzle y el `detail` de pg.
- **Errores:** el handler mapea SQLSTATE (23505, 23503, 22P02 y otros) a respuestas estables, sin filtrar mensajes crudos.
- **Recovery:**
  - Anti-enumeración real: trabajo señuelo con el mismo costo, envío en background y el mismo 202.
  - El challenge pending está atado al sujeto.
  - El OTP se consume de forma atómica.
  - El OTP se libera sólo si la falla no fue del usuario.
- **Concurrencia:** `If-Match`/428 con `UPDATE ... WHERE version = $n` e idempotencia transaccional, con un fallback documentado para neon-http.
- **Roles:**
  - La matriz rol × acción está centralizada.
  - Se responde 404 en lugar de 403 para no confirmar que un trip existe.
  - Los campos del owner se quitan para colaboradores.
  - `public_slug` sólo lo ve quien puede compartir.
- **Operación en Node:**
  - La validación de config al boot junta *todos* los problemas antes de fallar.
  - Hay graceful shutdown con barrido de keep-alive.
  - El ledger de borrados usa `fsync`.
- **Proxies upstream:** tienen timeout y `redirect: 'error'`, y el parser de RSS es seguro contra XXE.
- **Tests:** el test tabla-driven sobre `app.routes` garantiza que ninguna ruta nueva se saltee el gate de email. Es el patrón correcto para extender a BE-06.
- `tsc --noEmit` pasa en strict.

## Propuestas de mejora y modernización

### 1. Arquitectura objetivo: route, service, repository

Hoy las rutas mezclan parsing, authz, reglas de negocio y SQL (`trips.ts`, 1.508 líneas). La propuesta es separar tres capas:

```
routes/            HTTP: zod in/out, status, headers. Sin SQL.
  trips/
    index.ts       monta subrouters
    destinations.ts days.ts activities.ts hotel.ts sharing.ts transfer.ts
services/          reglas: permisos, cuotas, versionado, eventos. Sin Context de Hono.
  trip-service.ts  (recibe { db, actor, clock })
repositories/      db/queries actual, sin cambios de forma
http/
  with-trip.ts     withTrip(action) -> middleware que deja c.var.trip y c.var.role
  problem.ts       problem(c, status, type, extra)
  upstream.ts      fetchUpstream con maxBytes/timeout/cache
```

Ejemplo de `withTrip`, que elimina los 70 `parseId` y los helpers duplicados (BE-09):

```ts
export const withTrip = (action: TripAction) => createMiddleware<AppEnv>(async (c, next) => {
  const id = parseId(c.req.param('tripId'));
  if (id === null) return problem(c, 400, 'invalid-id');
  const access = await resolveTripAccess(c.var.db, id, c.var.user.id);
  if (!access || !can(access.role, action)) return problem(c, 404, 'not-found');
  c.set('trip', access.trip); c.set('role', access.role);
  await next();
});
```

Como los services no conocen Hono, se testean sin `app.request` y sirven igual para un servidor MCP (Innovación 5).

### 2. Errores RFC 9457 (`application/problem+json`), con fase de compatibilidad

```json
{ "type": "https://<dominio-api>/problems/stale-trip", "title": "Trip changed",
  "status": 412, "code": "stale_trip", "detail": "...", "instance": "/api/trips/12",
  "success": false, "error": "stale_trip" }
```

Plan en tres fases:
- **Fase 0:** un único helper `problem()` que emite RFC 9457 *más* los campos legados `success` y `error`. El frontend no se entera.
- **Fase 1:** el frontend lee `code` y `type`, y el cliente HTTP manda `Accept: application/problem+json`.
- **Fase 2:** se sacan `success` y `error`, y `stale_trip` pasa a 412, con `Deprecation` y `Sunset` durante una versión.

Los errores de zod se mapean a la extensión `errors: [{ pointer: "/name", detail }]` (JSON Pointer, como sugiere la RFC).

### 3. OpenAPI generado desde zod

Hay dos caminos:
- `@hono/zod-openapi`: `createRoute` + `app.openapi`, que convive con rutas Hono normales y permite migrar ruta por ruta.
- Migrar a zod 4 y usar `z.toJSONSchema`.

Recomiendo el primero, porque ya se usa Hono y zod 3.25 trae el subpath `zod/v4` para el salto posterior. Lo que se gana:
- `GET /api/openapi.json` sólo en dev.
- Tipos para el frontend con `openapi-typescript`.
- Contract tests con `schemathesis` contra el stack local.

Empezar por `budget.ts` (209 líneas, autocontenido) para medir el costo.

### 4. Idempotency-Key en todas las creaciones

El mecanismo de WP-11 está bien hecho, pero sólo cubre actividades y gastos. Hay que extenderlo con un middleware `idempotent()` a:
- Trips, destinos y días.
- El import (el caso más caro de duplicar).
- Transfer e invitaciones.

Hay que alinearlo con el draft IETF `draft-ietf-httpapi-idempotency-key-header`:
- 422 si se reusa la clave con otro payload.
- 409 si la operación con esa clave sigue en curso (ya existe, con `Retry-After`).

### 5. OpenTelemetry

- **Node:** `@opentelemetry/sdk-node` con instrumentación de `http` y `pg`, más `@hono/otel` para nombrar los spans con el route pattern, que el logger ya usa.
- **Propagación:** W3C `traceparent`. El `X-Request-Id` actual se guarda como atributo y se sigue devolviendo.
- **Exportación:** OTLP a un collector local (Grafana Alloy o el propio collector), sin terceros.
- **Workers:** el tracing nativo de Cloudflare o `@microlabs/otel-cf-workers`.

Las métricas mínimas:
- Latencia por ruta.
- Queries por request (para vigilar BE-13).
- Esperas del pool (BE-05).
- 429 por política.
- Uso del cliente de Keycloak (BE-04).

### 6. Plan de migración incremental

Cada paso se mergea solo y deja los tests en verde.

| Paso | Contenido | Hallazgos |
|---|---|---|
| 1 | Quick wins | BE-01, 03, 05, 07, 12, 15, 16 y 19 (todos S) |
| 2 | Límites de texto, CHECKs en la base y cuotas por trip | BE-02 |
| 3 | `http/problem.ts` (fase 0), `withTrip` y `upstream.ts`; `trips.ts` partido en subrouters sin cambiar comportamiento | BE-08, 09, 10 |
| 4 | Services para trips y budget; import en batch | BE-11, 13 |
| 5 | OpenAPI ruta por ruta; contract tests | — |
| 6 | Idempotencia generalizada; OTel | — |
| 7 | Fase 2 de errores y `/v1`, sólo si aparece un segundo cliente (MCP, app nativa) | — |

### 7. Alternativas de framework y runtime: recomendación

**Framework.**
- **Hono:** se queda.
  - Es portable entre Node, Bun, Deno y Workers.
  - Middleware tipado y `app.request` para tests.
  - El ecosistema `@hono/zod-openapi` y `@hono/otel` cubre lo que falta.
  - La única deuda es seguir los parches de seguridad (A4).
- **Fastify:** tiene mejor ecosistema de plugins, validación por JSON Schema y OpenAPI maduros. Pero obliga a reescribir 86 rutas y los middlewares, y pierde Workers. No compensa.
- **Elysia:** muy rápido y con tipos end-to-end, pero atado a Bun y con API menos estable. Mal riesgo para un proyecto de un solo mantenedor.
- **NestJS:** DI y módulos que hoy no hacen falta, más peso y más ceremonia. Las capas del punto 1 dan el 80 % del beneficio sin el framework.

**Runtime.**
- **Node 22 LTS:** se queda como runtime primario. Es el que corre en producción (self-host detrás de Caddy) y el que tiene `pg`, `fsync` del ledger y graceful shutdown.
- **Bun:** se podría correr el mismo Hono sin cambios para tests más rápidos, pero no lo recomiendo en producción por las diferencias de `node:` y de `pg` hasta que haya una necesidad.
- **Deno 2:** interesante por los permisos (`--allow-net=` limitado a Keycloak y a los upstreams), pero el beneficio no justifica la migración.
- **Cloudflare Workers:** recomiendo **degradarlo explícitamente**. Hoy es un segundo target con config no validada (BE-03), `neon-http` sin transacciones, rate limit por isolate (B4), un `/internal` público (BE-16) y un tsconfig mezclado (BE-22). Hay dos opciones:
  - **(a)** Declararlo no soportado y sacar `wrangler.toml` del flujo principal. Es lo que recomiendo mientras la producción sea self-host.
  - **(b)** Mantenerlo como target de primera clase con Hyperdrive + `pg`, Durable Objects para rate limit y validación de config al primer request.

  Mantenerlo en el estado intermedio actual es lo único que no recomiendo.

## Innovación

### 1. DPoP (RFC 9449) en el resource server

- **Base teórica:** RFC 9449 ata el access token a una clave del cliente (`cnf.jkt`). Cada request lleva un JWT `DPoP` firmado con `htm`, `htu`, `iat` y `jti`. Un token robado (XSS, logs, extensiones) no sirve sin la clave privada, que puede ser una `CryptoKey` no extraíble en IndexedDB.
- **Aplicación en el repo:** Keycloak soporta DPoP desde la versión 23. `middleware/auth.ts` ya verifica el JWT y sólo le falta: verificar el header `DPoP`, comparar `jkt` y llevar un cache de `jti` con TTL de 60 s (el mismo patrón de sliding window de `rate-limit.ts`).
- **Primer experimento:**
  1. En el Keycloak local (:8280), activar "DPoP bound access tokens" para el cliente del SPA en un realm de prueba.
  2. Escribir en (entorno de la auditoría, no incluido) un middleware `verifyDpop` con `jose` (`calculateJwkThumbprint`, `jwtVerify` con la `jwk` embebida).
  3. Probarlo con `app.request` usando un token DPoP y otro Bearer.
  4. Medir el costo en µs por request.
- **Riesgo:** `keycloak-js` no implementa DPoP de forma nativa, así que hay que generar la prueba en el `fetch` del SPA. Los relojes desfasados obligan a una ventana de `iat`. Un `jti` cacheado por proceso no protege entre réplicas, lo que no aplica hoy porque hay un solo nodo.

### 2. Step-up de autenticación (RFC 9470) en lugar de `403 reauth_required`

- **Base teórica:** RFC 9470 define `WWW-Authenticate: Bearer error="insufficient_user_authentication", acr_values="...", max_age=300`. El cliente reautentica con esos parámetros, y el servidor verifica `auth_time` y `acr` en el token nuevo.
- **Aplicación en el repo:** las operaciones sensibles (borrar la cuenta, exportar, transferir un trip, cambiar la contraseña) hoy usan un 403 propio. Con la RFC, la política queda declarativa, por ejemplo `requireRecentAuth({ maxAge: 300, acr: 'otp' })`.
- **Primer experimento:** un middleware que lea `auth_time` del JWT ya verificado y devuelva 401 con el header de la RFC, aplicado sólo a `DELETE /users/me`. En el SPA, interceptar ese 401 y llamar `keycloak.login({ maxAge: 300 })`.
- **Riesgo:** bajo. El mayor es de UX: que el SPA entre en un loop de reautenticación si `auth_time` no viaja en el token (hay que configurar el mapper en Keycloak).

### 3. Tokens por trip con Rich Authorization Requests (RFC 9396)

- **Base teórica:** RFC 9396 permite pedir `authorization_details: [{ type: "trip", trip_id: 12, actions: ["read"] }]`. Esto da tokens de mínimo privilegio que se pueden auditar.
- **Aplicación en el repo:**
  - El link público y el feed ICS hoy son tokens opacos con permiso total de lectura del trip. Con RAR, o con un JWT propio firmado y con ese mismo claim, se pueden emitir links con alcance y vencimiento: sólo un día, sin notas (atiende M6), o sólo el calendario.
  - Es también la base de autorización del servidor MCP (idea 5).
- **Primer experimento:**
  1. Definir el tipo `trip_access` y emitir desde el backend un JWT EdDSA con `authorization_details` para el ICS.
  2. Verificarlo en la ruta de calendar en lugar del lookup por igualdad (atiende BE-14).
  3. Comparar revocación (lista de `jti` revocados) contra el token opaco hasheado.
- **Riesgo:** los tokens autocontenidos complican la revocación inmediata. Mitigarlo con vencimientos cortos y una época por trip (`trip.share_epoch` dentro del token).

### 4. HTTP Message Signatures (RFC 9421) para el feed ICS y las llamadas server-to-server

- **Base teórica:** RFC 9421 firma componentes del request o la response (`@method`, `@target-uri` y `content-digest`, este último de RFC 9530) con `Signature-Input` y `Signature`. Así se puede verificar la integridad y el origen de forma independiente de TLS.
- **Aplicación en el repo:**
  - La llamada interna Caddy → `/internal/signup-gate` (BE-16) podría ir firmada en lugar de depender de la topología.
  - Las responses del ICS o del export podrían ir firmadas, para que un import posterior verifique que el archivo salió de esta instancia y no fue editado.
- **Primer experimento:** firmar con HMAC-SHA256 (`alg: hmac-sha256` del registro de la RFC) las requests a `/internal/signup-gate` desde un script local y verificarlas en el middleware. Medir el costo y probar el replay con `created` y `expires`.
- **Riesgo:** la canonicalización tiene bordes (headers repetidos, proxies que reescriben). Caddy necesitaría un plugin o un sidecar para firmar.

### 5. Servidor MCP sobre la API, con scopes

- **Base teórica:** la especificación de Model Context Protocol (revisión 2025-06-18) define tools tipadas con JSON Schema y autorización OAuth 2.1 con el servidor MCP como resource server, incluyendo RFC 9728 (Protected Resource Metadata) y RFC 8707 (resource indicators).
- **Aplicación en el repo:** con la capa de services (Propuesta 1) y los schemas zod, se puede exponer `list_trips`, `get_itinerary`, `add_activity` y `move_activity` como tools MCP sobre streamable HTTP. Los permisos se reutilizan tal cual: rol × acción, más los tokens por trip de la idea 3. Keycloak hace de authorization server.
- **Primer experimento:**
  1. Un servidor MCP de solo lectura en el scratch, con `@modelcontextprotocol/sdk` (si ya está disponible, porque no instalo paquetes) o con JSON-RPC a mano.
  2. Una sola tool, `get_itinerary(trip_id)`, que llame al service con un `actor` derivado del token.
  3. Correrlo contra el Postgres de tests.
- **Riesgo:**
  - Inyección de prompts a través de las notas de actividades: el texto del usuario llega al agente, así que hay que marcarlo como dato.
  - Escrituras hechas por agentes: hay que exigir `Idempotency-Key` y `If-Match`, que el diseño ya tiene.
  - La spec todavía está en evolución.

### 6. Itinerario local-first con CRDT o event sourcing

- **Base teórica:** "Local-first software" (Kleppmann, Wiggins, van Hardenberg y McGranaghan, Onward! 2019), y los CRDT de secuencia (RGA, Fugue, Weidner y Kleppmann 2023) que usan Automerge y Yjs. Un reorder concurrente de actividades, que hoy se pierde (BE-18) o da 409, se fusiona sin conflicto.
- **Aplicación en el repo:**
  - Hay una cola de cambios en el frontend y `version` por trip.
  - El paso intermedio es event sourcing del itinerario: una tabla `trip_events (trip_id, seq, actor, type, payload)` como fuente de verdad, y las tablas actuales como proyecciones.
  - Eso da historial y deshacer, y alimenta el `app_events` de auditoría.
- **Primer experimento:** modelar sólo el orden de actividades de un día como lista Automerge. En el scratch, simular dos clientes que hacen `move` concurrentes offline y comparar el resultado con el `reorder` actual (409 o last-write-wins). Medir el tamaño del documento con 200 actividades.
- **Riesgo:** costo alto. Cambia el modelo de datos, complica la autorización por campo y el borrado de datos personales (GDPR) en un log inmutable. Sólo vale la pena si la edición colaborativa offline es un objetivo de producto.

### 7. Rate limiting coherente en el edge con Durable Objects (o un store compartido)

- **Base teórica:** el algoritmo GCRA (Generic Cell Rate Algorithm, ITU-T I.371) necesita un solo timestamp por clave y es exacto. Un Durable Object por clave da consistencia fuerte en Workers.
- **Aplicación en el repo:** resuelve B4 y BE-03 en Workers. En Node, el mismo GCRA sobre Postgres (`UPDATE ... RETURNING`) o sobre Valkey, detrás de la interfaz `RateLimitStore` que `rate-limit.ts` ya define.
- **Primer experimento:** implementar `GcraStore` en memoria y compararlo con la sliding window actual en los tests existentes de `rate-limit.test.ts`. Después, una versión sobre Postgres con `INSERT ... ON CONFLICT DO UPDATE`, midiendo la latencia contra el Postgres local.
- **Riesgo:** un store compartido agrega una dependencia en la ruta crítica. Por eso hay que definir fail-open o fail-closed por política (BE-17).

### 8. Caché condicional fuerte (RFC 9110 / RFC 9111) para los GET de trips

- **Base teórica:** el `ETag` fuerte derivado de `version` ya existe para `If-Match`. Usarlo también con `If-None-Match` permite responder `304 Not Modified` y ahorrar serialización y ancho de banda en el polling del SPA.
- **Aplicación en el repo:** `GET /trips/:id` y sus subrecursos, con `Cache-Control: private, no-cache` y `ETag: "<trip_id>-<version>"`.
- **Primer experimento:** agregar el manejo de `If-None-Match` en una ruta y medir con `curl` contra :8787 el ahorro en bytes y tiempo para un trip grande.
- **Riesgo:** bajo. Hay que asegurar que todo cambio que afecte la respuesta incremente `version`, incluidos colaboradores, hotel y portada. Si no, se sirve contenido viejo.

## Manifiesto de cobertura

Leí completos, línea por línea, los 59 archivos del alcance. Los tests se usaron sólo para entender la intención y no se cuentan.

| Archivo | Líneas |
|---|---|
| src/config/deploy-defaults.ts | 29 |
| src/config/environment.ts | 19 |
| src/config/verified-email.ts | 28 |
| src/middleware/auth.ts | 65 |
| src/middleware/client-ip.ts | 123 |
| src/middleware/cors.ts | 118 |
| src/middleware/db.ts | 69 |
| src/middleware/errors.ts | 107 |
| src/middleware/rate-limit.ts | 291 |
| src/middleware/request-context.ts | 93 |
| src/middleware/security.ts | 58 |
| src/middleware/user.ts | 100 |
| src/middleware/verified-email.ts | 66 |
| src/node/account-sweep.ts | 111 |
| src/node/bootstrap.ts | 37 |
| src/node/config.ts | 341 |
| src/node/deletion-ledger.ts | 50 |
| src/node/mail-test.ts | 124 |
| src/node/runtime.ts | 125 |
| src/observability/app-events.ts | 148 |
| src/observability/client-errors.ts | 51 |
| src/observability/logger.ts | 148 |
| src/observability/recovery-usage.ts | 127 |
| src/routes/auth.ts | 159 |
| src/routes/budget.ts | 209 |
| src/routes/calendar-link.ts | 106 |
| src/routes/calendar.ts | 98 |
| src/routes/city-feed.ts | 350 |
| src/routes/client-errors.ts | 60 |
| src/routes/cover.ts | 163 |
| src/routes/geocode.ts | 268 |
| src/routes/health.ts | 64 |
| src/routes/idempotency.ts | 92 |
| src/routes/index.ts | 54 |
| src/routes/password-change.ts | 169 |
| src/routes/preconditions.ts | 63 |
| src/routes/public.ts | 60 |
| src/routes/recovery.ts | 264 |
| src/routes/signup-gate.ts | 77 |
| src/routes/suggestions.ts | 193 |
| src/routes/trips.ts | 1508 |
| src/routes/users.ts | 299 |
| src/types/index.ts | 179 |
| src/validation/budget.ts | 86 |
| src/validation/cover-image.ts | 129 |
| src/validation/ids.ts | 16 |
| src/validation/import.ts | 105 |
| src/validation/schemas.ts | 498 |
| src/validation/validator.ts | 40 |
| src/index.ts | 70 |
| src/server.ts | 87 |
| src/dev.ts | 64 |
| src/mail-test.ts | 16 |
| src/sweep-accounts.ts | 20 |
| package.json | 44 |
| tsconfig.json | 24 |
| vitest.config.ts | 16 |
| wrangler.toml | 18 |
| drizzle.config.ts | 12 |
| **Total (59 archivos)** | **8108** |

Suma verificada con `wc -l` (7.737 líneas en los directorios y 371 en los archivos sueltos y de configuración). No quedó ningún archivo del alcance sin leer.

Leídos como contexto, fuera del alcance y sin contar:
- `backend/src/db/index.ts` y `backend/src/db/queries/{users,calendar,import,idempotency,activities,trips,access}.ts`.
- `backend/src/auth/keycloak-admin.ts`.
- `deploy/selfhost/caddy/snippets.caddy`.
- `backend/tests/adversarial/email-verification.test.ts`.

Para evitar paths largos, la tabla omite el prefijo; todas las rutas son relativas a `backend/`.
