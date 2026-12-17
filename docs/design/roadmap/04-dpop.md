# DPoP

Estado: **primer experimento implementado, apagado** (backend `DPOP_MODE=off`, frontend `VITE_FEATURE_DPOP` sin definir).
Ficha previa con hipótesis, experimento, métrica y riesgo: [../innovacion/dpop.md](../innovacion/dpop.md). La decisión
del dueño "no ahora" ([../DPOP-AND-RECOVERY-SCOPE.md](../DPOP-AND-RECOVERY-SCOPE.md), sección 2.6) quedó reemplazada el
2026-12-17, cuando pidió desarrollar completas todas las fichas del roadmap.

## Ficha (resumen; el detalle está en la ficha previa)
- **Hipótesis:** atar los refresh tokens del SPA a una clave no extraíble vuelve inútil un token filtrado.
- **Primer experimento:** cliente de laboratorio con DPoP opcional y el backend verificando proofs sólo en el log.
- **Métrica:** cero proofs inválidos o ausentes en una semana de log antes de exigir.
- **Riesgo:** medio. No protege de un XSS que firma en vivo; hace falta un store de `jti` y cuidado con `htu` detrás
  del proxy. `keycloak-js` 26.2.4 (`package-lock.json`) no trae DPoP publicado (sin confirmar, C-18): hoy haría
  falta otra librería OAuth, que es una dependencia nueva.

## Implementado
2026-12-17, ronda 5. Cómo prenderlo, leer una semana de log y el criterio para exigir:
[../../security/dpop-log-only.md](../../security/dpop-log-only.md).

- **Backend** (`backend/src/auth/dpop.ts`, llamado desde `middleware/auth.ts`): con `DPOP_MODE=log` verifica el header
  `DPoP` después del token y **sólo registra**; nunca cambia la respuesta. Chequeos de RFC 9449 4.3: `typ`, `alg` ES256
  (firma con Web Crypto, sin dependencia nueva), `jwk` EC P-256 pública, `htm`, `htu` contra la URL pública (primero
  `DPOP_PUBLIC_ORIGIN`; si no, `X-Forwarded-Proto`/`X-Forwarded-Host` sólo con `TRUSTED_PROXY_HOPS` > 0; si no, la URL
  propia), `iat` a ±60 s, `jti`, `ath` y `jkt` contra `cnf.jkt` cuando el token esté atado. CORS deja pasar `DPoP` sólo
  en ese modo. Log: un evento por proof no válido y un resumen cada 15 minutos con todos los conteos, sin secretos.
- **Replay:** almacén de `jti` en memoria (por proceso, tope 50.000, vencidos primero, desalojos contados). Decisión:
  en sólo-log un replay no bloquea nada y una escritura en Postgres por pedido no se justifica; no se usó la migración
  0044. La tabla para exigir con varias instancias quedó escrita en el doc.
- **Frontend** (`frontend/src/auth/dpop.ts`, `modules/dpopFlag.ts`, enganchado en `api/client.ts`): con
  `VITE_FEATURE_DPOP=true` genera una clave ECDSA P-256 **no extraíble** con WebCrypto, la guarda en IndexedDB
  (`tplan-dpop`, se borra al cerrar sesión) y firma un proof por llamada autenticada. Sin WebCrypto o sin IndexedDB la
  llamada sale igual. El módulo se carga sólo con el flag prendido.
- **keycloak-js:** el del lockfile es 26.2.4 y no trae DPoP (revisado en `node_modules/keycloak-js`, ninguna referencia).
  El token **no** queda atado a la clave: el experimento mide sólo los proofs del lado de la API, que es la métrica de
  esta ficha. Exigir sin token atado no protege nada; es el punto 6 del criterio para exigir.
- **Tests:** `backend/src/auth/dpop.test.ts` (válido, firma ajena, `htm`, `htu`, replay, `iat` viejo y futuro, `ath`,
  `jkt`, `alg` y `jwk` inválidos, URL detrás del proxy, tope del almacén, middleware en log y en off), CORS en
  `cors.test.ts`; `frontend/tests/dpop.test.ts` (el proof verifica con la clave del header, clave no extraíble,
  persistencia, nunca bloquea, borrado al cerrar sesión, declaración del flag) y `dpop-client.test.ts`.
- **Pendiente del dueño:** prender `DPOP_MODE=log` y después `FEATURE_DPOP=true`, leer una semana con el doc; exigir es
  otro cambio, con release de `keycloak-js` con DPoP y decisión sobre el contrato HTTP (401 `WWW-Authenticate: DPoP`).
