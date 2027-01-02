# Estado del agente, segunda vuelta, 31/12/2026

Segunda vuelta de un agente sobre `manudubo/tplan`, en la rama `claude/segunda-vuelta`, creada desde la punta de
`claude/main-verde-roadmap` (`901adbf6`) porque el PR #245 sigue abierto sin mergear. Sigue el pedido del 31/12 a las
18:40 (fases 1 a 3). Nada se mergeó, no hubo force-push ni push a otras ramas, no se agregó ninguna dependencia, y no
se tocó producción, el servidor, runners, DNS, secretos ni un Keycloak en vivo. No se leyó ningún `.env`, `*.tfvars`,
tfstate, `run-env.sh` ni `.dev.vars` (los scripts del stack local cargan `run-env.sh` solos, sin imprimirlo). Ningún
test se salteó, se desactivó ni se aflojó; los tres que se ajustaron a la columna nueva están explicados en 2.9.

PR en borrador para ver el CI: #246 (base `claude/main-verde-roadmap`).

Estados: **hecho** (código y test en la rama, visto correr), **preparado** (listo, falta una acción tuya), **sin
correr** (no se pudo ejecutar), **no hecho** (con motivo).

## 1. Resumen

- Fase 1 cerrada. Las fechas fijas que vencían se pasaron a fechas desde hoy y se comprobaron con el reloj adelantado
  hasta +385 días. Hay un job `e2e-prodflags` con los flags de los compose y un test que falla si las listas se separan;
  correrlo encontró tres regresiones reales con flags de producción (movimiento, handoff con DPoP, specs que nunca
  habían corrido) y las tres están arregladas. La clave de la cuenta que quedaba tras cerrar sesión con dos pestañas
  tenía tres órdenes de eventos posibles, los tres reproducidos con un test determinista y arreglados. El flaky de
  `dashboard-auth-pending` tenía causa (una copia del dashboard de un test anterior seguía viva) y está arreglado sin
  reintentos ni timeouts.
- Fase 2: los techos del bundle bajaron a lo medido (index y tokyo 10 % por debajo de la primera vuelta, trip-edit
  2,7 %); las cajas de los marcadores ya no se pisan; cada garantía de seguridad de la tabla 5.1 tiene su test (faltaban
  dos, escritos); ZAP corrió en CI; el login del audit de QA sigue los dos pasos del realm.
- Fase 3: campo de dirección del lugar hecho de punta a punta. El menú por fila no se duplicó (ya existe donde hace
  falta, 6.2). Las mejoras de movimiento no se hicieron (6.3).
- Lo que queda abierto, con nombre: el flaky `offline-banner.spec.ts:19` con DPoP prendido (1 de 4), y un error no
  manejado de `schema-guard.test.ts` visto una vez (9).

## 2. Ítems

Para cada ítem, cómo se comprobó que el test falla sin el arreglo. "Sacar el arreglo" quiere decir: revertir ese
cambio en el árbol de trabajo, correr el test, ver la falla y volver a ponerlo.

| # | Ítem | Estado | Commit | Falla sin el arreglo | Con el arreglo |
| --- | --- | --- | --- | --- | --- |
| 1 | Fechas fijas | hecho | `70193a39`, `1cb46e6a` | `trip-page-teardown`: falla con libfaketime en 2027-02-23. `mobile-collab-visible`: **no fallaba** con el reloj en +46 ni en +385 días (2.1) | Los dos pasan hoy, en +46 y en +385 |
| 2 | CI con flags de producción | hecho | `f541ef1c`, `0c10a07d`, `15d3cd76`, `a0b11751` | `prod-flags.test.ts`: falla si se saca un switch del compose, del Dockerfile o del mapa de marcas (2.2) | Ver 2.2 |
| 3 | Cierre de sesión con dos pestañas | hecho | `1d710899` | `auth-logout-account-keys.test.ts`: 3 de 5 fallan sin el cambio | 5 de 5 |
| 4 | Flaky `dashboard-auth-pending` | hecho, con causa | `b9b5788b` | El test que fuerza el orden falla 3 de 3 sin el teardown | 0 fallas en 30 corridas seguidas con la máquina cargada |
| 5 | Bundle | hecho | `8d4d5264`, `e91eae18` | `bundle-budget.test.ts` con los techos nuevos falla sobre el build anterior al recorte | 5 de 5 con el build de CI (2.5) |
| 6 | Cajas de los marcadores | hecho | `5951d195`, `1e197c23` | `declutter.test.ts`: falla (29 < 30). Los dos E2E **pasaban también sin el arreglo** (2.6) | Unit y E2E en verde |
| 7 | Seguridad | hecho | `46ee1c85`, `dfe93f02`, `41871dd4`, `da17e6aa`, `0d61b9c2` | Agente: falla sacando el filtro de viaje de `accept.ts`. Token exchange: falla con la clave de caché sin audiencia ni scope. MCP: falla con `TPLAN_MCP_HTTP_ENABLED=true` en el compose | Sección 5 |
| 8 | Script de QA (#208, #244) | hecho, con un límite | `0215a64c`, `fad77f77` | #244: el test del bug anónimo falla con el filtro desactivado. #208: `workflows-qa-audit.test.ts` falla con el llenado en una sola pantalla | Probado contra el stack local (2.8) |
| 9 | Dirección del lugar | hecho | `14c181fa` | `migrations.test`, `schemas.test`, `trips.test`, `trips-import.test`, export v8, `activity-address.test`, `print-doc-address.test` | Frontend 10999, backend 5589; revisión de UI (2.9) |
| 10 | Menú de acciones por fila | no duplicado | | | 6.2 |
| 11 | Mejoras de movimiento | no hecho | | | 6.3 |

### 2.1 Fechas fijas

Busqué fechas literales en `tests/`, `frontend/` y `backend/` y corrí todo con el reloj adelantado: Node con un preload
que mueve `Date`, y el reloj de Playwright de cada contexto (incluidos los que se crean con `browser.newContext`).

- E2E, los 40 specs con fechas, chromium y mobile: a +46 días 691 pasan, a +100 692, a +200 692, a +385 una falla de
  `dashboard-es` que resultó del arnés (un contexto sin el reloj movido); arreglado el arnés, 42 de 42.
- Vitest del frontend con libfaketime: en 2027-02-15 pasan los 10940; en 2028-01-20 solo falló `trip-page-teardown`
  (arreglado en `1cb46e6a`).
- Backend con libfaketime en 2028-01-20 (un Postgres aparte con el reloj movido): las únicas fallas fueron del arnés
  (el reloj de Postgres y el de Node desincronizados), ninguna por una fecha del código.
- `mobile-collab-visible.spec.ts`: el informe anterior decía que se rompía cerca del 12/1/2027. Con el reloj en +46 y
  en +385 días pasaba igual antes del cambio, así que esa afirmación no se confirmó. Igual lo pasé a fechas desde hoy,
  para que el orden de los dos viajes no dependa del calendario.

### 2.2 CI con flags de producción

`scripts/ci/prod-flags.mjs` saca los switches de `deploy/selfhost/docker-compose.frontend.yml` (args) y de
`docker-compose.prod.yml` (environment del backend), no de memoria. `frontend/tests/prod-flags.test.ts` falla si: un
switch del compose no es ARG del Dockerfile o al revés, un `VITE_` que lee el código no está fijado en producción, un
`X_BUILD` o `X_OFF` que lee un spec no tiene mapa, o un job escribe su propia lista. El job `e2e-prodflags` construye con
esa combinación, mide el bundle contra `build/bundle-budget.prod-flags.json` y corre chromium entero. El job `e2e` sigue
igual, con los flags apagados.

Costo: unos 19 minutos de runner por corrida (el paso de chromium tardó 16,5 min en la corrida 53007127531). Corre en
paralelo con `e2e` (unos 40), así que la corrida no termina más tarde.

Lo que apareció al correrlo (código viejo, chromium entero): 8 fallas y 3 flaky. Aislé cada una construyendo con un
solo flag cambiado:

| Spec | Flag | Causa | Arreglo |
| --- | --- | --- | --- |
| `dashboard-trips:54` | `MOTION_V2` | Regresión de la primera vuelta (`55fa2bd2`): la primera transición arrancaba antes de cargar `motion-v2.css` y el clic iba a la foto | `0c10a07d`, test nuevo en `motion-v2.test.ts` |
| `trip-editor-handoff:100` (flaky) | `DPOP` | Un Atrás mientras el editor todavía cargaba se perdía | `15d3cd76`, dos tests nuevos en `app-router.test.ts` |
| `trip-edit`, `trip-edit-es`, `trip-edit-resilience`, `trip-create-dialog-a11y` | `PLACE_BANK`, handoff | Los specs suponían el día y la navegación vieja | `a0b11751` (del test, explicado en el commit) |
| `map-canvas:121/150`, `place-bank:96` | sus propios flags | Nunca habían corrido en CI; fallaban también con solo sus flags | `a0b11751` |
| `long-identity:58` (flaky) | `WEB_VITALS` | La API falsa no modelaba `POST /web-vitals` | `a0b11751` |
| `offline-banner:19` (flaky) | `DPOP` | Sin causa encontrada | **Abierto** (9) |

Con los arreglos, en el build de producción: map-canvas 27 de 27 con `--repeat-each=3`; place-bank, trip-edit,
trip-edit-es, trip-edit-resilience, trip-create-dialog-a11y y long-identity 198 de 198 con `--repeat-each=2`;
trip-editor-handoff y dashboard-trips 40 de 40 con `--repeat-each=4`.

### 2.3 Cierre de sesión con dos pestañas

`frontend/tests/auth-logout-account-keys.test.ts` fuerza el orden de los eventos. Además de los dos caminos que
describí en la primera vuelta apareció un tercero:

1. Esta pestaña: un refresh de token en camino termina mientras la página va a Keycloak y vuelve a poner la marca de
   sesión; la campaña de passkeys escribe su clave.
2. La otra pestaña: su refresh todavía anda antes de que Keycloak cierre la sesión.
3. Al volver de Keycloak, lo que la otra pestaña escribió en el medio.

Los tres fallan sin el cambio. El barrido usa `clearUserStorage`, así que cubre todas las claves por cuenta de
`clientState.ts`, no solo `travelmap.passkeyCampaign.<sub>`. En el CI, `real-stack-journeys` 5 (SESS-AUDIT-09) es el
que lo comprueba en un navegador real (3).

### 2.4 Flaky de `dashboard-auth-pending`

Con un volcado del DOM en el momento de la falla, la grilla mostraba la lista vacía de una página con sesión, y ese test
no había pedido `GET /users/me`. Cada test carga una copia nueva del dashboard sobre el mismo `document`, y la copia del
test anterior seguía viva: sus imports resuelven en tiempo real, no con el reloj falso, y a veces su respuesta llegaba
durante el test siguiente. Ahora `afterEach` detiene la copia del test. Antes fallaba 3 de cada 15 corridas.

### 2.5 Bundle

Gzip de lo que cada página carga al inicio, medido con los sourcemaps por módulo:

| Página | Antes (build de flags de prod) | Después | Techo nuevo (build de CI) | Medido (build de CI) |
| --- | --- | --- | --- | --- |
| index | 72293 | 65080 | 64778 | 63507 |
| tokyo | 71972 | 64762 | 64458 | 63194 |
| trip-edit JS | 216418 | 210281 | 211421 | 207275 |
| trip-edit CSS | | | 28053 | 27502 |
| dashboard | 91482 | 89787 | 89458 | 87703 |
| profile | 71093 | 68675 | 68413 | 67071 |

Lo que salió del inicio: la pantalla de verificar email (solo la ve una cuenta sin email verificado; queda el listener,
`verifyEmailGate.ts`) y la confirmación de borrar viaje del editor. Techo nuevo = medido x 1,02, redondeado hacia arriba.

Lo que no se pudo recortar, con números:

- Total de JS (548858 de 555973, 98,7 %): partir en chunks suma unos 3,8 KB de envoltorio, y el total cuenta los
  perezosos. Lo dejé igual.
- `printDoc` (2,4 KB en trip-edit): tiene que estar armado antes de `beforeprint`, que es sincrónico.
- Leaflet (42,8 KB en el editor): el mapa se ve al abrir.
- keycloak-js (8 KB): se precarga porque toda página con sesión lo usa al arrancar.
- `otpInput` en el dashboard: se arma con el modal de OTP de passkeys; sacarlo pide reescribir ese modal.
- La paleta de comandos (1,4 KB): el atajo de teclado tiene que funcionar antes de abrirla.

### 2.6 Marcadores

`markerSpacingForZoom` daba 29 px debajo del zoom 13, y la caja de una parada (28 px) junto a la del hotel (32 px)
necesita 30 entre centros. El mínimo ahora es 30: el cuadrado pintado se achica, la caja no. `declutter.test.ts` falla
sin el arreglo. Las aserciones nuevas sobre las cajas en `lcp-target-size` y en `marker-boxes.spec.ts` pasan con el
arreglo, pero también pasaban sin él: en esos dos mapas el declutter ya dejaba 30 px por cómo quedan los demás
marcadores. El solapamiento se reproduce en la función, no en esas pantallas; las aserciones quedan para que no vuelva.

### 2.8 Script de QA

- #244: una corrida sin sesión ya no reporta como bug el pedido de iniciar sesión. Es un filtro determinista sobre la
  salida del modelo, más una línea en el prompt.
- #208: `signInIdentityFirst` escribe el usuario, envía, espera la contraseña en la pantalla siguiente y envía. Antes
  de cada campo mira que la página esté en el origen https del IdP (la regla de no escribir credenciales fuera de https
  quedó igual). Contra el stack local (Keycloak 26.8.1 con el realm de `terraform/keycloak` y el tema `japan-trip-v6`),
  con un usuario descartable creado por la API de admin: el primer paso no tiene campo de contraseña, el script pasa al
  segundo y la contraseña se acepta. Para que la regla de https se cumpliera, el navegador vio Keycloak como
  `https://kc.test` ruteado al local (un arnés fuera del repo).
- Límite: después de la contraseña el realm le pide a una cuenta nueva que cree una passkey. El script ahora lo dice y
  no espera 20 s. No pude ver la vuelta a la app después de ese paso, porque el autenticador virtual no registra con
  el rpId `localhost` cuando la página es `kc.test`. Para una corrida real, la cuenta de QA tiene que tener ese paso
  hecho una vez a mano (8).

### 2.9 Dirección del lugar

Columna `activities.address` (texto, hasta 500, con check), migración 0044, validación zod, OpenAPI y esquema del
planner regenerados, export de cuenta versión 8, import, editor (campo en los detalles de la fila, con la pista de que
se imprime y no mueve el pin), borrador local, duplicar viaje, propuesta del planner, impresión (línea bajo el nombre)
e i18n en y es. `contracts/api-fidelity.json` y las filas de los fakes llevan la clave, y `fake-fidelity` pasa.

Tres tests pedían la lista exacta de claves o columnas y se ajustaron a la clave nueva sin aflojar nada:
`activity-authors` (la respuesta sigue sin autor), `ai-structured-output` (la respuesta completa del perfil estricto) y
`migration-0042-postgis`, que ahora migra hasta 0042 y no hasta la última, porque lo que comprueba es que 0042 no toca
columnas, y 0044 sí agrega una.

Revisión de UI (`.claude/skills/ui-review`): `ui-layout-lint`, `controls-consistency` y `trip-page-edges` en verde; las
120 capturas de `ui-review-shots`, y aparte el campo y la hoja impresa a 390, 768, 1280 y 1920, claro y oscuro. Lo que
vi: el campo queda entre Notas y las casillas, con el mismo ancho, borde y altura que los demás campos en los cuatro
anchos y en oscuro; la pista no se corta; en la impresión la dirección sale debajo del nombre y arriba de la nota.
Sin defectos que corregir.

## 3. CI

Corrido con `workflow_dispatch` sobre `a00f8644`, el último commit con código (el siguiente solo completa esta sección
del informe; su CI va en el mensaje del PR #246).

### 3.1 Corridas sobre `a00f8644`

| Workflow | Corrida | Resultado |
| --- | --- | --- |
| CI | [53041299577](https://github.com/manudubo/tplan/actions/runs/53041299577) | Verde. e2e 2374 pasan, e2e-prodflags 2401 (con el bundle de flags de producción, 6 de 6), e2e-mobile 1520, e2e-webkit 504 con 3 flaky, e2e-selfhost 52, unit, tipos y backend (incluido RLS) en verde |
| Keycloak flow | [53041301836](https://github.com/manudubo/tplan/actions/runs/53041301836), intento 2 | Verde. `terraform test` 175 de 175 y los specs real-stack, incluido `real-stack-journeys` (SESS-AUDIT-09, ítem 3). El intento 1 cayó antes de los tests: `public.ecr.aws` respondió "toomanyrequests: Data limit exceeded" las cinco veces al bajar `postgres:16-alpine`. Lo re-corrí una vez |
| Security & Accessibility (gitleaks) | [53041304072](https://github.com/manudubo/tplan/actions/runs/53041304072) | Verde. gitleaks: 2359 commits, "no leaks found"; accessibility en verde |
| Upgrade compatibility | [53041306329](https://github.com/manudubo/tplan/actions/runs/53041306329) | Verde: postgres18-backend, node24-backend y node24-frontend |
| ZAP baseline | [53040192318](https://github.com/manudubo/tplan/actions/runs/53040192318), sobre `0d61b9c2` | Verde (5.2). No se puede despachar hasta que el workflow esté en `main`; corre en el PR que cambia su archivo, y los commits posteriores no lo tocan |

Una corrida anterior, sobre `da17e6aa`, también cayó en Keycloak flow y en node24-backend por el mismo límite de
descargas de `public.ecr.aws`; las dos pasaron en las corridas de arriba.

### 3.2 Flaky que pasaron por reintento

En la corrida 53041299577, job e2e-webkit:

- `[webkit] e2e/auth-return-to.spec.ts:70` "a registered page is sent as is (no detour, nothing to restore)"
- `[mobile-webkit] e2e/long-identity.spec.ts:58` "long e-mail (45 chars) @ 390px light: Sign out stays on screen on the
  account page and verify-email keeps its way out"
- `[mobile-webkit] e2e/mobile-map-gestures.spec.ts:72` "trip city › a hint cannot shift the layout"

En la corrida anterior (53040073641, sobre `da17e6aa`, cancelada al final para liberar el runner): webkit
`auth-return-to.spec.ts:70`, `password-change.spec.ts:54`, `trips.spec.ts:214` y `mobile-map-gestures.spec.ts:72`, y
mobile-android `mobile-search.spec.ts:79`. Ninguno lo investigué; los cinco son de webkit o mobile, que esta vuelta no
tocó salvo por las fechas. `offline-banner.spec.ts:19` pasó sin reintento en e2e-prodflags en las dos corridas.

## 4. Causas raíz

Las de la fase 1 están en 2.2, 2.3 y 2.4. Ninguna falla de esta vuelta se atribuyó a "flaky" sin causa, salvo las dos
de 9.

## 5. Seguridad

### 5.1 Qué test cubre cada garantía

| Área | Garantía que afirma el informe del 31/12 | Test |
| --- | --- | --- |
| Invitaciones por enlace | Solo el dueño administra; editor o viewer 403, extraño 404 | `invite-links.test.ts:65` |
| | Token de 256 bits, se muestra una vez y se guarda solo el SHA-256 | `invite-links.test.ts:87` (43 caracteres base64url, `token_hash` igual al hash, la lista no los devuelve). Que el generador sea aleatorio no tiene test: se ve en el código |
| | `no-store` | `invite-links.test.ts:90` y `:147` |
| | Unión atómica | `invite-links.test.ts:191` (dos personas a la vez con un enlace de un uso: entra una) |
| | Revocado, vencido, desconocido y malformado no abren nada | `invite-links.test.ts:201`; sin sesión, `:231` |
| | Enlaces de un ex dueño muertos | `invite-links.test.ts:240` y `:251` |
| | Límites por tasa | `invite-links.test.ts:261` (crear) y `:271` (unirse, tokens desconocidos incluidos) |
| Token exchange | iss, sub, azp, aud, TTL ≤ 600 y scope que no se amplía | `token-exchange.test.ts`, el `it.each` "refuses a token with ... as too_broad" (ocho casos, incluido que no guarda nada en caché) |
| | Respuesta vencida o sin token usable | `token-exchange.test.ts:198` y `:234` |
| | Caché por token de sujeto, audiencia y scope | Otro token de sujeto: `:161`. Otra audiencia u otro scope: **faltaba**, test nuevo en `dfe93f02` |
| | 4xx, 5xx y timeout | `:181` y `:189` |
| MCP HTTP | JWKS, firma, algoritmos, iss, azp en lista, tipo de token | `server.test.mjs:307` a `:352` (19 rechazos), `:354` y `:370` (JWKS) |
| | aud igual al recurso canónico | `server.test.mjs:316` y `:548` |
| | Scope | `server.test.mjs:375` y `:566` |
| | Sin pasar el token del cliente a la API | `server.test.mjs:584` a `:636` |
| | Chequeo de Origin | `server.test.mjs:649` |
| | 127.0.0.1 por defecto y apagado sin su flag | `server.test.mjs:722` y `:717` |
| | No desplegado | **Faltaba**: `frontend/tests/mcp-not-deployed.test.ts` (`dfe93f02`) |
| Agente planner | Solo quien lo corrió acepta; viewer no acepta; permiso al aceptar | `agent.test.ts:393`, `:404`, `:414` |
| | Todo o nada | `agent.test.ts:475` (la cuota corta y no aplica nada) y `:499` (dos aceptaciones a la vez aplican una) |
| | Operaciones limitadas al viaje | **Faltaba**: `agent.test.ts:440`, nuevo en `46ee1c85` |
| | Token del agente, fail closed | `agent.test.ts:599` a `:642` |

### 5.2 ZAP

No baja en este entorno (el DNS no resuelve el blob de `ghcr.io`), así que se corre en un workflow de GitHub:
`.github/workflows/zap-baseline.yml`, con la imagen `ghcr.io/zaproxy/zaproxy:2.16.1` fijada por digest. Levanta el mismo
stack descartable que `keycloak-flow` y corre `zap-baseline.py` pasivo, sin fallar por alertas. GitHub solo despacha un
workflow que ya está en la rama por defecto, así que corre también en el PR que cambia ese archivo.

[Corrida 53040192318](https://github.com/manudubo/tplan/actions/runs/53040192318), en verde (sobre `0d61b9c2`):

- Frontend (`vite preview` en :5173, 71 URLs): 0 FAIL, 6 WARN, 59 PASS. Las advertencias: falta `X-Frame-Options`,
  `X-Content-Type-Options` y `Permissions-Policy`, `style-src 'unsafe-inline'` en el CSP, aislamiento contra Spectre
  (COOP/COEP) y "ZAP desactualizado". Las tres primeras son del servidor de preview: en producción las pone Caddy
  (`deploy/selfhost/caddy/frontend-selfhost.caddy`, líneas 42 a 46). `unsafe-inline` en estilos y la falta de
  aislamiento contra Spectre también estarían en producción (Caddy no pone COOP ni COEP); quedan como decisión.
- API (`/api/health`, 6 URLs): 0 FAIL, 2 WARN (aislamiento contra Spectre y ZAP desactualizado), 64 PASS.

### 5.3 Fuzz: las fallas que no son 500, con propuesta

Schemathesis 4.1.0 contra el stack local, 962 casos, 167 fallas únicas, ninguna 500. No cambié el contrato de la API.

| Falla | Cuántas | Qué pasa | Propuesta |
| --- | --- | --- | --- |
| TRACE responde 404 y no 405 | 87 | Hono no registra TRACE y cae al 404 | Responder 405 con `Allow` para métodos que la ruta no tiene. No es contrato de datos, pero cambia una respuesta: tu decisión |
| Pedidos válidos rechazados | 70 | Casi todos 429: el fuzz pega más rápido que los límites por tasa. Algunos 400 por `If-Match` con caracteres no ASCII, y `budget/rates` con cuerpo vacío o sin Content-Type | Correr el fuzz con los límites del stack local subidos, y documentar en el OpenAPI que `If-Match` es ASCII (un `pattern`), que es lo que ya hace el código |
| Pedidos inválidos aceptados | 3 | Son 429: el límite por tasa corta antes de validar | Ninguna: es el orden correcto (no gastar validación en quien abusa). Documentar el 429 en esas operaciones |
| `budget/rates`: 400 que no es `problem+json` | 4 | JSON roto o sin Content-Type responde un 400 de Hono, no RFC 9457 | Hacer que ese 400 salga como `problem+json` como el resto. Es un bug de formato, pero cambia la respuesta: tu decisión |
| `GET /api/nearby` sin el header que el spec pide | 1 | Con el flag apagado responde 404 antes de mirar el header | Documentar el 404 de la operación con el flag apagado |
| `PUT /cover`: tipo de respuesta | 1 | Devuelve la imagen con su tipo, que el OpenAPI no lista | Agregar los tipos de imagen a la respuesta en el OpenAPI |

## 6. Roadmap (fase 3)

Se hizo con la fase 1 cerrada.

### 6.1 Dirección del lugar

Hecho, 2.9.

### 6.2 Menú de acciones por fila

Leí lo que piden `docs/design/ux-redesign-v4/00-research-and-audit.md` (punto 6: "acciones por fila en menú", no
hecho) y `docs/design/UX-AUDIT-CONSULTORIA.md` (línea 259, la vista de ciudad: "acciones por fila en menú contextual"),
y lo que existe:

- Editor: en angosto la fila ya tiene el menú "Más" (`views/activityRow.ts`), con ver en el mapa, mover a otro día,
  subir, bajar, pasar a Ideas y borrar; en ancho quedan en línea.
- Vista de ciudad y `trip.html`: cada fila tiene dos acciones, Mapa y Cómo llegar (`legend-actions` en `cityPage.ts` y
  `tripDetail.ts`): botones con texto en el teléfono y solo iconos en escritorio. La misma consultoría (línea 24) anota
  que en el teléfono ya tienen etiqueta.

Con dos acciones visibles, un menú suma un toque a cada una y no saca nada de la pantalla. Lo que pide la investigación
ya está cubierto donde hay más de dos acciones, así que no lo dupliqué.

### 6.3 Mejoras de movimiento

No hecho. Lo que `docs/design/MOTION-SYSTEM.md` deja pendiente es medir INP y jank en un teléfono real, grabar videos
con el flag prendido y confirmar que un segundo toque durante la transición no se pierde en Chrome Android y Safari iOS.
Nada de eso se puede hacer acá, y agregar animaciones sin esa medición sumaría riesgo sobre algo que ya tuvo una
regresión en esta vuelta. Lo que sí hice de movimiento es el arreglo de `0c10a07d` (2.2), que respeta
`prefers-reduced-motion` igual que antes.

## 7. Issues y PRs

- #208 y #244: arreglados en esta rama (2.8). Se cierran cuando la rama llegue a `main`.
- #245: sigue abierto; esta rama sale de él. Conviene mergear #245 primero y después esta.

## 8. Acciones manuales para vos

1. **Migración 0044** (dirección del lugar), con el backend y el frontend nuevos juntos, cuando la rama esté en `main`.
   `deploy.sh` corre `db:migrate`:

   ```bash
   cd ~/travelmap/deploy/selfhost && ./scripts/deploy.sh --dry-run
   cd ~/travelmap/deploy/selfhost && ./scripts/deploy.sh
   ```

2. **Cuenta de QA**: entrar una vez a mano con la cuenta del audit y completar el paso de crear la passkey (o elegir el
   código por mail), para que el audit con sesión llegue al dashboard (2.8).
3. Las acciones de la primera vuelta que siguen pendientes están en la sección 8 de `2026-12-31-estado-agente.md`.

## 9. Lo que no hice o no se verificó

- **`offline-banner.spec.ts:19` (tokyo) con DPoP prendido**: acá falló 1 de 4 con el build de producción y pasa 12 de
  12 con `VITE_FEATURE_DPOP=false`. También salió flaky en la primera vuelta con el build por defecto. En CI pasó sin
  reintento en las dos corridas de e2e-prodflags. No encontré la causa.
- Los flaky de webkit y mobile de 3.2.
- **`schema-guard.test.ts`** (backend): una vez, con la suite del frontend corriendo al mismo tiempo, un error no
  manejado "terminating connection due to administrator command" al borrar la base temporal con conexiones abiertas.
  Los tests pasaron; corrido solo, tres veces sin el error. No lo arreglé.
- La vuelta a la app del audit de QA después del paso de passkey (2.8).
- Las mejoras de movimiento (6.3).
- ZAP corrió sobre `0d61b9c2`, no sobre el último commit (3.1).
- Impresoras reales.
- Nada se probó en producción.

## 10. Riesgos

- Los specs con los flags de producción corren en un solo navegador (chromium). Webkit y mobile siguen probando los
  flags apagados.
- `offline-banner:19` (9) puede salir rojo en `e2e-prodflags` si falla en todos sus reintentos.

## 11. Decisiones tomadas

- Rama desde `claude/main-verde-roadmap`, porque #245 no está mergeado. PR #246 en borrador con esa base, solo para el CI.
- Arreglar en el producto las tres regresiones que mostraron los flags de producción, y en los specs lo que era del
  test, cada una explicada en su commit.
- Dejar el total de JS, el de CSS y el chunk más grande como estaban (2.5).
- No duplicar el menú por fila (6.2) y no hacer el movimiento sin medición (6.3).
- ZAP también en `pull_request`, solo cuando cambia su propio workflow.

## 12. Decisiones pendientes para vos

1. Las propuestas del fuzz (5.3): 405 para TRACE y `problem+json` en `budget/rates` cambian respuestas.
2. `style-src 'unsafe-inline'` y el aislamiento contra Spectre que marca ZAP (5.2).
3. El orden para mergear: #245 y después esta rama.
4. Las que siguen fuera de alcance: mapa vectorial, `email_conflict`, posicionamiento, Postgres 18 y PostGIS, zod 4 y
   los restos del rename.
