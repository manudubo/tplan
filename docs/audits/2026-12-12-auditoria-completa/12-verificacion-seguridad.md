# Verificación de seguridad en vivo (stack local)

Verifiqué en vivo, contra la copia local (backend :8787, frontend :5173, Keycloak :8280, Postgres y sink de mail locales), los controles de autorización, colaboración, link público, concurrencia, validación, configuración y autenticación. Usé dos cuentas propias (qa-a y qa-b), registradas por el mismo camino que `tests/e2e/real-stack-journeys.spec.ts`: alta con passkey (autenticador virtual de Chromium) y código de verificación leído del sink. Al final las borré con el flujo de borrado de cuenta de la app. Los pedidos fueron secuenciales, sin ráfagas, y no reinicié el stack.

- **El aislamiento entre usuarios es sólido.** Las 48 rutas que reciben ids de A, llamadas con el token de B, respondieron 404. Las 20 combinaciones mixtas (el trip de B en la ruta y un hijo de A) dieron 404/422/400. Los datos de A quedaron intactos.
- **La autenticación es sólida.** 77 rutas privadas por 6 variantes de token (sin token, basura, firma alterada, payload alterado, `alg: none` y vencido) dieron 462 de 462 respuestas 401, todas con `WWW-Authenticate`.
- **BE-01 queda confirmado en vivo.** Un recovery del email de la fila A le puso contraseña a otra identidad de Keycloak (B) y le cerró las sesiones. Sobre A dejó escrito el estado de la operación: tokens revocados y cuenta verificada.
- **B1 queda confirmado y ampliado.** Los DELETE ignoran `If-Match` aunque el cliente lo mande. Un editor borró una actividad con un ETag viejo y un destino (que borra en cascada sus días y actividades) recién editado por el dueño. `PATCH /trips/:id` y `PATCH /expenses/:id` aceptan `If-Match: "999"` y lo ignoran en silencio.
- **BE-02 queda confirmado.** Se aceptan `description` y `notes` de 900 KB, y `maps_url` y `avatar_url` de 100 KB.
- **Hallazgo nuevo:** los colaboradores ven el email de los demás miembros, porque el "nombre visible" cae en el email cuando el registro usa el email como username.
- **El escape de HTML funciona.** Puse payloads en 12 campos y revisé 8 vistas (app y vista pública). Nada se ejecutó ni se convirtió en markup.
- **DB-03 no se puede comprobar en vivo**, porque hacen falta pedidos concurrentes y las reglas los excluyen. Lo confirmo leyendo el código. La variante con `Idempotency-Key` que plantea DB-03 queda descartada en vivo.

## Tabla de verificaciones

| # | Verificación | Resultado | Evidencia breve |
|---|---|---|---|
| 1 | Aislamiento entre usuarios (B contra recursos de A) | **Pasa** | 48/48 rutas con ids de A dieron 404. 20/20 combinaciones mixtas dieron 404, 422 (paradas de transit o `transit_id` ajenos) o 400 (reorder con ids ajenos). Un snapshot de A (trip, hotel, legs, budget, gastos, ETag de portada, estado del calendario) quedó igual. Reusar un `Idempotency-Key` entre cuentas no cruza respuestas |
| 2a | Colaborador lector | **Pasa** (con SV-05) | 37/37 escrituras y acciones de dueño dieron 403 `insufficient_role`. Lee el trip, el hotel y la portada. `reference_code` y `price_*` no aparecen |
| 2b | Colaborador editor | **Pasa** | Edita contenido. Sin `If-Match` recibe 428. 22/22 acciones de dueño dieron 403: borrar trip, editar datos del trip, compartir, revocar, colaboradores, transfer, budget, gastos, portada, calendario. Lo que manda en `reference_code` y en el precio se descarta |
| 2c | Colaborador quitado | **Pasa** | El pedido siguiente ya da 404 (lectura, portada, escritura, replay con `Idempotency-Key`). `/trips/shared` deja de listar el trip |
| 3 | Link público y su revocación | **Pasa** la revocación. **Expone** lo que reportó M6 | Expone descripción, notas de actividades, hotel (nombre, fechas, URL) y notas de transit. No expone `reference_code`, precio, gastos, emails ni `user_id`. Después de revocar, el slug viejo da 404 (trip y portada). Re-compartir genera un slug nuevo. Pasar a privado también rota el slug. Feed ICS: reset y apagado dan 404 de inmediato |
| 4 | Concurrencia (ETag / If-Match) | **Pasa parcial / falla** | Mismo `If-Match` dos veces: la segunda da 409 `stale_trip` en actividad, destino, hotel y transit. **Falla** en: todos los DELETE (B1/SV-02), `PATCH /trips/:id` y `PATCH /expenses/:id` (SV-03), reorder y move |
| 5a | Tamaños máximos | **Falla** (BE-02) | Los nombres cortan bien en 255 (256 da 422) y el texto en blanco da 422. Pero `description`, `notes`, `maps_url` y `avatar_url` no tienen tope: el único freno es el límite global de 1 MB (1,1 MB da 413) |
| 5b | Portada: tipo y tamaño | **Pasa** | Se aceptan WebP y JPEG. PNG, SVG, tipo cruzado y SVG declarado como JPEG dan 415. Más de 120 KB da 413 `cover_too_large` (más de 1 MB da el 413 genérico). 4000x100 px da 422. Vacío da 400. JPEG truncado y HTML entre marcadores JPEG dan 422. Se sirve con `nosniff`, CSP `sandbox` y `Content-Disposition: inline` |
| 5c | HTML en textos, mirando el DOM | **Pasa** | 12 campos con `<img onerror>`, `<script>` y `<svg onload>`: `__xss` nunca se seteó, no hubo diálogos, no quedaron nodos inyectados y el texto se vio literal. Vistas: `trip.html` (vista general y de ciudad, con popups del mapa abiertos), `trip-edit.html` (ruta y presupuesto), `dashboard.html` y la vista pública `trip.html?slug=` (vista general y de ciudad) |
| 6a | Headers de seguridad (API) | **Pasa** | CSP `default-src 'none' … sandbox`, XFO DENY, nosniff, `Referrer-Policy: no-referrer`, Permissions-Policy, COOP, `no-store` cuando hay token, también en 404 y preflight. HSTS sólo sobre HTTPS, que es lo esperado en local |
| 6b | CORS | **Pasa** | Con origin no permitido, `null` o `localhost:5173.evil…` no se emite `Access-Control-Allow-Origin` (tampoco en preflight). El origin permitido recibe un ACAO exacto y no hay `Allow-Credentials` |
| 6c | Cookies y almacenamiento | **Pasa** | La API no emite cookies. Ningún JWT queda en `localStorage` ni en `sessionStorage`. Las cookies de Keycloak que identifican la sesión (`KEYCLOAK_IDENTITY`, `AUTH_SESSION_ID`) son `HttpOnly; Secure`. `KEYCLOAK_SESSION` y `KC_AUTH_SESSION_HASH` no son HttpOnly, como Keycloak los define por diseño |
| 6d | Rate limits declarados | **Pasa** | `recovery-request-email` (3/h): el primer 429 llegó en el pedido 4, con `Retry-After`. `passkey-delete-user` (10/h): el primer 429 llegó en el pedido 11. Corté en el primer 429 |
| 7 | Sin token y con token inválido o vencido | **Pasa** | 77 rutas privadas por 6 variantes: 462/462 dieron 401 con `WWW-Authenticate`. Para el token vencido esperé 305 s, en memoria, a que pasara su `exp` |

## Cruce con hallazgos ya reportados

| Id | Estado | Comprobación |
|---|---|---|
| BE-01 (recovery sin `expectedUserId`) | **Confirmado en vivo** | Cuentas qa-a y qa-b. Con la cuenta de servicio de test del realm local (las mismas llamadas que `tests/e2e/fixtures/kc-admin.ts`) cambié en Keycloak el email de A a otro y le di a B el email viejo de A. La fila de la app de A siguió con el email viejo. Pedí `POST /api/auth/recovery/request` con ese email: el código llegó al buzón y `confirm` respondió 200. Resultado: las credenciales de Keycloak de B pasaron de `[webauthn-passwordless]` a `[webauthn-passwordless, password]`, las de A no cambiaron y la sesión SSO de B se cerró (B tuvo que volver a entrar). Después restauré los emails. La segunda parte de BE-01 (no mira `deletion_state`) la confirmo por código (`recovery.ts:206-227`), no en vivo |
| BE-02 (textos sin límite) | **Confirmado en vivo** | Ver 5a |
| DB-03 (ventana entre chequeo y escritura) | **No concluyente en vivo, confirmado por código** | Reproducir la ventana exige dos pedidos simultáneos y el alcance lo excluye. Por código, `resolveChain` (`ownership.ts:40-82`) y las escrituras (`deleteDestination`, `deleteActivity` y otras, filtradas sólo por id) son sentencias separadas y sin transacción. **La variante con `Idempotency-Key` queda descartada en vivo:** un editor quitado que repite el POST con la misma clave recibe 404. El chequeo de rol corre antes de buscar la clave (`trips.ts:812-825`, `idempotency.ts` "after the route's authentication and permission checks") |
| B1 (DELETE sin If-Match) | **Confirmado y ampliado** | Ver SV-02 |
| M6 (el link público muestra hotel, fechas y notas) | Confirmado en vivo | Ver 3. También expone `transits[].notes`, `from_place` y `to_place` |

## Hallazgos

### Medio

#### SV-01: El recovery le pone contraseña a otra identidad de Keycloak (BE-01, reproducido)

**Dónde:** `backend/src/routes/recovery.ts:224-227`, llamada a `resetKeycloakPassword(c.env, user.email, password, { purgeOtherCredentials })` sin `expectedUserId`. `backend/src/auth/keycloak-admin.ts:159-186` busca al usuario por email y sólo compara el sujeto cuando recibe `expectedUserId`.

**Por qué importa:**
- Comprobado en vivo: la operación se dispara desde la fila de la app de A, pero se aplica a B en Keycloak. A B le queda una contraseña nueva y le cierran todas las sesiones.
- En A se escribe el estado de la operación: `revokeTokensIssuedBefore`, `markEmailVerified` y el aviso de "contraseña cambiada" al email viejo.
- Si la fila de A no estuviera verificada, `purgeOtherCredentials` además le borraría las passkeys a B.
- Alcanza con que el email de la fila de la app quede desactualizado: alguien cambia su email en Keycloak y no vuelve a la app.
- La rama de "recovery pendiente" (`recovery.ts:177-180`) y el cambio de contraseña con sesión (`password-change.ts`, por `sub`) ya lo hacen bien. Esta rama es la única que no.

**Cómo arreglarlo:**
```diff
-    if (!user) {
+    if (!user || user.deletion_state) {
 ...
       await resetKeycloakPassword(c.env, user.email, password, {
+        expectedUserId: user.keycloak_id,
         purgeOtherCredentials: user.email_verified_at === null,
       });
```
Agregar un test real-stack con este mismo guion (dos sujetos y la fila con el email viejo). Lo esperable después del arreglo: 422 `recovery_unavailable` y las credenciales de B sin cambios.

**Esfuerzo:** S

#### SV-02: Los DELETE ignoran If-Match aunque el cliente lo mande, y uno borra en cascada (B1, ampliado)

**Dónde:** `backend/src/routes/trips.ts:613` (destino), `:737` (día), `:876` (actividad), `:1082` (hotel), `:1242` (transit) y `:493` (trip), y `backend/src/routes/budget.ts:199` (gasto). Ninguno llama a `checkPrecondition` (`routes/preconditions.ts:35`). `reorder` (`trips.ts:905`) y `move` (`:944`) tampoco usan versión.

**Por qué importa:** en vivo, con B como editor:
1. A editó la actividad (la versión pasó de 3 a 4) y B la borró con `If-Match: "3"`: respondió 200.
2. B borró sin `If-Match` un destino recién editado y, con él, sus días y actividades: respondió 200.

El sistema de versiones (428 para editores, 409 `stale_trip`) protege los PATCH pero no la operación más destructiva. Y como el header se ignora en vez de rechazarse, el cliente no tiene cómo pedir la protección.

**Cómo arreglarlo:** el mismo patrón que los PATCH, con la versión en el `WHERE` del borrado:
```ts
// trips.ts, DELETE destino (lo mismo para día, actividad, hotel y transit)
const pre = await checkPrecondition(c, db, tripId, result.role, result.dest.version);
if (pre instanceof Response) return pre;
const gone = await deleteDestination(db, destId, pre.expected ?? undefined);
if (!gone) return pre.expected !== null ? staleTripResponse(c) : c.json({ success: false, error: 'Destination not found' }, 404);

// destinations.ts
export async function deleteDestination(db: Db, destId: number, expectedVersion?: number): Promise<boolean> {
  const rows = await db.delete(destinations)
    .where(and(eq(destinations.id, destId), expectedVersion === undefined ? undefined : eq(destinations.version, expectedVersion)))
    .returning({ id: destinations.id });
  return rows.length > 0;
}
```
Para `reorder` y `move`, aceptar la versión del día (o una lista de `{id, version}`) y responder 409 si cambió. El frontend ya maneja 428 y 409 en los PATCH, así que el contrato no cambia.

**Esfuerzo:** M

#### SV-03: Texto libre y URLs sin límite (BE-02, reproducido)

**Dónde:** `backend/src/validation/schemas.ts:117` (`httpUrl` sin `.max()`), `:196` (`trips.description`), `:260` (`activities.notes`), `:263` (`maps_url`) y `:408` (`avatar_url`).

**Por qué importa:** en vivo se aceptaron `PATCH trip description` de 900 KB (200), `POST activity notes` de 900 KB (201) y `maps_url` y `avatar_url` de 100 KB. Esos textos después se replican en `GET /trips/:id`, el export, el feed ICS, la vista pública y los backups. El único tope es el límite global de 1 MB por request.

**Cómo arreglarlo:** el diff de BE-02 (`description` y `notes` de 5.000, URL de 2.048), más `CHECK (char_length(...) <= N)` en una migración, igual que `transits.notes`.

**Esfuerzo:** S

### Bajo

#### SV-04: PATCH de trip y de gasto aceptan If-Match y lo ignoran en silencio

**Dónde:** `backend/src/routes/trips.ts:424-460` (`PATCH /trips/:id`; `updateTrip` en `db/queries/trips.ts:278` no tiene versión) y `backend/src/routes/budget.ts:182` (`PATCH /expenses/:id`).

**Por qué importa:** con `If-Match: "999"` ambos respondieron 200 y escribieron, sin ETag en la respuesta. Un cliente, o una integración futura, cree tener control de concurrencia y no lo tiene. Es lost update entre dispositivos del dueño. Hoy son rutas sólo de dueño, por eso lo clasifico Bajo.

**Cómo arreglarlo:** agregar `version` a `trips` y `trip_expenses` (con una migración) y usar `checkPrecondition`. Mientras tanto, responder `400 invalid_if_match` (o `428`) cuando llega un `If-Match` a un recurso sin versión, en vez de ignorarlo.

**Esfuerzo:** M (con versión) o S (rechazar el header)

#### SV-05: Los colaboradores ven el email de los demás miembros

**Dónde:** `backend/src/middleware/user.ts:23` (`name: jwtUser.name ?? jwtUser.preferred_username ?? jwtUser.sub`). Con el registro por email el username es el email, así que `users.name` termina siendo el email. Lo exponen `db/queries/collaborators.ts:173-190` (`listMembersForMember`, servido por `trips.ts:1276`), `collaborators.ts:274` (`invited_by_name`) y `owner_name` en `GET /trips/:id`.

**Por qué importa:**
- El comentario de la ruta (`trips.ts:1269-1272`) promete que un miembro ve "display names and roles only (no e-mails …)".
- En vivo, B como lector recibió `owner_name` y el `name` de cada miembro, y los dos eran direcciones de email.
- Los miembros de un viaje no necesariamente se conocen entre sí: es un dato personal que no tienen por qué compartir.
- Que el invitado vea el email del dueño que lo invitó es más defendible, pero el contrato tampoco lo dice.

**Cómo arreglarlo:** no derivar el nombre del username cuando éste es el email, y enmascarar en las respuestas a miembros:
```ts
// user.ts
const fromToken = jwtUser.name ?? (jwtUser.preferred_username?.includes('@') ? '' : jwtUser.preferred_username) ?? '';
// collaborators.ts (respuesta a miembros)
name: row.name && !row.name.includes('@') ? row.name : maskEmail(row.name) // auth/mask-email.ts ya existe
```
Agregar un test de contrato que falle si alguna respuesta a un miembro contiene `@`.

**Esfuerzo:** S

#### SV-06: Los proxies de geocode, sugerencias y noticias no miran la revocación de tokens ni el borrado de cuenta

**Dónde:** `backend/src/routes/geocode.ts:201`, `suggestions.ts:156` y `city-feed.ts:323`. Usan `authMiddleware` y `requireVerifiedEmail`, pero no `ensureUserProvisioned`, que es donde se aplican `isTokenRevoked` (RI-01) y `deletion_state`.

**Por qué importa:** después de un recovery o de un borrado aceptado, un access token anterior sigue sirviendo en estas tres rutas hasta su `exp` (300 s en este realm), para disparar consultas a terceros. El impacto es acotado, pero rompe la regla "un token anterior al epoch no sirve". Lo confirmo por código. No lo probé en vivo porque llamar a esas rutas con un token válido contacta servicios externos.

**Cómo arreglarlo:** agregar `dbMiddleware, ensureUserProvisioned` a la cadena de las tres rutas, o un middleware liviano que lea sólo `tokens_valid_after` y `deletion_state`.

**Esfuerzo:** S

#### SV-07: La respuesta pública del trip no lleva Cache-Control

**Dónde:** `backend/src/routes/public.ts:27-46`.

**Por qué importa:** `GET /api/public/trips/:slug` responde sin `Cache-Control`, verificado en vivo. El link público es el único recurso que se diseñó para revocarse, rotando el slug. Pero si en algún despliegue hay un cache compartido (CDN, proxy), puede seguir sirviendo el itinerario después de la revocación. La portada pública sí declara `public, no-cache`.

**Cómo arreglarlo:** `c.header('Cache-Control', 'no-store')` (o `private, no-cache`) en las respuestas 200 y 404 de esa ruta.

**Esfuerzo:** S

### Info

#### SV-08: Datos internos de más para colaboradores

**Dónde:** `GET /api/trips/:tripId` (`trips.ts:392-421`).

**Qué pasa:** a un colaborador le devuelve `user_id`, el id interno del dueño. No da acceso a nada (todo se re-chequea), pero no hace falta.

**Cómo arreglarlo:** quitar `user_id` cuando `role !== 'owner'`.

**Esfuerzo:** S

#### SV-09: If-Match no sigue del todo RFC 9110

**Dónde:** `backend/src/db/queries/versioning.ts:25-30`.

**Qué pasa:**
- `If-Match: *` responde 400. RFC 9110 §13.1.1 lo define como "cualquier representación actual".
- Se aceptan ETags débiles (`W/"n"`), cuando If-Match exige comparación fuerte.

**Cómo arreglarlo:** tratar `*` como "existe" y rechazar `W/`.

**Esfuerzo:** S

#### SV-10: El pedido que sigue a un 413 del límite global falla con error de red

**Dónde:** `backend/src/index.ts:34-40` (`bodyLimit` global).

**Qué pasa:**
- En dos de dos casos, el pedido siguiente a un 413 del `bodyLimit` global, sobre la misma conexión keep-alive, terminó en `fetch failed` del lado del cliente. Al repetirlo solo, funcionó.
- No determiné la causa exacta: puede ser el cuerpo no leído sobre un socket reusado.
- Una portada de más de 1 MB recibe el 413 genérico, no `cover_too_large`.
- En la app, el guardado que sigue a un rechazo por tamaño podría fallar como "sin conexión".

**Cómo arreglarlo:** agregar `c.header('Connection', 'close')` en el `onError` del `bodyLimit`.

**Esfuerzo:** S

#### SV-11: Sin frame-ancestors para el frontend en modo GitHub Pages

**Dónde:** el CSP del frontend es un `<meta>` (verificado en `dashboard.html`), y `frame-ancestors` no se puede declarar por meta.

**Qué pasa:** el modo self-host lo agrega por header (`deploy/selfhost/caddy/frontend-selfhost.caddy:39-49`). En modo Pages (`config/deploy-defaults.json`, origin en github.io) no hay forma de enviar ese header. No lo probé contra producción (fuera de alcance).

**Cómo arreglarlo:** si el modo Pages sigue vigente, agregar un frame-buster mínimo, o recomendar el modo self-host como único soportado.

**Esfuerzo:** S

## Lo que está bien

- **La cascada de autorización corre en una sola consulta** (`ownership.ts`). El hijo queda atado a su padre, así que mezclar ids de otro trip siempre da 404. Hay 404 uniforme para "no existe" y "no es tuyo" (SEC-22), y 403 sólo para quien ya tiene rol.
- **La tabla de roles a acciones es única** (`access.ts`) y en vivo se cumplió fila por fila. Los campos del dueño (`reference_code`, precio) se filtran tanto en la lectura como en la escritura de colaboradores.
- **La revocación del link público rota el slug**, también al pasar a privado. El feed ICS tiene reset y apagado inmediatos y un 404 uniforme.
- **`Idempotency-Key` va por cuenta y después del chequeo de permiso.** Un colaborador quitado no puede repetir respuestas.
- **La validación de la portada es estructural** (firma, contenedor, dimensiones) y no confía en el `Content-Type`. Se sirve con `nosniff`, CSP `sandbox` y `inline`.
- **El frontend escapa todo el contenido**, también en popups del mapa, en la vista pública y en el presupuesto.
- **Headers de API completos y consistentes**, también en errores y preflights. CORS es por lista exacta, sin credenciales y sin reflejar `null`.
- **401 uniforme con `WWW-Authenticate`** en todas las variantes de token. Ningún token queda en el almacenamiento del navegador.
- **Los rate limits llegan al 429 exactamente donde dice el código**, con `Retry-After`.
- **El borrado de cuenta exige reautenticación** (`prompt=login`, `max_age=0`) y el email tipeado. Borra Keycloak y las filas de la app: lo verifiqué consultando la base después de borrar.
- **El cambio de contraseña con sesión opera por `sub`** (`changeKeycloakPasswordById`): es el modelo que falta en SV-01.

## Propuestas de mejora y modernización

- **Llevar estos scripts a una suite e2e real-stack de autorización.** Por ejemplo, `tests/e2e/authz-matrix.spec.ts`, generada desde `app.routes` como ya hace `collaboration-matrix.test.ts` en unit, para que una ruta nueva sin chequeo falle en CI contra Postgres y Keycloak reales. Esta verificación ((entorno de la auditoría, no incluido)) muestra que se puede hacer con pocos archivos: alta por passkey virtual, matriz de rutas y snapshot del dueño antes y después.
- **Versionar todas las filas editables** (trips, gastos, tasas) y exigir precondición también en DELETE. Esto cierra SV-02 y SV-04 con un único helper `writeIfVersion` en la capa de queries.
- **Meter el chequeo de permiso en la misma sentencia que escribe** (o RLS), como propone DB-03. Esto elimina la ventana sin depender de `If-Match`.
- **Unificar la cadena de middlewares autenticados** en un único `authenticatedChain` (auth, db, provisión, revocación, verificado) para que ninguna ruta nueva se salte la revocación (SV-06).
- **Tests de contrato sobre las proyecciones** pública, de miembro y de feed. Hoy cada una se arma a mano: una lista de campos permitidos por audiencia evita filtraciones como SV-05 y SV-08.

## Innovación

No aplica a este pedido. Las propuestas de arriba son la parte prospectiva.

## Manifiesto

### Archivos leídos

| Archivo | Líneas | Lectura |
|---|---:|---|
| backend/src/index.ts | 70 | completo |
| backend/src/routes/index.ts | 54 | completo |
| backend/src/routes/trips.ts | 1508 | completo |
| backend/src/routes/budget.ts | 209 | completo |
| backend/src/routes/cover.ts | 163 | completo |
| backend/src/routes/calendar-link.ts | 106 | completo |
| backend/src/routes/calendar.ts | 98 | completo |
| backend/src/routes/public.ts | 60 | completo |
| backend/src/routes/users.ts | 299 | completo |
| backend/src/routes/recovery.ts | 264 | completo |
| backend/src/routes/preconditions.ts | 63 | completo |
| backend/src/routes/idempotency.ts | 92 | completo |
| backend/src/routes/client-errors.ts | 60 | completo |
| backend/src/routes/health.ts | 64 | completo |
| backend/src/routes/signup-gate.ts | 77 | completo |
| backend/src/routes/auth.ts | 159 | completo |
| backend/src/routes/password-change.ts | 169 | completo |
| backend/src/routes/geocode.ts | 268 | parcial (180-268: montaje y handler) |
| backend/src/routes/suggestions.ts | 193 | parcial (140-193: montaje y handler) |
| backend/src/routes/city-feed.ts | 350 | parcial (240-350: montaje y handler) |
| backend/src/middleware/auth.ts | 65 | completo |
| backend/src/middleware/user.ts | 100 | completo |
| backend/src/middleware/verified-email.ts | 66 | completo |
| backend/src/middleware/rate-limit.ts | 291 | completo |
| backend/src/middleware/cors.ts | 118 | completo |
| backend/src/middleware/security.ts | 58 | completo |
| backend/src/db/queries/access.ts | 52 | completo |
| backend/src/db/queries/ownership.ts | 174 | completo |
| backend/src/db/queries/activities.ts (80-260) | 181 | parcial (update, delete, reorder, move) |
| backend/src/db/queries/trips.ts (270-380) | 111 | parcial (update, revoke, delete, getTripBySlug) |
| backend/src/db/queries/versioning.ts (25-37) | 13 | parcial (parseIfMatch) |
| backend/src/auth/keycloak-admin.ts (146-204) | 59 | parcial (resetKeycloakPassword) |
| backend/src/validation/schemas.ts | 498 | completo |
| backend/src/validation/budget.ts | 86 | parcial (esquemas de gasto y tasa) |
| backend/src/validation/cover-image.ts | 129 | parcial (1-60: reglas y límites) |
| tests/e2e/real-stack-journeys.spec.ts | 865 | parcial (1-330 y 740-800: helpers, alta, sign-in) |
| tests/e2e/fixtures/kc-admin.ts | 218 | completo |
| tests/e2e/fixtures/sessionControls.ts | 23 | completo |
| deploy/selfhost/caddy/frontend-selfhost.caddy | 84 | parcial (1-50: headers) |
| **Total** | **7.517** | 35 archivos (7.153 líneas) más 364 líneas leídas de 4 archivos de queries y auth |

**Qué quedó afuera y por qué:**
- De `geocode.ts`, `suggestions.ts` y `city-feed.ts` no leí los helpers de parseo. Sólo me importaba el montaje de autenticación, porque probarlos en vivo implica contactar servicios externos.
- De `real-stack-journeys.spec.ts` no leí los journeys 2 a 5 (son de UI y no hacían falta para registrar usuarios ni obtener tokens).
- El resto de `db/queries` lo leí sólo en las funciones que se citan.

### Evidencia y scripts

Todo está en (entorno de la auditoría, no incluido), fuera del repo y fuera de la carpeta compartida:

| Archivo | Qué hace |
|---|---|
| `broker.js` | Mantiene un Chromium por usuario con passkey virtual, hace el alta real y sirve tokens nuevos sólo en 127.0.0.1. Nunca escribe tokens a disco ni al log |
| `lib.js` | Cliente secuencial, con 120 ms entre pedidos |
| `setup.js` | Arma el árbol de recursos de A y el trip de B |
| `routes.js` | Las 77 rutas privadas |
| `unauth.js` | Verificación 7 |
| `authz.js` y `check-a.js` | Verificación 1 |
| `collab.js` | Verificación 2 |
| `public.js` | Verificación 3 |
| `concurrency.js` | Verificación 4 |
| `validation.js` | Verificación 5a y 5b |
| `xss-seed.js`, `domcheck.js` y `budgetcheck.js` | Verificación 5c |
| `storagecheck.js` | Verificación 6c |
| `ratelimit.js` | Verificación 6d |
| `be01.js` | Reproducción de BE-01 |
| `delete-continue.js` | Borrado de cuenta por la UI |

Las salidas están en `*.out` del mismo directorio.

### Limpieza y efectos secundarios

- **Cuentas de prueba:** qa-a y qa-b se borraron con el flujo de la app (perfil, "Delete account", `prompt=login` con passkey, email tipeado y confirmación), y las dos llegaron a la página "Your account was deleted". Verifiqué que en Keycloak no queda ningún usuario `qa-*` y que en la base quedan 0 filas `users` con esos emails y 0 trips (ids 23, 24 y 28). El proceso broker quedó detenido.
- **Durante BE-01:** cambié el email de A y de B en Keycloak (los restauré enseguida) y a B le quedó una contraseña, que desapareció al borrar la cuenta. El sink de mail conserva los correos de prueba (códigos de alta, invitaciones y recovery a `@example.test`).
- **Rate limits en memoria:** quedaron consumidos los buckets `recovery-request-email` de una dirección ficticia y de qa-a, `passkey-delete-user` de B (cuenta ya borrada) y 5 de 10 de `recovery-request-ip` para 127.0.0.1 en esta hora. Esto último puede afectar a otro agente que pruebe recovery desde la misma IP antes de las 03:41 UTC.
- **Stack:** no lo reinicié y al final seguía arriba (API, frontend y Keycloak respondieron 200).
- **No modifiqué el repo.**
