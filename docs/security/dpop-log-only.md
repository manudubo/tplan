# DPoP en modo sólo-log (ficha 04): cómo leer una semana de log y cuándo exigir

Estado: **implementado en el repo, apagado.** Backend `DPOP_MODE=off`, frontend `VITE_FEATURE_DPOP` sin definir.
Ficha: [../design/roadmap/04-dpop.md](../design/roadmap/04-dpop.md). Análisis previo:
[../design/DPOP-AND-RECOVERY-SCOPE.md](../design/DPOP-AND-RECOVERY-SCOPE.md), sección 2.

## Qué mide el experimento

- **El frontend** (con `VITE_FEATURE_DPOP=true`) genera una vez por navegador un par de claves ECDSA P-256 con WebCrypto,
  con la privada **no extraíble**, la guarda en IndexedDB (`tplan-dpop`, se borra al cerrar sesión) y firma un proof
  (`DPoP`, RFC 9449) para cada llamada autenticada a la API: `htm`, `htu` (sin query ni fragmento), `iat`, `jti`
  aleatorio y `ath` = SHA-256 del access token. Si algo falla (sin IndexedDB, sin WebCrypto), la llamada sale igual sin
  proof: el experimento nunca rompe la app. Código: `frontend/src/auth/dpop.ts`, enganchado en `frontend/src/api/client.ts`.
- **El backend** (con `DPOP_MODE=log`) verifica ese proof después de validar el token y **sólo registra** el resultado;
  nunca cambia la respuesta. Código: `backend/src/auth/dpop.ts`, llamado desde `middleware/auth.ts`. CORS deja pasar el
  header `DPoP` sólo en ese modo.
- **El token NO está atado a la clave todavía.** `keycloak-js` del lockfile es 26.2.4 y no trae DPoP (revisado en
  `node_modules/keycloak-js`: no hay ninguna referencia a DPoP; el soporte está mergeado en `main` del proyecto pero sin
  release, ver el análisis previo). Sin eso, el pedido al token endpoint no lleva proof y Keycloak emite tokens
  `Bearer` sin `cnf.jkt`. Así que el experimento mide **sólo los proofs del lado de la API**, que es justo la métrica
  de la ficha: si los proofs del SPA llegan completos y válidos en producción, detrás del proxy, desde todos los
  navegadores reales. El chequeo `jkt` contra `cnf` ya está y se activa solo cuando los tokens vengan atados.

## Qué verifica el backend, y el nombre de cada resultado

En orden (RFC 9449 sección 4.3). El primero que falla es el `outcome` registrado.

| outcome | Qué quiere decir | Causa probable si aparece |
|---|---|---|
| `valid` | todo bien | |
| `missing` | no vino header `DPoP` | frontend sin el flag, versión vieja en caché, IndexedDB o WebCrypto no disponibles, llamada fuera de `client.ts` |
| `multiple` | más de un header | un proxy que duplica headers |
| `malformed` | no es un JWS compacto, o más de 4 KiB | bug del frontend o un cliente ajeno |
| `bad_header` | `typ` no es `dpop+jwt` | ídem |
| `bad_alg` | `alg` no es `ES256` | ídem; `none`, `HS*` y `RS*` nunca pasan |
| `bad_jwk` | la clave del header no es EC P-256 pública | ídem; una clave con `d` (privada) nunca pasa |
| `bad_signature` | la firma no verifica | proof alterado en el camino, o un bug |
| `htm_mismatch` | método distinto | bug del frontend |
| `htu_mismatch` | URL distinta | **el caso delicado:** ver "URL detrás del proxy" |
| `stale_iat` | `iat` a más de 60 s de la hora del servidor | reloj del dispositivo corrido, o un proof reusado tarde |
| `no_jti` | sin `jti` o de más de 256 caracteres | bug |
| `ath_mismatch` | el proof no es para este token | el token se renovó entre firmar y enviar (carrera), o un proof robado con otro token |
| `jkt_mismatch` | el token está atado a otra clave | sólo con tokens atados (todavía no hay) |
| `replay` | esa clave ya usó ese `jti` en la ventana | reintento que reusa el proof (bug) o un replay de verdad |

### URL detrás del proxy (`htu`)

El navegador firma la URL pública (`https://<host>/api/...`); el backend recibe `http://backend:8787/api/...`. El backend
reconstruye la pública así, en este orden:

1. `DPOP_PUBLIC_ORIGIN` (por ejemplo `https://legion-server.tailad4a36.ts.net`) más el path del pedido. **Recomendado**:
   no confía en ningún header.
2. Si no está, y `TRUSTED_PROXY_HOPS` > 0 (el mismo ajuste que usa la IP del cliente): esquema de `X-Forwarded-Proto` y
   host de `X-Forwarded-Host`, el valor de más a la derecha, que es el que puso nuestro Caddy (`backend_routes` en
   `deploy/selfhost/caddy/snippets.caddy` los fija).
3. Si tampoco: la URL que ve el backend. Con cero proxies de confianza, un `X-Forwarded-*` del cliente nunca se lee.

Caddy no reescribe el path (`/api/...` llega igual), así que el path no necesita ajuste. Query y fragmento se ignoran
en los dos lados. Con el frontend de GitHub Pages llamando a la API de otro host, el `htu` es la URL de la API, que es
la misma regla.

## Almacén de `jti`: decisión

**En memoria, no en Postgres.** Mapa por proceso con vencimiento (`iat` + 60 s), tope de 50.000 entradas; si se llena,
primero se borran los vencidos y después el más viejo, contado como `evicted`.

Por qué: en sólo-log un replay no bloquea nada, sólo se cuenta; el backend self-hosted es un proceso; una escritura en
Postgres por cada pedido autenticado es costo en el camino caliente para un experimento. Límites que hay que tener en
cuenta al leer el log: un reinicio olvida los `jti` (un replay justo después de un deploy no se ve), y con más de una
instancia cada una ve sólo lo suyo. No se usó la migración 0044.

Para exigir con más de una instancia hace falta un store compartido. La tabla propuesta (con el número de migración
que toque en ese momento):

```sql
CREATE TABLE IF NOT EXISTS "dpop_jti" (
	"key" text PRIMARY KEY NOT NULL,           -- '<jkt>:<jti>', nunca el proof
	"expires_at" timestamp with time zone NOT NULL
);
CREATE INDEX IF NOT EXISTS "dpop_jti_expires_at_idx" ON "dpop_jti" ("expires_at");
-- Uso: INSERT ... ON CONFLICT DO NOTHING; 0 filas = replay. Borrado periódico de expires_at < now().
```

## Qué queda en el log

Nada secreto: ni token, ni proof, ni `jti`, ni clave. Dos eventos:

- `auth.dpop` (info), uno por pedido que **no** fue `valid`: `outcome`, `method`, `route` (sólo el primer segmento,
  `/api/trips`, nunca un id ni el token de un feed) y `bound` (si el token traía `cnf`).
- `auth.dpop_summary` (info), cada 15 minutos con tráfico: el conteo de cada `outcome` en la ventana (incluido `valid`)
  y `evicted`.

El nivel de log del backend tiene que dejar pasar `info` (`LOG_LEVEL=info`, el default) durante la semana.

## Cómo prenderlo (acción manual del dueño)

1. Backend: en `deploy/selfhost/.env`, `DPOP_MODE=log` y `DPOP_PUBLIC_ORIGIN=https://<tu host público>`. Deploy.
   Prenderlo antes que el frontend: si el frontend manda `DPoP` y el backend está en `off`, el header no está permitido
   por CORS en el despliegue de GitHub Pages (en el self-hosted, mismo origen, no hay preflight).
2. Frontend: construir con `FEATURE_DPOP=true` (compose) o `VITE_FEATURE_DPOP=true`. Deploy.
3. Abrir la app, usarla un minuto, y mirar que el resumen aparezca con `valid` > 0 (ver abajo).

Rollback: `VITE_FEATURE_DPOP` sin definir y `DPOP_MODE=off`. Nada se guardó del lado del servidor.

## Cómo leer una semana

```bash
cd deploy/selfhost
# Resúmenes de la semana, sumados por outcome
docker compose logs backend --since 168h --no-log-prefix | grep '"auth.dpop_summary"' \
  | jq -s 'map(del(.ts,.level,.event,.window_min)) | reduce .[] as $r ({}; reduce ($r|to_entries[]) as $e (.; .[$e.key] += ($e.value|numbers? // 0)))'
# Cada pedido no válido, agrupado por outcome y ruta
docker compose logs backend --since 168h --no-log-prefix | grep '"auth.dpop"' | jq -r '"\(.outcome) \(.method) \(.route)"' | sort | uniq -c | sort -rn
```

(Los campos `ts`, `level` y `event` son los del logger del backend, `backend/src/observability/logger.ts`; si `jq` se queja de una línea, filtrá antes
con `grep '^{'`.)

Lectura:

- `missing` alto al principio y bajando: navegadores con el bundle viejo en caché. Mirá sólo los últimos 5 días.
- `htu_mismatch` en todas las rutas: `DPOP_PUBLIC_ORIGIN` mal o el proxy no manda `X-Forwarded-Host`; arreglalo y volvé
  a empezar la semana.
- `ath_mismatch` esporádico (menos de 1 en 1000) cerca de los 5 minutos de sesión: carrera con la renovación del token;
  es esperable y el frontend firma de nuevo en el reintento.
- `stale_iat` de pocas personas: relojes corridos. Si pasa más de 1 en 1000, la ventana de 60 s es chica para tu gente.
- `replay`: debería ser 0. Si aparece, es un bug de reintento (el frontend firma un proof nuevo por intento) o un ataque.
- `bad_signature`, `bad_jwk`, `bad_alg`, `malformed`, `bad_header`, `multiple`: deberían ser 0 en el SPA. Cualquiera es
  un bug o un cliente que no es el SPA.

## Criterio para pasar a exigir

Todo esto, en 7 días seguidos con el frontend con el flag en producción:

1. Al menos 1.000 pedidos autenticados (`valid` sumado) y de al menos 3 navegadores distintos (Chrome, Safari en iPhone,
   Firefox o Brave; se ve probando a mano, el log no guarda el navegador).
2. `missing` = 0 en los últimos 5 días.
3. `bad_*`, `malformed`, `multiple`, `htm_mismatch`, `htu_mismatch`, `no_jti`, `replay` = 0.
4. `ath_mismatch` + `stale_iat` por debajo de 1 cada 1.000.
5. `evicted` = 0 (el almacén en memoria alcanzó).

Y además, antes de exigir:

6. `keycloak-js` con DPoP publicado en una release (o el cambio de librería aprobado como dependencia nueva), para que
   el token y el refresh token salgan atados (`cnf.jkt`). Exigir proofs con tokens `Bearer` sin atar no protege nada:
   quien roba el token puede generar su propia clave y firmar proofs válidos. La protección real empieza con el token
   atado.
7. Cliente de laboratorio en un realm de prueba con "Require DPoP bound tokens" (`dpop.bound.access.tokens`, sin
   verificar el atributo exacto en el proveedor de Terraform 5.10.0), probado con el flujo de sesión de la SPA (iframe
   de `check-sso` incluido).

Exigir será otro cambio: aceptar el esquema `Authorization: DPoP`, responder 401 con `WWW-Authenticate: DPoP` cuando
el token tenga `cnf` y el proof falle, y un store de `jti` compartido si hay más de una instancia. Es un cambio del
contrato HTTP: decisión del dueño, detrás de su propio interruptor.
