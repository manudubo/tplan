# Estado del agente, 31/12/2026

Trabajo de un agente sobre `manudubo/tplan`, en la rama `claude/main-verde-roadmap` creada desde `main` en `45d000be`.
Sigue el pedido del 31/12 (fases 1 a 4). Nada se mergeó, no hubo force-push ni push a otras ramas, y no se tocó
producción, el servidor, runners, DNS, secretos ni un Keycloak en vivo. No se leyó ningún `.env`, `*.tfvars`, tfstate,
`run-env.sh` ni `.dev.vars` (los scripts del stack local cargan `run-env.sh` solos, sin imprimirlo).

Estados: **hecho** (código y test en la rama, visto correr), **preparado** (listo, falta una acción tuya), **sin
correr** (no se pudo ejecutar acá), **descartado** (con motivo).

## 1. Resumen

- Fase 1: todas las fallas de CI de `main` tienen causa y arreglo en la rama, y los cuatro workflows (CI, Keycloak
  flow, Security & Accessibility y Upgrade compatibility) terminaron en verde en la punta (3.1). Keycloak flow necesitó
  una re-corrida por un hallazgo abierto: con dos pestañas, una clave de la cuenta puede quedar en el navegador después
  de cerrar sesión (sección 3, corrida 3). Queda un flaky preexistente de `main` en `dashboard-auth-pending.test.ts`.
- Un solo bug de producto en los E2E: renombrar un lugar dejaba el link de Maps con el nombre viejo (`e0723901`).
- Fase 2: un hallazgo arreglado (500 en tres rutas de OTP con un correo que el mailer rechaza, `4651ddd3`); el resto,
  sin hallazgos o informativos. JWT manipulados y fuzz corridos contra el stack local; ZAP no se pudo correr.
- Fase 3: verificado en el stack local que el borrador del editor sobrevive al re-login y que dejar de compartir y
  revocar enlaces funciona. El campo de dirección, el menú por fila y el movimiento no se hicieron (sección 6).
- Fase 4: issues y PRs revisados, con recomendación por cada uno; acciones manuales con comandos en la sección 8.

## 2. Ítems

| Ítem | Estado | Commit | Cómo se verificó |
| --- | --- | --- | --- |
| Backend: `token-exchange-terraform.test.ts` | hecho | `1bda9e94` (cherry-pick `-x` de `06c78a93`, rama del 18/12) | Backend local con Postgres 16: 183 archivos, 5578 pasan, 0 fallan. CI de la rama: test-backend, test-backend-rls, postgres18-backend y node24-backend en verde |
| gitleaks: 5 hallazgos | hecho, los 5 son falsos | `1bda9e94` | Leí cada línea (tabla 4.5). gitleaks 8.21.2 local sobre toda la historia de la rama: 1884 commits, sin hallazgos. CI: 2330 commits, "no leaks found" |
| terraform test: 3 fallas | hecho | `2e3c4fc3` | Local con terraform 1.9.8 y el provider 5.10.0 del lockfile: antes 162/3/10, después 175 pasan, 0 fallan. En CI (idp-flow): "Success! 175 passed, 0 failed". Mutaciones: agregar `email` a los default scopes del runtime y `required_for_roles` a `firstName` hacen fallar los tests |
| E2E: feed de noticias vía service worker | hecho (test viejo) | `8a669ab5` | csp chromium 87/87 con `--repeat-each=3`; "news and events" en mobile y mobile-android: 4 fallas sin el cambio, 24/24 con él |
| E2E: pantalla de perfil sin fila Email | hecho (test viejo) | `c7a9b8a8` | 6 specs filtrados por "profile", chromium + mobile + mobile-android: 44/44 |
| E2E: descripción plegada al crear viaje | hecho (test viejo) | `26963010` | chromium + webkit 24/24 con 1 worker |
| E2E: tamaño de los marcadores | hecho (test viejo) | `17b022f9` | lcp-target-size chromium 3/3; medición de cajas en `a78b64f5` y en la rama |
| E2E: fecha fija vencida en mobile-trip-view-tap | hecho (test viejo) | `15b211e1` | mobile + mobile-android 10/10 |
| E2E: renombrar un lugar y su link de Maps | hecho (**bug de producto**) | `e0723901` | `frontend/tests/rename-maps-link.test.ts`, 5 casos, 2 fallan sin el arreglo; demo-parity chromium 17/17 (antes 1 falla y 13 sin correr) |
| Flaky `ui-visual-rules.spec.ts` (390, tarjeta de hoy) | hecho, causa probable (4.6) | `f8b2fb10` | 150 corridas locales sin reproducir; ui-visual-rules chromium 13/13 |
| Bundle budget | hecho: recorte primero, techos después | `55fa2bd2`, `32a13fdf` | `bundle-budget.test.ts` 6/6 local con el build de CI; job accessibility (que lo corre) en verde en la rama |
| Stack local: tema `japan-trip-v6` | hecho | `d920111d` | `scripts/ci/local-real-stack.test.sh` 4/4, falla sin el cambio; `local-verify.sh --run stack` pasa |
| Specs real-stack de cuenta y sesiones | hecho (tests viejos y una carrera) | `d53a1939`, `787e56a8` | Stack local: 21/21 en chromium; `status-v2-inventory.test.ts` 4/4 |
| Spec real-stack de colaboración | hecho (carrera) | `200dfeb5` | Stack local: real-stack-collab 3/3 en chromium |
| OTP con correo que el mailer rechaza: 500 | hecho (**bug de producto**) | `4651ddd3` | 3 tests nuevos, fallan sin el arreglo; 61/61 en los tres archivos |
| Revisión de seguridad posterior a `45a6cdd7` | hecho | | Sección 5 |
| JWT manipulados (`local-verify --run jwt`) | hecho | | Stack local: control 200, los 10 casos de ataque 401 |
| Fuzz de la API (`--run fuzz`) | hecho, con resultado a revisar | | Sección 5.2 |
| ZAP (`--run zap`) | sin correr | | La imagen `ghcr.io/zaproxy/zaproxy:2.16.1` no bajó: el DNS de este entorno no resuelve `pkg-containers.githubusercontent.com` |
| `feat/command-palette` y `feat/print-transit-legs` | ya en main | | Squash de #220 (`5856386a`) y #219 (`de086b39`); `git cherry` marca "+" solo por el squash |
| Restos seguros del rename | descartado por ahora | | Sección 6 |
| Impresión: traslados | ya en main (#219) | | |
| Impresión: campo de dirección con migración | sin hacer | | Sección 6 |
| Borrador del editor tras re-login (F2) | hecho, verificado | | `real-stack-sessions` test 7 (FP-01) en el stack local |
| Dejar de compartir y revocar enlaces (F8) | hecho, verificado | | `real-stack-trips` 4/4 en el stack local, test 2 |
| Menú de acciones por fila y movimiento | sin hacer | | Sección 6 |
| Issues #244, #209, #208 | revisados | | Sección 7 |
| PRs abiertos | revisados | | Sección 7 |

## 3. CI

Los borradores no corren CI (`if: ... || !draft`) y un push a `main` solo corre los unitarios, así que el CI de la
rama se lanzó con `workflow_dispatch`, que corre todo.

### Corrida 1, sobre `32a13fdf`

| Workflow | Resultado |
| --- | --- |
| [CI 52998731336](https://github.com/manudubo/tplan/actions/runs/52998731336) | **success**: todos los jobs en verde, e2e de chromium incluido |
| [Keycloak flow 52998734088](https://github.com/manudubo/tplan/actions/runs/52998734088) | idp-flow falló: terraform test 175/0, tests de scripts 14/0, real-stack 154 + 7 pasan, y luego 39 pasan y 2 fallan (arreglados en `d53a1939`) |
| [Security & Accessibility 52998737216](https://github.com/manudubo/tplan/actions/runs/52998737216) | gitleaks y accessibility en verde |
| [Upgrade compatibility 52998739989](https://github.com/manudubo/tplan/actions/runs/52998739989) | node24-frontend, node24-backend y postgres18-backend en verde |

Números de la corrida 1:

| Job | Resultado |
| --- | --- |
| test-frontend | 416 archivos; 10935 pasan, 8 omitidos |
| test-backend y test-backend-rls | 182 archivos pasan, 2 omitidos; 5573 pasan, 11 omitidos |
| postgres18-backend | 5574 pasan, 10 omitidos |
| node24-backend | 5573 pasan, 11 omitidos |
| node24-frontend | 10935 pasan, 8 omitidos |
| e2e (chromium) | 2370 pasan, 515 omitidos, 2 flaky (pasaron al reintentar), 0 fallan; luego los specs del tema del IdP (1070, 1058 y 1058 pasan) |
| e2e-webkit | 507 pasan, 54 omitidos |
| e2e-mobile | 1520 pasan, 124 omitidos |
| e2e-selfhost | 52 pasan, 2 omitidos |
| gitleaks | 2330 commits, sin hallazgos |
| accessibility | 6/6; 0 violaciones en las páginas |

### Corrida 2, sobre `d53a1939`

| Workflow | Resultado |
| --- | --- |
| [CI 53003858263](https://github.com/manudubo/tplan/actions/runs/53003858263) | test-backend y test-backend-rls fallaron por un comentario mío (abajo). test-frontend falló en `dashboard-auth-pending.test.ts`, un flaky que también falla en `main` (abajo) |
| [Keycloak flow 53003860686](https://github.com/manudubo/tplan/actions/runs/53003860686) | idp-flow: terraform test 175/0; real-stack 154 + 7 pasan, después 40 pasan y 1 falla (real-stack-collab 2, carrera, arreglada en `200dfeb5`). Los dos que fallaban en la corrida 1 pasaron |
| [Security & Accessibility 53003863535](https://github.com/manudubo/tplan/actions/runs/53003863535) | gitleaks y accessibility en verde |
| [Upgrade compatibility 53003866143](https://github.com/manudubo/tplan/actions/runs/53003866143) | node24-frontend en verde; node24-backend y postgres18-backend fallaron por el mismo comentario |

- **Comentario en el inventario de BE-08**: el comentario que agregué a `real-stack-sessions.spec.ts` nombraba
  `API_STATUS_V2`, y `status-v2-inventory.test.ts` cuenta todo archivo que lo nombra como código de compatibilidad
  ("expected [ …(46) ] to deeply equal [ …(47) ]"). Reescribí el comentario sin el nombre (`787e56a8`). Backend local
  completo después: 183 archivos, 5581 pasan, 0 fallan.
- **`frontend/tests/dashboard-auth-pending.test.ts`, flaky preexistente**: "a normal cold check (3.7 s) keeps the
  placeholders" falló con "expected 0 to be greater than 0". En local, con el `frontend/src` de `main`, falla 3 de 15
  corridas del archivo; con el de la rama, 0 de 12; solo, ese test no falló en 15 corridas. En otra corrida falló el test
  siguiente del mismo archivo (placeholders que siguen después de cargar). Lo más probable es que dependa del tiempo real entre tests del
  archivo (las importaciones dinámicas del dashboard resuelven en tiempo real mientras el test usa timers falsos), no de
  esta rama. No encontré la causa exacta y no lo toqué. Está en la sección 9.

### Corrida 3, sobre `200dfeb5` (Security sobre `bf8b3b17`)

| Workflow | Resultado |
| --- | --- |
| [CI 53007127531](https://github.com/manudubo/tplan/actions/runs/53007127531) | **success**, todos los jobs (números en 3.1) |
| [Keycloak flow 53007130206](https://github.com/manudubo/tplan/actions/runs/53007130206) | idp-flow: terraform test 175/0; real-stack 154 + 7 pasan, después 40 pasan y 1 falla: `real-stack-journeys.spec.ts:682` (abajo). Re-corrida del job (la única permitida): **success** |
| [Security & Accessibility 53007132886](https://github.com/manudubo/tplan/actions/runs/53007132886) | gitleaks falló por la tabla de este informe (arreglado en `bf8b3b17`); [53008699098](https://github.com/manudubo/tplan/actions/runs/53008699098) sobre `bf8b3b17`: gitleaks y accessibility en verde |
| [Upgrade compatibility 53007135288](https://github.com/manudubo/tplan/actions/runs/53007135288) | node24-frontend, node24-backend y postgres18-backend en verde |

**Hallazgo abierto, `real-stack-journeys` 5** (cierre de sesión con una segunda pestaña abierta): después de "Sign out"
quedó en `localStorage` la clave `travelmap.passkeyCampaign.<sub>` de la cuenta que cerró sesión ("account keys left in
localStorage after sign-out"). En las corridas 1 y 2 el mismo test pasó. Es un problema de producto, no del test: la
regla SESS-AUDIT-09 dice que un navegador compartido no guarda nada de la cuenta después del cierre de sesión. La clave
no es un secreto (es la copia local del aviso de passkeys). El único lugar que la escribe es `createPrefsStore().save`
(`frontend/src/modules/passkeyCampaign.ts:134`), que solo escribe si `hasSessionHint()`. Dos caminos pueden volver a
poner la marca de sesión después de que `logout()` la borró (`frontend/src/auth/keycloak.ts:1095`): un
`onAuthRefreshSuccess` que termina en la misma pestaña durante la navegación al cierre de sesión, o la segunda pestaña,
que sigue con sesión hasta recibir la señal de "logout" y cuyo `endSession` no borra las claves de la cuenta. No lo
reproduje y no sé cuál de los dos fue, así que no lo arreglé. El test no se tocó. Severidad: baja.

### 3.1 Estado final en la punta de la rama

Los cuatro workflows terminaron en verde: CI y Keycloak flow sobre `200dfeb5`, Upgrade compatibility sobre `200dfeb5`, y
Security & Accessibility sobre `bf8b3b17`. Después de `200dfeb5` solo cambiaron este informe y `.gitleaksignore`.

| Job (corrida 3) | Resultado |
| --- | --- |
| test-frontend | 10935 pasan, 8 omitidos |
| test-backend | 5576 pasan, 11 omitidos |
| e2e (chromium) | 2371 pasan, 515 omitidos, 1 flaky (`demo-parity.spec.ts:332`, visual 375 px, pasó al reintentar), 0 fallan |
| e2e-webkit | 505 pasan, 54 omitidos, 2 flaky (`auth-return-to.spec.ts:70`, `mobile-map-gestures.spec.ts:72`), 0 fallan |
| e2e-mobile | 1519 pasan, 124 omitidos, 1 flaky (`mobile-search.spec.ts:79`), 0 fallan |
| idp-flow (re-corrida) | terraform test 175/0; real-stack 154 + 7 + 41 pasan; 24 y 4 pasan en los pasos siguientes; 0 fallan |

"En verde" acá quiere decir que el job terminó en success. Los flaky de arriba pasaron al reintentar (Playwright con
retries de CI) y no los investigué. El de `real-stack-journeys` 5 necesitó una re-corrida del job y es un hallazgo
abierto (abajo).

### En `main` (`45d000be`), para comparar

[CI 52306421843](https://github.com/manudubo/tplan/actions/runs/52306421843): fallaban test-backend, test-backend-rls,
e2e, e2e-webkit y e2e-mobile. [Keycloak flow 52306867097](https://github.com/manudubo/tplan/actions/runs/52306867097):
idp-flow. [Security 52306432338](https://github.com/manudubo/tplan/actions/runs/52306432338): gitleaks y accessibility
(este último por el bundle budget). [Upgrade 52531301708](https://github.com/manudubo/tplan/actions/runs/52531301708):
postgres18-backend y node24-backend. En la corrida programada del 17/12, chromium: 11 fallan, 1 flaky, 13 sin correr
(serie de demo-parity), 2347 pasan; webkit 10 fallan; mobile 50 fallan.

## 4. Causas raíz de la fase 1

### 4.1 Diferencias con el diagnóstico del pedido

- terraform test: los 3 runs que fallan no son los del pedido. `api-audience.tftest.hcl` pasa. Fallan
  `agent-token-exchange` (`runtime_client_is_exchange_only`), `mcp` (`on`) y `user-profile`
  (`default_is_the_four_attributes_and_no_localization`).
- Los E2E de `main` no corrían en los push desde hacía tiempo: solo la corrida programada los ejecuta. idp-flow del 17/12
  se salteó por el filtro de cambios, así que esos tests nunca habían corrido en verde.
- La rama del 18/12 (`claude/clever-hypatia-ntv99h`, punta `36baecf0`) tiene dos commits que no están en `main`. Traje
  `06c78a93` (test del backend y huellas de gitleaks). No traje `36baecf0` (paso 4 de `smoke.sh` para token exchange y
  `keycloak-apply.sh` que guarda el secreto): no estaba en el pedido y toca scripts del servidor.

### 4.2 Backend

El test esperaba `standard.token.exchange.enabled` dentro de `extra_config`, pero el provider 5.10 rechaza esa clave
ahí y el atributo correcto es `standard_token_exchange_enabled` a nivel del recurso (un `terraform plan` con ese
atributo pasa). El arreglo ya estaba en la rama del 18/12; lo traje con cherry-pick.

### 4.3 terraform test

El provider expone los scopes como `set(string)` y los tests comparaban contra `tolist([...])`: un set nunca es igual a
una lista, así que fallaban aunque el valor fuera el correcto. Además terraform 1.9.8 no corta `||`, y
`length(a.required_for_roles)` fallaba con `null`. Los tests usan `toset([...])` y `try(length(...), 0) == 0`.

### 4.4 E2E, agrupados por causa

| Causa | Specs | Lado | Commit que lo explica |
| --- | --- | --- | --- |
| Noticias y eventos pasaron a `GET /api/public/city-feed` (`9336d0f2`); cuando el service worker toma la página, ese pedido lo hace el SW y `page.route` no lo ve | csp, mobile-unified-errors, los que usan `stubWidgetApis` | test viejo | `9336d0f2` |
| Se sacó la fila Email del perfil (R-01/UX-06) | los de pantalla "profile" de mobileScreens | test viejo | `db5d1fbe` |
| La descripción se pliega tras "Agregar una descripción" (N-03) | trip-create-validation, trips, trip-create-dialog-a11y | test viejo | `ad490fe0` |
| Los marcadores se pintan de 16 px dentro de una caja de 28 px (P-04, "el objetivo táctil sigue igual") | lcp-target-size | test viejo | `aae9c44b` |
| Fecha fija 2026-12-20..22 que ya pasó | mobile-trip-view-tap | test viejo (regla 12) | |
| Renombrar un lugar dejaba `maps_url` con el nombre viejo; el demo con nombres con coma (P-01) lo dejó a la vista | demo-parity | **producto** | `013fe1c0` lo expuso |
| Lectura de `text-align` de un nodo reemplazado | ui-visual-rules (flaky) | test frágil | 4.6 |

Revisé `7599daf` y `536f77d` como pediste. Ninguno rompe por sí solo un E2E de la tabla:

- `7599daf3` prende por defecto las funciones de las rondas 4 y 5, pero solo en `deploy/selfhost` (los `VITE_FEATURE_*`
  de `docker-compose.frontend.yml` y `API_STATUS_V2`, `INVITE_EMAIL_ENABLED`, `DPOP_MODE=log` y
  `PLACES_NEARBY_ENABLED` de `docker-compose.prod.yml`). El build de los E2E de CI no pasa esos `VITE_*` (la única excepción es un build con `VITE_FEATURE_INDOC_HANDOFF` para su spec, `ci.yml:407`), y el backend
  de idp-flow corre sin `API_STATUS_V2`. **Consecuencia**: los E2E de CI prueban la configuración con los flags
  apagados, y producción construye con los flags prendidos. No lo cambié: prender los flags en el build de los E2E
  cambia qué se prueba en toda la suite y conviene hacerlo en un PR propio. Lo mismo vale para el bundle budget, que se
  mide con el build de CI (flags apagados).
- `536f77d8` documentó en la OpenAPI el `credentialId` opcional al borrar una passkey, pero no actualizó
  `real-stack-account` 1b, que seguía esperando solo `{ remaining }` (arreglado en `d53a1939`).

### 4.5 gitleaks

| Huella | Archivo:línea | Qué es |
| --- | --- | --- |
| `e8e68994…` | `frontend/tests/invite-links.test.ts:15` | token de invitación inventado (`abcDEF0123…`) |
| `a75a7843…` | `frontend/tests/dpop.test.ts:58` | JWT sin firmar armado en el test |
| `33f24214…` | `docs/security/mcp-remoto-runbook.md:103` | `curl` que lee el secreto con `$(cat …)`, sin valor |
| `478df983…` | `backend/src/auth/token-exchange.test.ts:19` | JWT de prueba con firma `SUBJECT-SIGNATURE-must-never-be-logged` |
| `a97bc052…` | `backend/src/routes/bank.test.ts:200` | un valor literal de `Idempotency-Key` del test de banco |

Ninguno es real. Las huellas siguen la convención de `docs/security/gitleaks-triage.md`.

### 4.6 Flaky de la tarjeta de hoy

`getComputedStyle` devuelve `""` cuando el nodo ya no tiene ventana viva: la tarjeta se reemplazó o la página se recargó
entre que el test la encontró y leyó el estilo. No lo pude reproducir en 150 corridas locales (`--repeat-each=25`, 6
casos, 4 workers), ni demorando 1,5 s los chunks que montan la tarjeta. Candidatos sin confirmar: el redibujado completo
de `todayNowCard` cuando cambian las notas, `onNewDay`, el segundo `onLoaded` de `loadTrip` y la recarga por
`vite:preloadError` de `swRegister`. El test ahora usa `toHaveCSS`, que reintenta sobre el nodo actual: no afloja la
aserción (sigue pidiendo `start`).

### 4.7 Bundle

Recorte: la hoja de motion v2 se importaba siempre; ahora solo con el flag prendido (`55fa2bd2`), 440 B menos de CSS en
index, tokyo y trip-edit, con test. Probé separar `prefersReducedMotion` y lo revertí: el JS de index crecía 128 B.
Después subí los techos a `ceil(medido × 1,02)` con el build de CI y dejé el desglose por página contra `a78b64f5` en
la nota del archivo (trip-edit +9978 B por el editor, sortable, geocoder, tema de portada, enlaces de invitación y
motion; dashboard +3573 B; index y tokyo unos +4100 B). La nota dice que no lo aprobaste vos. El próximo recorte
posible es plegar los flags en tiempo de build.

## 5. Seguridad de lo posterior a `45a6cdd7`

### 5.1 Revisión de código

| Área | Resultado |
| --- | --- |
| Invitaciones por enlace (`routes/invite-links.ts`, `db/queries/invite-links.ts`) | Sin hallazgos. Tokens de 256 bits, se guarda el SHA-256, solo el dueño administra, unión atómica, enlaces de un ex dueño muertos, límites por tasa y `no-store` |
| Token exchange (`auth/token-exchange.ts`) | Informativo: los claims del token intercambiado se decodifican sin verificar firma, porque vienen del endpoint de token de Keycloak por la URL configurada. Revisa iss, sub, azp, aud, TTL ≤ 600 y que el scope no se amplíe. Solo corre con `AGENT_TOKEN_EXCHANGE` en on o shadow |
| DPoP (`auth/dpop.ts`) | Sin hallazgos. Solo registra, nunca rechaza; ES256 P-256, sin jwk privada, store de replay acotado; la clave del navegador no es extraíble |
| RLS (`db/rls.ts`) | Informativo: apagado por defecto. Conexión por pedido con los settings limpiados al final. Caso borde: consultas concurrentes dentro de una transacción comparten el cliente |
| MCP HTTP con OAuth (`tools/mcp-tplan/auth.mjs`, `http.mjs`) | Sin hallazgos. JWKS, aud igual al recurso canónico, lista de azp, chequeo de Origin, 127.0.0.1 por defecto, no desplegado |
| Agente planner (`agent/accept.ts`) | Sin hallazgos. Todo o nada dentro del lock de escritura, operaciones limitadas al viaje |
| Flags prendidos por defecto en `docker-compose.prod.yml` | `API_STATUS_V2`, `WEB_VITALS_BEACON_ENABLED`, `INVITE_EMAIL_ENABLED`, `PLACES_NEARBY_ENABLED` en true y `DPOP_MODE=log`. Invitación por mail: límites por IP y viaje, topes de pendientes, texto escapado y truncado. Lugares cercanos: auth, correo verificado y permiso de lectura sobre el viaje. Sin hallazgos |
| OTP con correo que el mailer rechaza | **Bajo, arreglado** en `4651ddd3`. Ver 5.2 |
| Cierre de sesión con dos pestañas | **Bajo, abierto**: una clave de la cuenta puede quedar en `localStorage` (sección 3, corrida 3) |
| Accesibilidad de los marcadores | Bajo, preexistente: la caja del hotel y la de la parada más cercana se tocan por 1 px (ya pasaba en `a78b64f5`) |

### 5.2 Contra el stack local

`scripts/verify/local-verify.sh all` en simulacro: sale 0 e imprime los comandos. `local-verify.test.sh` pasa.

Con `--run`, solo contra el stack local (`local-real-stack.sh`, Keycloak 26.8.1 en :8280):

- `tf-test`: 175 pasan.
- `stack`: fallaba porque el script enlazaba solo el tema `japan-trip` y el realm usa `japan-trip-v6`. Arreglado en
  `d920111d`; después levanta entero.
- `jwt`: control 200, y 401 para sin header, alg none, expirado firmado, expirado, key confusion, firma quitada,
  audiencia equivocada (firmado y sin firmar) e issuer equivocado (firmado y sin firmar). En la primera corrida el control
  dio 201 porque era la primera llamada del usuario y el stack corre sin `API_STATUS_V2`; con la fila ya creada da 200.
- `fuzz` (schemathesis 4.1.0, 962 casos): 167 fallas únicas y 1 error. Los dos **500** son el hallazgo:
  - **Severidad**: baja.
  - **Archivo** (líneas en `45d000be`): `backend/src/routes/auth.ts:41` (otp-request), `:94` (email-verify/request) y
    `backend/src/routes/password-change.ts:59`.
  - **Escenario**: una cuenta cuyo correo no pasa `isSafeAddress` (sin TLD, como `e2e-test@local`, o con caracteres no
    ASCII) pide un código. `sendOtpEmail` tira y la ruta responde 500 después de guardar el código. No filtra datos ni
    manda mail, pero responde un error no documentado.
  - **Test**: `auth-otp.test.ts`, `email-verify.test.ts` y `auth-flows-contract.test.ts`, "an address the mailer refuses
    (no TLD)".
  - **Arreglo**: 422 `no_email`, que la OpenAPI ya documenta para las tres rutas.
- El resto del fuzz no es un riesgo, pero conviene que lo mires: 87 "Unsupported method incorrect response" (TRACE
  devuelve 404 en vez de 405), 70 "rejected schema-compliant request" (casi todos 429 del límite por tasa y 400 por
  `If-Match` con bytes no ASCII), 3 "accepted schema-violating" (429 antes de validar), y 1 error de serialización de
  schemathesis con `image/webp` en `PUT /cover`. No cambié nada de esto: o es una regla del API (rate limit antes de
  validar) o es la OpenAPI la que debería decir más, y eso es una decisión tuya.
- `zap`: sin correr (sección 2).
- `e2e-real`: no corrí la suite entera. Corrí `real-stack-sessions`, `real-stack-account` (21/21) y `real-stack-trips`
  (4/4).

## 6. Roadmap (fase 3)

| Ítem | Estado | Motivo |
| --- | --- | --- |
| 1. Restos seguros del rename (05, sección 2) | descartado por ahora | Las filas 1 a 3 ya están: el repo se renombró y "PruebaMapJapan" queda solo en docs históricas, el parche de archivo, un comentario de la migración 0000, el script de medición de V4-09 y el test guardián `repo-rename-refs.test.ts`. Lo demás no es seguro solo: el plan G (`jp-` a `tp-`) pide no tener ramas de UI abiertas (hay 10 PRs), el plan C va con A o B (decisión tuya), la fila 8 (base local `japan_trip`) rompe volúmenes locales, la 13 es cosmética, y la 11 (`LEGACY_CACHE_PREFIX`) espera dos releases que no puedo contar desde acá |
| 2. Impresión: traslados | ya en main (#219) | |
| 2. Impresión: campo de dirección | sin hacer | Toca unos 25 archivos (migración 0044, esquema, validación, OpenAPI, export, import, vista del agente, editor, impresión, fixtures) y pide capturas de la revisión de UI. Prioricé dejar el CI en verde y la revisión de seguridad |
| 3. Borrador tras re-login y enlaces | hecho, verificado | Sección 2. Diferencia con el roadmap: dice que "pausar un enlace conserva el slug", pero el spec y el producto hacen otra cosa: al volver a compartir después de desmarcar, el slug cambia y el viejo queda en 404 (ID-D06). Actualicé el roadmap con lo que hace el producto |
| 4. Menú de acciones por fila y movimiento | sin hacer | Mismo motivo que la dirección |

Recomendaciones cortas para lo que pediste no hacer sin tu decisión:

- **Mapa vectorial**: esperar. El bundle de trip-edit ya está en el techo, y un mapa vectorial suma cientos de KB.
  Conviene medirlo en una rama propia contra el presupuesto antes de decidir.
- **`email_conflict` (F1)**: mantener el rechazo con mensaje honesto. Un re-enlace automático por correo abre la puerta
  a que alguien tome una cuenta ajena. Lo que falta es decidir quién lo resuelve y con qué prueba.
- **Posicionamiento**: planificador genérico, como dice el brief, con el demo de Japón 2026 completo. La landing y el
  demo ya van en esa línea.
- **Postgres 18 y PostGIS**: postgres18-backend pasa en CI (5574 pasan). Seguir el runbook
  `docs/security/upgrade-postgres-18-postgis.md` con backup y simulacro de restore antes.
- **zod 4**: en una tarea propia, después de mergear esta rama, porque toca todas las validaciones.

## 7. Issues y PRs (fase 4)

### Issues

| Issue | ¿Es real? | Evidencia |
| --- | --- | --- |
| #244 (el dashboard muestra "Sign in…") | No es bug de producto | La auditoría de QA corre contra `https://manudubo.github.io/tplan/` con `QA_IDP_ORIGIN` vacío (corrida 52397263275, job 162076468231), y `scripts/qa/e2e-audit.mjs:266` no inicia sesión sin esa variable: la auditoría es anónima y el dashboard pide iniciar sesión, como corresponde |
| #208 (timeout esperando `#password`) | Real, en el script de QA, no en el producto | `e2e-audit.mjs:293-294` llena `#username` y `#password` en la misma página, pero el flujo del realm pide primero el usuario y después la contraseña (`terraform/keycloak/flows.tf`: `auth-username-form` y luego `auth-password-form`; tema `japan-trip-v6` con `login-username.ftl`). Verificado leyendo el código, no corrido. Hoy no se ve porque sin `QA_IDP_ORIGIN` no hay login |
| #209 (objetivos de menos de 48 px) | En parte | Los marcadores tienen caja de 28 px (32 el hotel): cumplen WCAG 2.5.8 AA (24 px, lo que pide `lcp-target-size`), no AAA (44 px) ni Material (48 px). Además las cajas del hotel y la parada más cercana se tocan por 1 px. Subir el tamaño es decisión tuya |

### PRs

| PR | Recomendación | Motivo |
| --- | --- | --- |
| #165 | mergear, si confirmás el dato | Docs (`.planning/ROADMAP.md`, `SELF-HOSTING.md`): la política de clientes que describe ya está aplicada. Sin conflictos y en verde |
| #205 | rehacer | Keycloak 26.8.1 a 26.8.2-4, con fallas; el Dockerfile de main sigue en 26.8.1 sin digest. Rehacer con digest y con Keycloak flow en verde |
| #210, #212, #216 | cerrar | Informes de la auditoría de QA, ya viejos |
| #224 | rehacer sobre esta rama | webkit con 2 workers en todos lados: el cambio es correcto (coincide con lo que vi con 4 workers en local), pero `ci.yml` sigue con 3 en self-hosted, y sus fallas eran las de main |
| #225 | mergear | Arregla el flaky del anuncio de deeplink; sin conflictos y en verde |
| #233 | cerrar | Bumps de docker-compose con conflictos; main ya fija digests (cloudflared, mailpit). Que lo rehaga Dependabot o `pin-image-digests.sh` |
| #234 | mergear | setup-node 7.2.0; sin conflictos y en verde |
| #235 | rehacer después de esta rama | Bumps menores de npm (concurrently, keycloak-js, vite, resend…); sus fallas (e2e-webkit, e2e-mobile, accessibility) son las de main. Rebase y correr de nuevo |

## 8. Acciones manuales para vos

Nada de esto lo puede hacer un agente. El checkout del servidor es `~/travelmap`.

1. **Rotar o borrar el secreto de `japan-trip-worker`** (pendiente desde la ronda 1; runbook
   `docs/security/rotate-japan-trip-worker-secret.md`). Primero confirmá que producción no tiene el cliente:

   ```bash
   cd ~/travelmap/deploy/selfhost && docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh get clients -r japan-trip -q clientId=japan-trip-worker --fields id,clientId
   ```

   Tiene que dar `[ ]`. En tu Keycloak local, con Terraform:

   ```bash
   cd ~/travelmap/terraform/keycloak && terraform apply -var-file=local.tfvars -replace='keycloak_openid_client.japan_trip_worker[0]'
   ```

   Después anotá la fecha en "Rotation record" de `docs/security/gitleaks-triage.md`, sin el valor.

2. **Recargar Caddy y borrar los logs de acceso viejos**. Caddy escribe el log a stdout, así que el log vive en el
   json-file de Docker del contenedor del proxy. Recrear el contenedor carga el filtro nuevo (Caddy lee los snippets
   solo al arrancar) y descarta los logs viejos, que pueden tener claves BYOK y códigos OIDC:

   ```bash
   cd ~/travelmap/deploy/selfhost && git pull --ff-only && ./scripts/compose.sh up -d --force-recreate proxy
   ```

   Con `INGRESS=caddy` el servicio es `proxy-public` en lugar de `proxy`.

3. **Migraciones 0035 a 0043**, con el backend y el frontend nuevos juntos. `deploy.sh` corre `db:migrate`:

   ```bash
   cd ~/travelmap/deploy/selfhost && ./scripts/deploy.sh --dry-run
   cd ~/travelmap/deploy/selfhost && ./scripts/deploy.sh
   ```

4. **Flags**, en el orden de `17-estado-ronda-3.md`: `PASSKEYS_FROM_BACKEND=true` antes de los roles v2 del token;
   `API_STATUS_V2` ya es true por defecto en `docker-compose.prod.yml`; `AI_AGENT_ENABLED=true` después de la migración
   0038; `STEPUP_REQUIRE_ACR` y `VITE_STEPUP_ACR` solo después del LoA del realm en un clon `-vN` probado. Se cambian en
   `~/travelmap/deploy/selfhost/.env` y se aplican con:

   ```bash
   cd ~/travelmap/deploy/selfhost && ./scripts/deploy.sh --no-build
   ```

5. **Decidir sobre esta rama**: mergearla (o pedirme que la mergee) cuando quieras. Esta tarea no mergeó nada.

## 9. Lo que no se verificó

- ZAP (la imagen no se pudo bajar en este entorno).
- La suite `e2e-real` completa en local; solo los tres specs real-stack de 5.2.
- La causa exacta del flaky de la tarjeta de hoy (4.6).
- #208 se verificó leyendo el código, sin correr el script de QA.
- Impresoras reales y los diálogos de impresión de Safari y Firefox (V4-08).
- Los flaky que pasaron al reintentar: en la corrida 1, `editor-offline-outbox.spec.ts:67` y `offline-banner.spec.ts:19`;
  en la corrida 3, los de 3.1. No los investigué.
- La causa exacta del flaky de `dashboard-auth-pending.test.ts` (3, corrida 2), que también falla en `main`.
- La causa de la clave que quedó tras cerrar sesión en `real-stack-journeys` 5 (3, corrida 3).
- Nada se probó en producción.
- Los dos casos de webkit que con 4 workers en el contenedor local agotan el tiempo en `waitForURL`; en CI, con 2
  workers, webkit pasa.

## 10. Riesgos

- `tests/e2e/mobile-collab-visible.spec.ts` usa fechas fijas (`2027-01-10` a `2027-01-12` y otras de 2027). Se rompe
  alrededor del 12/1/2027, como pasó con mobile-trip-view-tap. No lo cambié porque todavía pasa; conviene pasarlo a
  `isoFromToday` antes de esa fecha.

- Los E2E de CI y el bundle budget prueban los flags apagados, y producción los construye prendidos (4.4, sobre
  `7599daf3`). Un problema que solo aparece con un flag prendido no lo ve ningún E2E de CI.

## 11. Decisiones tomadas

- Ver el CI con `workflow_dispatch` en la rama, porque un borrador no corre nada. El PR borrador es solo para el link.
- Traer `06c78a93` de la rama del 18/12 y dejar `36baecf0`, porque el segundo toca scripts del servidor y no se pidió.
- Subir los techos del bundle después del recorte, con la razón por página escrita.
- Arreglar el flaky con `toHaveCSS` y documentar la causa como probable.
- No tocar el resto de las fallas del fuzz (5.2).
- No hacer el campo de dirección ni el menú por fila en esta tarea (6).

## 12. Decisiones pendientes para vos

1. Aprobar los techos nuevos del bundle (`frontend/build/bundle-budget.json`).
1. Si querés que siga con la clave que queda tras cerrar sesión con dos pestañas (`real-stack-journeys` 5): mi
   propuesta es que `logout()` impida volver a poner la marca de sesión en esa pestaña, y que la otra pestaña borre las
   claves de la cuenta cuando confirma que la sesión terminó por la señal de "logout".
2. Qué hacer con las fallas del fuzz que no son 500 (TRACE con 404, rate limit antes de validar, OpenAPI).
3. Si los marcadores suben a 44 o 48 px (#209).
4. Los PRs de la sección 7 y el orden para mergear esta rama.
5. Las del roadmap: mapa vectorial, `email_conflict`, posicionamiento, Postgres 18 y PostGIS, zod 4.
