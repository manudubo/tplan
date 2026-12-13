# Estado de ejecución del plan de acción

Ejecución del plan de acción de la auditoría del 2026-12-12 (informe sobre el commit 45a6cdd), en la rama
`claude/clever-hypatia-ntv99h`, en dos rondas:

- **Ronda 1**: olas 1 a 6, entre los commits c45fa37 y c570757 (cierre del informe en 27fc29a).
- **Ronda 2**: los pendientes del repo, olas A a E, entre los commits b8d5133 y el que actualiza este informe.
- **Ronda 3**: integración con main, paquetes de PR, revisión y verificación preparada. Su estado está en
  [17-estado-ronda-3.md](17-estado-ronda-3.md) y el plan de PRs en [16-plan-de-prs.md](16-plan-de-prs.md).

Sin PR, sin cambios en producción, en el servidor, en secretos, en runners, en DNS ni en un Keycloak en vivo. Lo que
necesita esas acciones quedó preparado (script, diff, flag apagado o runbook) y figura al final como acción manual del
dueño.

Estados: **hecho** (código y test de regresión en la rama), **ya arreglado** / **no vigente** (verificado en el código
actual antes de tocarlo), **preparado y pendiente de vos** (listo en el repo, falta una acción en vivo o prender un
flag), **pospuesto** (con el motivo).

En la ronda 2 el dueño pidió que toda decisión que el agente pudiera tomar la tomara él. Las decisiones tomadas están en
la sección "Decisiones tomadas en la ronda 2", cada una con su motivo. Lo único que queda para el dueño es lo que
necesita su mano: prender flags, desplegar y los pasos en vivo.

## Suites al cierre de la ronda 2

Corrida completa sobre a055105 más este informe, todo en verde:

| Suite | Resultado |
|---|---|
| frontend `npm run typecheck` | limpio |
| frontend `npx vitest run` | 357 archivos, 9756 tests ok, 8 omitidos, 0 fallas |
| backend `npx tsc --noEmit` | limpio |
| backend `npx vitest run` (Postgres local) | 156 archivos, 4935 tests ok, 0 fallas |
| `npx tsc --noEmit -p tests` (specs E2E) | limpio |
| `node --test tools/mcp-tplan/server.test.mjs` | 24 ok, 0 fallas |
| `node --test scripts/agents/*.test.mjs scripts/qa/*.test.mjs` | 37 ok, 0 fallas |
| `bash deploy/selfhost/tests/scripts.test.sh` | 1064 ok, 0 fallas |
| `bash deploy/selfhost/tests/runner.test.sh` | 169 ok, 0 fallas |
| `bash scripts/ci/docker-pull-retry.test.sh` | 54 ok, 0 fallas |

Los 8 omitidos del frontend son los mismos de la ronda 1 (tests marcados `skip` a propósito).

No hubo navegadores en el entorno (la descarga de Playwright estaba bloqueada a propósito) ni binarios de terraform o
shellcheck: ninguna captura del skill ui-review, ni ui-layout-lint, ni E2E, ni `terraform test` se corrieron. La lista
completa está en "Escrito, sin correr".

## Ronda 2: ítems del pedido

| # | Ítem | Estado | Commits | Nota |
|---|---|---|---|---|
| 1 | DB-03 | hecho | b8d5133, ce53e91 | Las altas (destino, día, lugar, gasto, colaborador) y el PUT de hotel corren dentro de `withTripWriteLock`, la misma transacción que los DELETE: el chequeo de permiso y la escritura ya no tienen ventana entre sí. |
| 2 | SV-04 | hecho | ec82806 | Migración 0037: `version` en trips, trip_budgets y trip_expenses, y `order_version` en days. Trip, presupuesto, tasas y gastos honran If-Match (409 si está vencido, ETag en la respuesta); reordenar exige If-Match contra `order_version` (428 sin él). El frontend manda las versiones; fakes (QA-01), `contracts/` y OpenAPI actualizados. El 400 `if_match_not_supported` se fue. |
| 3 | SV-03 | hecho | a1fee18, 4374573 | Cuotas por viaje: 60 destinos, 2000 lugares y 500 días, con 422 `trip_quota_exceeded` en problem+json. Colaboradores: el tope de 10 ya existía (409 `collaborator_limit`); ahora se cuenta bajo el lock. |
| 4 | BE-08 puntos 4 a 9 | preparado y pendiente de vos | 93aebe5, cd8025d, c808785, 139634c, 47a2a2a, 2cd976b, 1b4d282 | Plan de transición en `docs/api/status-codes-transition.md`, con clientes afectados y orden de despliegue. Puntos 4, 6, 7 y 8 escritos detrás de `API_STATUS_V2` (apagado). El punto 5 (`Location` en cada 201) es aditivo y quedó prendido. El punto 9 se decidió no hacer. El frontend ya acepta los dos códigos de If-Match vencido (`statusCompat.ts`). |
| 5 | DS-04 | hecho | 954b6b6, dd1c048 | Nombres de la demo en `backend/src/db/seed.ts` iguales a los del frontend. Mont Deus y Hounokidaira ya no comparten URL: cada lugar usa un link de búsqueda por coordenadas, con test que falla si dos lugares con coordenadas distintas comparten URL. |
| 6 | FP-01 / UX-12 y FP-09 | hecho (E2E escrito, sin correr) | 8628267, ac31f0e, b5d7d9c, ef4c92d | Cola del editor en IndexedDB (`tplan-editor-outbox`), por cuenta y viaje, con su If-Match e Idempotency-Key; reintento al volver la conexión y al reabrir; estado visible (en el dispositivo, reintentando, fallido, conflicto en 409/412). FP-09: preguntas del planner y paradas en curso sobreviven a una recarga. Diseño en `docs/design/editor-persistent-queue.md`. |
| 7 | UX-03 | hecho (E2E escrito, sin correr) | ac2db72, 40fc314, 076f4e3, e3c2651, db7646c, ef5f4c4, 2805c32, 70aa822 | Un viaje existente abre en su ciudad (hash, último día visto, parada única, ruta); "Populares en X" desde `/api/suggestions`; aviso con motivo y reintento con la misma Idempotency-Key si la primera parada no se guarda; texto para `trip_quota_exceeded`; chips de fecha en una fila a 390 px. |
| 8 | DS-13 / UX-13 | hecho | 8f3333a, 78cdcc0 | `demoTripDates.ts` reemplaza los rangos `city.*.range` y las claves de tarjeta; la cuenta regresiva apunta al primer día del itinerario y, pasada la fecha, dice las fechas del viaje en palabras; el título del HTML es el h1 de la página más el nombre del viaje. La pantalla "creando" tiene un solo h1. |
| 9 | QA-10 | hecho | d5decaa | Se corrigieron 8 llamadas a `expectNoSideScroll` (no solo la de `budget-es.spec`). Nuevo `tests/tsconfig.json` y paso de CI "Typecheck E2E specs" para que no vuelva a pasar. |
| 10 | Revisión visual | sin navegador | - | Lint estático y tests corridos; capturas pendientes, listadas en las acciones manuales. |
| 11 | OPS-03 y OPS-01 | preparado y pendiente de vos | 79bad2b, d363df3, f82b3ab, f1cba6c, cba60bf | Script de digests (`pin-image-digests.sh`, las 7 imágenes en `image-digests.pending` hasta correr `--write` con red); `docker-pull-retry.sh` verifica el digest; `release-images.yml` construye main en GitHub con provenance y SBOM y el host despliega por digest (`deploy-release.sh`) detrás de `MAIN_BUILD_ON_GITHUB`; runner JIT, limpieza entre jobs y nftables por usuario. Runbook: `docs/security/ops-03-runners-efimeros.md`. |
| 12 | OPS-02 / M3 | hecho; configuración pendiente de vos | d45a157 | `BACKUP_AGE_RECIPIENTS_FILE` en `.env.example` (vacío) y en `SELF-HOSTING.md`; `status.sh` avisa si los backups salen sin cifrar. El backup corre en el host con un timer de systemd, así que en compose solo se corrigió un comentario. |
| 13 | A3 | preparado y pendiente de vos | 7ebcde9 | Sección admin de `SELF-HOSTING.md` con el listener de la tailnet en :9443. Runbook `docs/security/mfa-master-realm.md` y flujo clonado `master-browser-passkey-v2` en `terraform/keycloak/master-mfa.tf`, apagado. |
| 14 | IDP-03 / AI-10 | preparado y pendiente de vos | 404732e | `terraform/keycloak/account-roles-v2.tf`: scope `japan-trip-frontend-account-v2` con solo `view-profile`, apagado por variable; tftest escrito, sin correr. |
| 15 | Agente planner | hecho, apagado | f582295, 553d893, e97b866, b9402a1, 42228e5, 851e11a | Adaptadores Gemini, OpenAI y OpenRouter con fetch; migración 0038 (`agent_runs`, `agent_proposals`, retención de 30 días); rutas `/api/agent` (correr, ver, aceptar) que dan 404 con `AI_AGENT_ENABLED` apagado; la clave la pone el usuario en `X-AI-Key` y no se guarda; topes de 10 corridas cada 10 minutos por usuario, 30 por hora por IP y 50 por día. Evals de inyección ampliados. Cliente en el frontend, sin pantalla. Nunca se probó contra las APIs reales. |
| 16 | Spike Svelte | hecho | a055105 | Se borró `spikes/svelte-profile/` en un commit aparte. `docs/design/svelte5-spike-perfil.md` queda como registro, con una nota de que el código se borró y cómo recuperarlo. |
| 17 | Este informe | hecho | (este commit) | Tabla, hashes corregidos, decisiones y acciones manuales. |
| 18 | Suite completa | hecho | - | Números arriba. |

## Tabla completa por hallazgo

| Hallazgo | Estado | Commit | Nota |
|---|---|---|---|
| SV-01 / BE-01 | hecho | ce6b925 | El reset se ata al sujeto de Keycloak de la fila (`expectedUserId`) y excluye cuentas con `deletion_state`. |
| AU-02 | hecho | 1b45f86 | Tope acumulado de intentos fallidos de OTP por cuenta y propósito (migración 0035). |
| IDP-01 / M5 | hecho | b14d471 | Recuperar ya no convierte una cuenta passkey-only en una con contraseña. |
| Guion del anexo 12 | hecho, sin correr | bfb07b0 | E2E real-stack de SV-01 e IDP-01; necesita navegador. |
| AU-01 | preparado y pendiente de vos | cd69c17 | La parte de código va en ce6b925; la de realm (FGAP v2) está en `docs/security/recovery-hardening-pending.md`. |
| SV-05 | hecho | cc9926a, bbdc0fc | Sin e-mails como nombre visible ni en respuestas a miembros; test de contrato que falla con "@". |
| SV-06 | hecho | 885ff4b | `ensureUserProvisioned` en geocode, sugerencias y city-feed. |
| A4 | hecho | 2c27d38 | hono 4.13.24 y @hono/node-server 2.1.11; el bypass con %0A/%0D no se reprodujo en la versión anterior, el test de regresión queda igual. |
| Dependencias (dompurify) | hecho | 1ad09c3 | dompurify 3.5.1. La subida a zod 4 se pospone: cambia la API de errores que usan validación, OpenAPI y el esquema del planner. |
| A2 | preparado y pendiente de vos | ad2e0f9 | Triage de gitleaks en `docs/security/gitleaks-triage.md` y runbook de rotación del secreto de japan-trip-worker. La rotación es tuya. |
| SV-03 / BE-02 | hecho | ae2a6f3, a1fee18, 4374573 | `.max()` en zod y CHECK en la base (migración 0036). Ronda 2: cuotas por viaje (60 destinos, 2000 lugares, 500 días) con 422 `trip_quota_exceeded`; colaboradores contados bajo el lock. |
| SV-02 / B1 / DB-03 | hecho | 3b16029, 5545416, b8d5133, ce53e91 | If-Match en los DELETE de contenido y en mover; chequeo de permiso dentro de la transacción. Ronda 2: también las altas y el PUT de hotel. |
| SV-04 | hecho | f221ee3, ec82806 | Ronda 2: trips, presupuesto, tasas, gastos y orden de días versionados (migración 0037) con If-Match y ETag; el frontend manda la versión. |
| DB-06 / BE-05 | hecho | b2fb0fe | statement_timeout, lock_timeout e idle_in_transaction_session_timeout en el pool. |
| DB-14 / OPS-17 | preparado y pendiente de vos | 4d7a952 | Rol `travelmap_app` sin DDL: script `split-app-role.sql` y runbook `docs/security/db-app-role.md`. |
| DB-01 | hecho | 35dcf6e | `schema.ts` como fuente de verdad con test de deriva; se quitó `db:push`. |
| FP-02 | hecho | baecbca | Errores no previstos del planner como falla visible con reintento. |
| FP-09 | hecho | aec3c7b, b5d7d9c | Ruta y borrador del planner en sessionStorage; atrás del sistema dentro del diálogo. Ronda 2: preguntas (con respuestas y posición) y paradas en curso (con los tramos ya listos) se guardan y se reanudan sin volver a pedirlas. |
| FP-03 | hecho | 57b846f | Idempotency-Key en altas de destino, día y lugar. |
| FP-01 / UX-12 | hecho (E2E escrito, sin correr) | 8628267, ac31f0e, ef4c92d | Cola del editor en IndexedDB, reenviada al reabrir con su If-Match e Idempotency-Key; estado visible. Detalle y fuera de alcance en `docs/design/editor-persistent-queue.md`. Faltan capturas. |
| IDP-03 / AI-10 | preparado y pendiente de vos | ec2a699, 404732e | Scopes aplicados en el backend para clientes fuera de la SPA; audiencia `japan-trip-api` en Terraform apagada. Roles de `account` en el token de la SPA: clon v2 con solo `view-profile` (`account-roles-v2.tf`), apagado; pasos en `docs/security/api-audience-and-scopes.md`. |
| A1 / OPS-01 / OPS-04 | preparado y pendiente de vos | 2739d34, 303d7c3, f82b3ab | PR y Dependabot en runners de GitHub; self-hosted solo para main con `--ignore-scripts`. Ronda 2: build de main en GitHub y deploy por digest detrás de `MAIN_BUILD_ON_GITHUB` (ver OPS-03). |
| OPS-03 | preparado y pendiente de vos | 79bad2b, d363df3, f82b3ab, f1cba6c, cba60bf | Ver ítem 11 de la ronda 2. Todo apagado: `docs/security/ops-03-runners-efimeros.md`. |
| IDP-04 | hecho | 275e4d8 | El Keycloak de CI escucha solo en loopback. |
| AI-01 / AI-02 / AI-03 / OPS-06 | preparado y pendiente de vos | 372f0db | QA con LLM partido en análisis sin escritura y publicación sin secretos. Se activa al mergear. |
| A3 | preparado y pendiente de vos | e86d28f, 7ebcde9 | Consola de admin solo por un listener de la tailnet; 404 en el sitio público. Ronda 2: sección admin de `SELF-HOSTING.md` y MFA en master preparado (`mfa-master-realm.md`, flujo clonado apagado). |
| OPS-02 / M3 | hecho; configuración pendiente de vos | b4d74a2, e1d0376, d45a157 | Backups cifrados con age, incluido el ledger de borrados. Ronda 2: `.env.example`, `SELF-HOSTING.md` y aviso en `status.sh`. |
| Anexo 14 (commit desplegado) | hecho | 9a04eab | `version.json` en el build, label OCI en la imagen del backend, commit en el log de arranque y en `status.sh`. La API no lo expone (SEC-24). |
| DS-01 | hecho | f9784a5 | Pares relleno/tinta en los dos temas. |
| DS-02 | hecho | 93c57cb | Verde de éxito como relleno con su tinta. |
| DS-03 | hecho | 4812686 | Búsqueda global como combobox ARIA. |
| DS-04 | hecho | 3ee437e, 954b6b6, dd1c048 | Links de la demo solo en la demo; nombres del seed alineados; cada centro de ski con su propia URL. |
| UX-01 | hecho | e7046c5 | Código `upstream_unavailable`; el status sigue en 502. |
| UX-02 | hecho | 80f6619 | El rate limit muestra la espera real del servidor. El límite por usuario es una decisión de producto pendiente. |
| UX-14 | hecho | 885cf9d | Un solo aviso sin conexión. |
| PRD-01 | hecho | fc92387 | La fila de la ciudad cuenta días de estadía. |
| UX-09 | hecho | 3bbf3e2 | Días, rangos, países y mapa en el idioma de la app. |
| DS-13 / UX-13 | hecho | 5256474, 8f3333a, 78cdcc0 | Fechas y horas con Intl. Ronda 2: rangos, cuenta regresiva de la demo, título del HTML y un solo h1 en "creando". |
| FP-15 | hecho | 0fcbccd | Los 422 llevan `code` y `params`; un solo helper los traduce. |
| PRD-03 | hecho | 5d60d56 | Una sola acción "Dejar de compartir". |
| PRD-02 | hecho; despliegue pendiente de vos | 8c54653, de74288, e37c5be | Se olvida la cookie de login hint al borrar la cuenta y "Recordarme" queda sin tildar en el tema clonado `japan-trip-v5`. |
| PRD-05 | hecho; despliegue pendiente de vos | 7fc2c9d | Un solo término, "passkey". |
| REF-03 | hecho | 46b5c97 | Crear el viaje empezando por el destino (`VITE_FEATURE_DEST_FIRST`). |
| UX-03 | hecho (E2E escrito, sin correr) | 53dbec9, ac2db72, 40fc314, 076f4e3, e3c2651, db7646c, ef5f4c4, 2805c32, 70aa822 | Foco al buscador del día y atajo de 5 días. Ronda 2: ver ítem 7. Capturas pendientes. |
| QA-01 | hecho | cf786db, ec82806 | Fake de trips fiel a If-Match con contrato común; en la ronda 2 también fiel a las versiones. |
| QA-02 | hecho, sin correr | eac05fd | E2E de colaboración entre dos usuarios en el stack real. |
| QA-03 | hecho | 72ef1b2, 09fed32 | axe en CI sobre el tema activo v5. |
| QA-10 | hecho | ea96ad6, d5decaa | 112 tests en node. Ronda 2: las 8 llamadas mal formadas a `expectNoSideScroll` y typecheck de los specs en CI. |
| AI-05 / AI-06 (ola 5 S) | hecho | 0940ce3, 7e74de9 | `AGENTS.md` como fuente única con test de rutas, comandos y puertos; `CLAUDE.md` lo importa; `.claude/settings.json` con deny, ask y hooks. |
| AI-07 / AI-08 (ola 5 T) | hecho | 75f5a8e, 36e69a3, abdeddc, b733a10, 9e9522f | Esquema zod compartido, salida estructurada por proveedor y evals mínimos. Sin confirmar: OpenRouter y topes de listas en OpenAI. |
| BE-08 (ola 5 U) | hecho (fase 0); puntos 4 a 9 preparados | 52fa7cc a e9db683; 93aebe5 a 1b4d282 | Errores RFC 9457 y OpenAPI 3.1 desde zod. Ronda 2: ver ítem 4. |
| Spike Svelte 5 (V) | hecho y borrado | 683e9e5 a c570757; a055105 | Recomendación: seguir con el kit propio (+18,1 KB gzip de JS inicial, +37 %). El código se borró en a055105; queda el informe `docs/design/svelte5-spike-perfil.md`. |
| Agente planner y MCP (W) | hecho, apagado | 7fb2932 a f7a8c4a; f582295 a 851e11a | Ronda 1: herramientas de lectura y propuesta, spotlighting, evals y MCP local de solo lectura. Ronda 2: ver ítem 15. OAuth 2.1 del MCP solo como diseño. |
| Innovación (X) | hecho | 38e19d3, be1fd4b, 1c1e530 | 12 fichas en `docs/design/innovacion/`. Se sumó `rel=expect` detrás de `VITE_VT_EXPECT_MAP`. RLS probado localmente sobre `idempotency_keys`. |
| Agentes del repo (Y) | preparado y pendiente de vos | 40da636, 089871a, 043ea2b | Revisor de PR y actualizador de dependencias en runners de GitHub, con permisos mínimos y sin auto-merge, apagados por variable. |

Corrección: la versión anterior de esta tabla citaba hashes de los worktrees de trabajo que no están en la rama
(0ebb0c3, 6297959, 676f2ba, 51cea53, 3574929, 015970e, 649b503, e1780d9, 09934dd, 89e5bf4, 4883828). Arriba están
los commits reales de la rama.

## Escrito, sin correr

Nada de esto se ejecutó en este entorno. No darlo por verificado hasta que corra en CI o en tu máquina.

- E2E y visuales (sin navegador): `real-stack-recovery`, `real-stack-collab.spec`, las partes de navegador de
  fake-fidelity, `contract-api.spec`, `transit-fake.spec` y `mockApi.ts`, `editor-offline-outbox.spec`,
  `ux03-open-and-create.spec`, `create-dates-390.spec`, el conteo nuevo de `mobile-quick-create`, `landing.spec`,
  `landing-es.spec` y los cambios de `qa-frontend.spec`.
- El paso de CI "Typecheck E2E specs" (el comando sí se corrió a mano y pasa).
- `terraform test` de `account-roles-v2.tftest` y `master-mfa.tftest` (no hay binario de terraform).
- `release-images.yml`, `deploy-release.sh`, el runner JIT, nftables y la limpieza entre jobs en un host real; los
  tests de bash con stubs sí corren y pasan. shellcheck no se corrió.
- Adaptadores del agente planner contra las APIs reales de Gemini, OpenAI y OpenRouter (solo con fetch simulado).
- `keycloak-flow.yml` y las primeras corridas de axe.

## Decisiones tomadas en la ronda 2

El dueño pidió que el agente decida todo lo que pueda. Estas decisiones quedan tomadas; cada una se revierte con un
commit chico si preferís otra cosa.

- **Cuotas por viaje**: 60 destinos, 2000 lugares, 500 días y 10 colaboradores. Holgadas para un viaje real y bajas
  para frenar abuso; el 422 trae el tope en `params`.
- **URL de Mont Deus y Hounokidaira**: un link de búsqueda de Google Maps por coordenadas para cada uno. No depende de
  un enlace corto que puede cambiar y nunca coincide entre dos lugares distintos.
- **Cuenta regresiva de la demo**: las fechas siguen en 2026. Cuenta hasta el primer día del itinerario y, pasado ese
  día, muestra las fechas del viaje en palabras. Así nunca dice un número negativo ni hay que moverla cada año.
- **Roles de `account` en el token de la SPA**: solo `view-profile`. `manage-account` es compuesto y da permisos de
  escritura que la SPA no usa.
- **`BACKUP_AGE_RECIPIENTS_FILE`**: vacío por defecto en `.env.example`, con aviso en `status.sh`. Una ruta inventada
  rompería el backup en hosts que todavía no generaron la clave.
- **MFA en master**: OTP o passkey en el flujo clonado, para no dejarte afuera si perdés uno de los dos.
- **BE-08**: `Location` prendido porque es aditivo; el resto detrás de `API_STATUS_V2`; sin `/api/v1`; las rutas de
  acción no se renombran. Detalle y motivos en `docs/api/status-codes-transition.md`.
- **Clave del agente planner**: la trae cada usuario (BYOK) en un header y no se guarda; el servidor no tiene clave
  propia.
- **Paquetes de GHCR**: públicos. El código, el frontend y el tema ya son públicos y las imágenes no llevan secretos;
  así el host no guarda un token de GitHub. Paso manual en `docs/security/ops-03-runners-efimeros.md`.
- **Informe del spike Svelte**: se conserva como registro; solo se borró el código.

## Acciones manuales del dueño, por prioridad

**Urgente, antes que todo lo demás**: el deploy de GitHub Pages está frenado desde el 12 de diciembre a las 17:43 UTC.
El escaneo de secretos (gitleaks, que recorre la historia de todas las ramas) encontró en el commit b5d7d9c de esta
rama una clave falsa de Gemini con el formato exacto de una real. No es un secreto: es un valor de test. La línea nueva
de `.gitleaksignore` de esta rama tiene que llegar a main para que el deploy vuelva a pasar, porque el workflow lee el
`.gitleaksignore` de main. Alcanza con ese archivo solo: en una rama corta desde main,
`git checkout origin/claude/clever-hypatia-ntv99h -- .gitleaksignore`, commit y PR. No hace falta mergear el resto de la
rama. Rotar el secreto de japan-trip-worker no arregla esto.

1. **Rotar o borrar el secreto de japan-trip-worker** con el runbook de A2. El repo es público.
2. **Desplegar el backend** de esta rama y aplicar las migraciones 0035, 0036, 0037 y 0038 con `npm run db:migrate`.
   La 0037 suma columnas de versión con valor por defecto; desplegá frontend y backend juntos, porque el frontend
   nuevo manda If-Match en trip, presupuesto, gastos y orden de días.
3. **Endurecimiento del realm para el recovery** (AU-01, FGAP v2) según `docs/security/recovery-hardening-pending.md`,
   y confirmar el SMTP del realm.
4. **Tema `japan-trip-v5`**: correr los chequeos estáticos del IdP, reconstruir la imagen de Keycloak y correr
   `keycloak-apply.sh`. El rollback es v4.
5. **Backups cifrados**: generar la clave age en tu máquina, poner la ruta en `BACKUP_AGE_RECIPIENTS_FILE`, borrar las
   copias offsite en claro y hacer un simulacro mensual de restauración. Hasta configurar la clave, los timers con
   `BACKUP_RCLONE_REMOTE` fallan a propósito y `status.sh` lo avisa.
6. **Consola de admin y MFA en master**: ola 3 de infraestructura según `docs/security/ola3-infra-runbook.md`
   (mergear, revisar los runners, `tailscale serve --https=9443`, Frontend URL del realm master, smoke,
   `QA_IDP_ORIGIN`, borrar las ramas `qa/audit-*`) y después `docs/security/mfa-master-realm.md`
   (`MASTER_MFA_FLOW_ENABLED`, luego `MASTER_BROWSER_FLOW_VERSION=v2`).
7. **Rol de la app sin DDL** (`travelmap_app`) con `docs/security/db-app-role.md`. Es requisito para usar RLS de verdad.
8. **OPS-03 y main fuera del host** (OPS-01), en el orden de `docs/security/ops-03-runners-efimeros.md`: correr
   `pin-image-digests.sh --write` con red y subirlo, limpieza entre jobs, nftables, spool y unidades de release,
   `RELEASE_IMAGE_PREFIX`, `RUNNER_DEPLOY`, paquetes de GHCR públicos y por último `MAIN_BUILD_ON_GITHUB=true`;
   después el runner JIT con un token fino sólo de este repo.
9. **Audiencia y roles del token**: seguir `docs/security/api-audience-and-scopes.md`: KC-POL-01 primero, después
   `frontend_account_scope_v2` y el puntero `frontend_account_roles=v2`.
10. **BE-08 fase con flag**: con el frontend nuevo ya desplegado, esperar la ventana del service worker y recién ahí
    poner `API_STATUS_V2=true`, según "Orden de despliegue" en `docs/api/status-codes-transition.md`.
11. **Correr en CI o con navegador** todo lo de "Escrito, sin correr", incluidos `terraform test` y shellcheck.
12. **Capturas del skill ui-review** (390, 768, 1280 y 1920, claro y oscuro): los cambios visuales de la ola 4 y,
    de la ronda 2, los avisos de la cola del editor, la oferta de reanudar el planner, la hoja de crear con
    "Populares en X" y los chips de fecha, el aviso de primera parada fallida, un viaje que abre en su ciudad, la demo
    de la landing con el viaje ya pasado, el encabezado de Kyoto y la tarjeta de "creando".
13. **Agente planner**: poner `AI_AGENT_ENABLED=true` y probar una corrida por proveedor con tu propia clave, según
    "Cómo prenderlo" en `docs/design/agente-planner.md`. Para OAuth del MCP, cerrar AI-10 primero y seguir
    `docs/design/mcp-oauth-keycloak.md`.
14. **Activar los agentes del repo** cuando quieras, en el orden de `docs/design/agentes-repo.md`: crear el secreto
    `AGENT_PR_REVIEW_API_KEY` con tope de gasto y la etiqueta `agents:off`, poner `AGENT_PR_REVIEW_ENABLED=true`,
    permitir que Actions cree PRs y poner `AGENT_DEPS_UPDATE_ENABLED=true`.
15. **Decidir el límite de uso por usuario** (UX-02). Es de producto y depende de costos que solo vos ves.
16. **Medir LCP** con y sin `VITE_VT_EXPECT_MAP=true` en un navegador real antes de prenderlo.
17. **Subir a zod 4** en una tarea propia.

Ya resuelto de la lista anterior: la URL compartida de los centros de ski (decidida, ver arriba) y borrar el spike
Svelte (a055105).

## Pendientes en el repo (sin acción en vivo)

- BE-08 fase C: quitar la compatibilidad vieja cuando `API_STATUS_V2` lleve un tiempo prendido, y documentar los
  cuerpos de éxito en OpenAPI.
- Agente planner: la pantalla de revisión y aceptación (backend, migraciones y cliente ya están, apagados).
- Tope de invitaciones pendientes por dueño sumando todos sus viajes (hoy el tope es por viaje).
- Cola del editor: un aviso cuando falla la carga sin conexión; traslados y publicar siguen solo en memoria.
- Notas del seed en el idioma de la app.
- Roles v2 del token: la lista de passkeys de la cuenta pasa a leerse desde el backend, para no depender de
  `manage-account` en solo lectura.
- OPS-03: firmar las imágenes con `actions/attest-build-provenance` o cosign, fijar la imagen de BuildKit y las de CI,
  y el runner en microVM.
- Borrar y compartir desde el panel siguen sin If-Match; es aceptado porque son acciones del dueño sobre el viaje
  entero.
- Spike Svelte: nada (código borrado).
