# Estado de ejecución del plan de acción

Ejecución del plan de acción de la auditoría del 2026-12-12 (informe sobre el commit 45a6cdd), en la rama
`claude/clever-hypatia-ntv99h`, entre los commits c45fa37 y c570757. Sin PR, sin cambios en producción, en el
servidor, en secretos, en runners, en DNS ni en un Keycloak en vivo. Lo que necesita esas acciones quedó preparado
(script, diff o runbook) y figura al final como acción manual del dueño.

Estados: **hecho** (código y test de regresión en la rama), **ya arreglado** / **no vigente** (verificado en el código
actual antes de tocarlo), **preparado y pendiente de vos** (listo en el repo, falta una acción en vivo),
**pospuesto** (con el motivo).

Suites al cierre de la ola 6: frontend 343 archivos, 9487 tests ok y 8 omitidos; backend 148 archivos, 4588 tests ok;
tests de node (scripts/qa, scripts/agents, tools/mcp-tplan) 61 ok; `deploy/selfhost/tests/scripts.test.sh` 953 ok y 0
fallas en el cierre de la ola 4 (las olas 5 y 6 no tocan `deploy/`). Typecheck limpio en frontend y backend.

No hubo navegadores en el entorno (la descarga de Playwright estaba bloqueada a propósito): ninguna captura del skill
ui-review, ni ui-layout-lint, ni E2E se corrieron. Los specs nuevos están escritos y quedan para CI o para vos.

## Tabla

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
| SV-03 / BE-02 | hecho | ae2a6f3 | `.max()` en zod y CHECK en la base (migración 0036). Pendiente: cuotas por viaje. |
| SV-02 / B1 / DB-03 | hecho | 3b16029, 5545416 | If-Match en los DELETE de contenido y en mover; reorder rechaza If-Match; chequeo de permiso dentro de la transacción. Pendiente: revisar DB-03 en altas y en el upsert de hotel. |
| SV-04 | hecho (variante 400) y pospuesto el versionado | f221ee3 | Trip, presupuesto, tasas y gastos rechazan If-Match con 400. Versionar esos recursos y el orden de días queda pendiente. |
| DB-06 / BE-05 | hecho | b2fb0fe | statement_timeout, lock_timeout e idle_in_transaction_session_timeout en el pool. |
| DB-14 / OPS-17 | preparado y pendiente de vos | 4d7a952 | Rol `travelmap_app` sin DDL: script `split-app-role.sql` y runbook `docs/security/db-app-role.md`. |
| DB-01 | hecho | 35dcf6e | `schema.ts` como fuente de verdad con test de deriva; se quitó `db:push`. |
| FP-02 | hecho | baecbca | Errores no previstos del planner como falla visible con reintento. |
| FP-09 | hecho | aec3c7b, 676f2ba | Ruta y borrador del planner en sessionStorage; atrás del sistema dentro del diálogo. Preguntas (con respuestas y posición) y paradas en curso (con los tramos ya listos) también se guardan y se reanudan sin volver a pedirlas. |
| FP-03 | hecho | 57b846f | Idempotency-Key en altas de destino, día y lugar. |
| FP-01 / UX-12 | hecho (E2E escrito, sin correr) | 0ebb0c3, 6297959 | Cola del editor guardada en IndexedDB (`tplan-editor-outbox`), reenviada al reabrir con su If-Match e Idempotency-Key; estado visible (en el dispositivo, reintentando, fallido, conflicto). Detalle y fuera de alcance en `docs/design/editor-persistent-queue.md`. Faltan capturas. |
| IDP-03 / AI-10 | preparado y pendiente de vos | ec2a699 | Scopes aplicados en el backend para clientes fuera de la SPA; audiencia `japan-trip-api` en Terraform apagada. Roles de `account` en el token de la SPA: clon v2 con solo `view-profile` (`account-roles-v2.tf`), apagado; pasos y orden en `docs/security/api-audience-and-scopes.md`. |
| A1 / OPS-01 / OPS-04 | preparado y pendiente de vos | 2739d34, 303d7c3 | PR y Dependabot en runners de GitHub; self-hosted solo para main con `--ignore-scripts`. Ola C: build de main en GitHub y deploy por digest en el host detrás de `MAIN_BUILD_ON_GITHUB`, y nftables por usuario de runner, preparados sin aplicar (ver OPS-03). |
| OPS-03 | preparado y pendiente de vos | e1780d9, 09934dd, 89e5bf4, 4883828 | Imágenes de terceros con script de digests y test que falla sin digest (las 7 actuales en `image-digests.pending` hasta que corras `--write`); `docker-pull-retry.sh` reusa una imagen fijada sólo con su digest; `release-images.yml` construye en GitHub con provenance y SBOM y el host despliega por digest; runner JIT, limpieza entre jobs y nftables. Todo apagado: `docs/security/ops-03-runners-efimeros.md`. |
| IDP-04 | hecho | 275e4d8 | El Keycloak de CI escucha solo en loopback. |
| AI-01 / AI-02 / AI-03 / OPS-06 | preparado y pendiente de vos | 372f0db | QA con LLM partido en análisis sin escritura y publicación sin secretos. Se activa al mergear. |
| A3 | preparado y pendiente de vos | e86d28f | Consola de admin solo por un listener de la tailnet; 404 en el sitio público. Falta MFA en master y actualizar la sección admin de `SELF-HOSTING.md`. |
| OPS-02 / M3 | preparado y pendiente de vos | b4d74a2, e1d0376 | Backups cifrados con age, incluido el ledger de borrados. Pendiente en el repo: `.env.example`, compose y `SELF-HOSTING.md` con `BACKUP_AGE_RECIPIENTS_FILE`. |
| Anexo 14 (commit desplegado) | hecho | 9a04eab | `version.json` en el build, label OCI en la imagen del backend, commit en el log de arranque y en `status.sh`. La API no lo expone (SEC-24). |
| DS-01 | hecho | f9784a5 | Pares relleno/tinta en los dos temas. |
| DS-02 | hecho | 93c57cb | Verde de éxito como relleno con su tinta. |
| DS-03 | hecho | 4812686 | Búsqueda global como combobox ARIA. |
| DS-04 | hecho | 3ee437e | Links de la demo solo en la demo. Pendiente: nombre de la demo en `backend` seed.ts y la URL compartida entre Mont Deus y Hounokidaira (decidís vos). |
| UX-01 | hecho | e7046c5 | Código `upstream_unavailable`; el status sigue en 502. |
| UX-02 | hecho | 80f6619 | El rate limit muestra la espera real del servidor. El límite por usuario es una decisión de producto pendiente. |
| UX-14 | hecho | 885cf9d | Un solo aviso sin conexión. |
| PRD-01 | hecho | fc92387 | La fila de la ciudad cuenta días de estadía. |
| UX-09 | hecho | 3bbf3e2 | Días, rangos, países y mapa en el idioma de la app. |
| DS-13 | hecho | 5256474 | Fechas y horas con Intl en el idioma de la app. Pendiente: rangos `city.*.range`, la cuenta regresiva de 2027 (UX-13) y el título del HTML estático. |
| FP-15 | hecho | 0fcbccd | Los 422 llevan `code` y `params`; un solo helper los traduce. |
| PRD-03 | hecho | 5d60d56 | Una sola acción "Dejar de compartir". |
| PRD-02 | hecho; despliegue pendiente de vos | 8c54653, de74288, e37c5be | Se olvida la cookie de login hint al borrar la cuenta y "Recordarme" queda sin tildar en el tema clonado `japan-trip-v5`. |
| PRD-05 | hecho; despliegue pendiente de vos | 7fc2c9d | Un solo término, "passkey". |
| REF-03 | hecho | 46b5c97 | Crear el viaje empezando por el destino (`VITE_FEATURE_DEST_FIRST`). |
| UX-03 | hecho | 53dbec9, 51cea53, 3574929, 015970e, 649b503 | Foco al buscador del día y atajo de 5 días. Ola B: un viaje existente abre en su ciudad (regla en docs/design/TRIP-CREATION-UX.md), "Populares en X" desde /api/suggestions, aviso con motivo y reintento (misma Idempotency-Key) si la primera parada no se guarda, atajos de duración en una fila pareja a 390 px. Capturas pendientes; E2E escritos, sin correr. |
| QA-01 | hecho | cf786db | Fake de trips fiel a If-Match con contrato común. |
| QA-02 | hecho, sin correr | eac05fd | E2E de colaboración entre dos usuarios en el stack real. |
| QA-03 | hecho | 72ef1b2, 09fed32 | axe en CI sobre el tema activo v5. |
| QA-10 | hecho | ea96ad6 | 112 tests en node. Pendiente: `budget-es.spec` línea 136 llama a `expectNoSideScroll` con 2 argumentos. |
| AI-05 / AI-06 (ola 5 S) | hecho | 0940ce3, 7e74de9 | `AGENTS.md` como fuente única con test de rutas, comandos y puertos; `CLAUDE.md` lo importa; `.claude/settings.json` con deny, ask y hooks. |
| AI-07 / AI-08 (ola 5 T) | hecho | 75f5a8e, 36e69a3, abdeddc, b733a10, 9e9522f | Esquema zod compartido, salida estructurada por proveedor y evals mínimos. Sin confirmar: OpenRouter y topes de listas en OpenAI. |
| BE-08 (ola 5 U) | hecho (fase 0); resto pospuesto | 52fa7cc a e9db683 | Errores RFC 9457 en todas las rutas y OpenAPI 3.1 desde zod. Los cambios de status code (puntos 4 a 9) quedan para otra fase porque rompen clientes. |
| Spike Svelte 5 (V) | hecho | 683e9e5 a c570757 | Recomendación: seguir con el kit propio. +18,1 KB gzip de JS inicial (+37 %), muy por encima del tope de 5 KB del anexo 02; el código baja 8 % en caracteres. `docs/design/svelte5-spike-perfil.md`. |
| Agente planner y MCP (W) | hecho, apagado | 7fb2932 a f7a8c4a | Agente con herramientas de lectura y propuesta detrás de `AI_AGENT_ENABLED`, spotlighting, evals de inyección y servidor MCP local de solo lectura. OAuth 2.1 solo como diseño. |
| Innovación (X) | hecho | 38e19d3, be1fd4b, 1c1e530 | 12 fichas en `docs/design/innovacion/`. View Transitions y Speculation Rules ya existían; se sumó `rel=expect` detrás de `VITE_VT_EXPECT_MAP`. RLS probado localmente sobre `idempotency_keys`. 19 citas revisadas: las no confirmadas están marcadas. |
| Agentes del repo (Y) | preparado y pendiente de vos | 40da636, 089871a, 043ea2b | Revisor de PR y actualizador de dependencias en runners de GitHub, con permisos mínimos y sin auto-merge, apagados por variable. |

## Acciones manuales del dueño, por prioridad

1. **Rotar o borrar el secreto de japan-trip-worker** con el runbook de A2. El repo es público.
2. **Desplegar el backend** de esta rama (olas 1 y 2: recovery, OTP, privacidad, If-Match, topes y timeouts). Aplicar
   las migraciones 0035 y 0036 con `npm run db:migrate`.
3. **Endurecimiento del realm para el recovery** (AU-01, FGAP v2) según `docs/security/recovery-hardening-pending.md`,
   y confirmar el SMTP del realm.
4. **Tema `japan-trip-v5`**: correr los chequeos estáticos del IdP, reconstruir la imagen de Keycloak y correr
   `keycloak-apply.sh`. El rollback es v4.
5. **Ola 3 de infraestructura**, según `docs/security/ola3-infra-runbook.md`: mergear, revisar los runners,
   `tailscale serve --https=9443`, Frontend URL del realm master, smoke, `QA_IDP_ORIGIN` y borrar las ramas
   `qa/audit-*`. Sumar MFA en master.
6. **Backups cifrados**: generar la clave age en tu máquina, configurar `BACKUP_AGE_RECIPIENTS_FILE`, borrar las
   copias offsite en claro y hacer un simulacro mensual de restauración. Hasta configurar la clave, los timers con
   `BACKUP_RCLONE_REMOTE` fallan a propósito.
7. **Rol de la app sin DDL** (`travelmap_app`) con `docs/security/db-app-role.md`. Es requisito para usar RLS de verdad.
8. **Audiencia `japan-trip-api`**: seguir `docs/security/api-audience-and-scopes.md`.
9. **Correr en CI o con navegador**: `keycloak-flow.yml`, `real-stack-recovery`, `real-stack-collab` y el resto de E2E;
   mirar las primeras corridas de axe.
10. **Capturas del skill ui-review** de todos los cambios visuales de la ola 4 (390, 768, 1280 y 1920, claro y oscuro).
11. **Decidir** la URL compartida de los centros de ski (Mont Deus y Hounokidaira) y el límite de uso por usuario.
12. **Activar los agentes del repo** cuando quieras, en el orden de `docs/design/agentes-repo.md`: crear el secreto
    `AGENT_PR_REVIEW_API_KEY` con tope de gasto y la etiqueta `agents:off`, poner `AGENT_PR_REVIEW_ENABLED=true`,
    permitir que Actions cree PRs y poner `AGENT_DEPS_UPDATE_ENABLED=true`.
13. **Agente planner** (ítem 15: la clave es la del usuario por pedido, sin guardarla): aplicar la migración 0038,
    poner `AI_AGENT_ENABLED=true` y probar una corrida por proveedor, según "Cómo prenderlo" en
    `docs/design/agente-planner.md`. Para OAuth del MCP, cerrar AI-10 primero y seguir
    `docs/design/mcp-oauth-keycloak.md`.
14. **Medir LCP** con y sin `VITE_VT_EXPECT_MAP=true` en un navegador real antes de prenderlo.
15. **Subir a zod 4** en una tarea propia.
16. **Spike Svelte**: si no seguís, borrar `spikes/svelte-profile/`; nada depende de esa carpeta.
17. **OPS-03 y main fuera del host** (OPS-01), en el orden de `docs/security/ops-03-runners-efimeros.md`: correr
    `pin-image-digests.sh --write` con red y subirlo, limpieza entre jobs, nftables, spool y unidades de release,
    `RELEASE_IMAGE_PREFIX`, `RUNNER_DEPLOY` y por último `MAIN_BUILD_ON_GITHUB=true`; después el runner JIT con un
    token fino sólo de este repo.

## Pendientes en el repo (sin acción en vivo)

- Cuotas por viaje (SV-03); versionar trips, gastos, presupuesto, tasas y orden de días (SV-04); revisar DB-03 en
  altas y en el upsert de hotel.
- Cola persistente del editor (FP-01, UX-12): correr `tests/e2e/editor-offline-outbox.spec.ts` y sacar las capturas; traslados y publicar siguen solo en memoria.
- BE-08 puntos 4 a 9 y cuerpos de éxito documentados en OpenAPI.
- OPS-03: firmar las imágenes con `actions/attest-build-provenance` (no hay pin en el repo), fijar la imagen de BuildKit
  y las de CI, y el runner en microVM.
- Textos y rangos de i18n de DS-13 y UX-13; dos h1 en la pantalla "creando"; lo pendiente de UX-03.
- Agente planner: la pantalla de revisión y aceptación (el backend, la migración 0038 y el cliente ya están, apagados).
- Spike Svelte: svelte-check y testing-library no se instalaron; INP en un teléfono real no se midió.
