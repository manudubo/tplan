# Estado de la ronda 3

Ronda 3 del plan de acción de la auditoría del 2026-12-12, en la rama `claude/clever-hypatia-ntv99h` (repo
`manudubo/tplan`), del 13 de diciembre. Sigue a [15-estado-ejecucion.md](15-estado-ejecucion.md), que queda como
registro de las rondas 1 y 2; lo que ya figura allí no se repite.

Mismas reglas: sin PR, sin push a otras ramas, sin tocar producción, el servidor, runners, DNS, secretos ni un Keycloak
en vivo, y sin dependencias fuera del lockfile. Cada ítem es un commit chico con un test que falla sin el arreglo. Todo
cambio de comportamiento nuevo llega apagado detrás de un flag.

Estados: **hecho** (código y test en la rama), **preparado** (listo en el repo, falta una acción tuya en vivo o prender
un flag), **escrito, sin correr** (no se pudo ejecutar acá), **descartado** (con motivo).

## Suites al cierre

Corridas en este entorno sobre la punta de la rama, con Postgres 16 local:

| Suite | Resultado |
| --- | --- |
| Frontend (Vitest) | 372 archivos, 10075 pasan, 8 omitidos, 0 fallan |
| Backend (Vitest con Postgres) | 163 archivos, 5053 pasan, 0 fallan |
| Typecheck de frontend, backend y specs E2E | sin errores |
| Scripts de selfhost (bash) | 1147 pasan, 0 fallan |
| Runner | 169 pasan, 0 fallan |
| docker-pull-retry | 54 pasan, 0 fallan |
| MCP y otros tests en node | 24 y 37 pasan, 0 fallan |

Los E2E de navegador no corrieron (ver "Escrito, sin correr").

## Ítems de la ronda

| Tarea | Ítem | Estado | Commit |
| --- | --- | --- | --- |
| 1 | Merge de origin/main (rename #221, #226, #227, #228, #220) | hecho | faed494, 88c84df, 677e76a |
| 1 | Referencias al nombre nuevo `tplan`, sin tocar `DEFAULT_BASE` | hecho | ad26cd0 |
| 1 | La rama no tiene la clave de b5d7d9c con formato real | verificado | test en 04fac3d |
| 1 | El control de claves falsas tolera carpetas que un paquete no tiene | hecho | e294cf6 |
| 2 | Ocho paquetes de PR, plan y script para armarlos | hecho | ver [16-plan-de-prs.md](16-plan-de-prs.md) |
| 2 | Token falso del stub de pull-release bajo la entropía de gitleaks | hecho | 8e7e29f |
| 3 | Tope de invitaciones pendientes por dueño sumando todos sus viajes, sin carrera | hecho | 81ccf48 |
| 3 | Notas del seed en el idioma de la app (`SEED_LOCALE`) | hecho | 7124195 |
| 3 | Passkeys del perfil leídas desde el backend (`PASSKEYS_FROM_BACKEND`) | preparado | fe4574e |
| 3 | Cola del editor: aviso cuando no se puede leer lo guardado | hecho | 2d8efdd |
| 3 | Cola del editor: traslados y publicar siguen afuera, con motivo | hecho (decisión) | d9a8eba |
| 3 | i18n: FM2-13, FP-37, FM1-19, FM1-24 y decimales con Intl | hecho | c8ecf9e, eb8277a, 11a6fc5, 7a7748e, a8948e0 |
| 3 | UX-03 | ya cerrado en la ronda 2 | 6c622c9 |
| 3 | BE-08 puntos 4 a 9: plan de transición y flag | preparado (ronda 2) | `docs/api/status-codes-transition.md` |
| 3 | BE-08 fase C: inventario de la compatibilidad, sin borrar nada | hecho | 419f62f |
| 3 | Agente planner: `AI_AGENT_ENABLED` llega al backend del server propio | hecho | 6be95bb |
| 3 | Agente planner: `GET /api/agent/status` y lectura en el editor, una vez por pestaña | preparado | 0115c81, 0ce7f9b |
| 3 | Agente planner: pantalla para revisar y aplicar propuestas | preparado | 377926c |
| 3 | Agente planner: E2E de pedir a la IA en el editor | escrito, sin correr | f6fcaff |
| 3 | La clave de la hoja "Pedir a la IA" sigue AI-BYOK-01 | hecho | cb8d240 |
| 3 | OPS-03: provenance firmada por imagen y verificación opcional en el host | preparado | 07b4890 |
| 3 | OPS-03: BuildKit e imágenes de CI en la lista de digests | preparado | d9f364f |
| 3 | OPS-01: modelo pull, ningún runner en el host de producción | preparado | 97f18a2 |
| 3 | OPS-03: runner en VM descartable por job, decisión y runbook | preparado | 4753bbe |
| 4 | Revisión de código y de seguridad del diff completo | hecho | ver "Hallazgos de la revisión" |
| 5 | Kit de verificación local (`scripts/verify/`, `docs/verification/README.md`) | preparado | 3fa7521, ac7ca3d, e0feeac, 1c75fbc, 83537b2 |
| 6 | Fichas del roadmap largo (nueve) | hecho | 089474d |
| 6 | Step-up con ACR para borrar la cuenta (`STEPUP_REQUIRE_ACR`, `VITE_STEPUP_ACR`) | preparado | 5518d79, d72c839 |
| 6 | Passkeys con Signal API (`VITE_PASSKEY_SIGNAL`) | preparado | 12f27ff |

En el roadmap largo solo se implementó lo chico y reversible (step-up, Signal API, inventario de OpenAPI). DPoP, Token
Exchange, PostGIS, MCP con OAuth 2.1 y el upgrade de hono, Node y Postgres quedan como fichas con el primer
experimento; RLS necesita antes el rol de la app sin DDL. Índice en `docs/design/roadmap/README.md`.

## Hallazgos de la revisión

Revisión de código (skill code-review, nivel alto) y de seguridad sobre todo el diff contra main. El comando
`/security-review` no pudo correr porque necesita que el directorio de trabajo sea el repo; la revisión de seguridad se
hizo igual, con las rutas explícitas.

Arreglados, cada uno en su commit con test:

| Hallazgo | Commit |
| --- | --- |
| El log de acceso de Caddy guardaba el header `X-AI-Key` (la clave BYOK) y el `code` de OIDC del `Location` | 2a17b04 |
| El tope diario de códigos de recuperación fallidos podía bloquear al dueño de la cuenta desde otra red | b0ee69c |
| Las herramientas de lectura del agente tiraban la corrida con un viaje en el tope de cuotas | fde9e93 |
| Aplicar una propuesta guardada volvía a ofrecer Aplicar si fallaba la recarga | c1fdf26 |
| El tope diario de corridas del agente se pasaba con pedidos en paralelo | 5794954 |
| Un reordenamiento rechazado movía `days.order_version` | 4c77d88 |
| Una fila borrada entre la lectura y la escritura versionada daba 409 o 412 en vez de 404 | e753134, 1993528, 9ce01c6 |
| La alta guardada de un lugar quitado después no se reenviaba y el borrado salía sin versión | 1b1fa25 |

Descartados, con motivo:

- **DELETE de contenido sin If-Match responde 428**: el frontend siempre tiene la versión al borrar, y aflojar el
  servidor dejaría pasar borrados de clientes viejos con datos vencidos. Queda estricto y documentado (6dcfefd). El bug
  vecino que sí existía, en la cola, se arregló en 1b1fa25.
- **Aceptar una propuesta del agente no sube `order_version`**: un reordenamiento con el orden viejo siempre lo rechaza
  `isCompleteOrdering`, así que no hay escritura perdida.

## Escrito, sin correr

Nada de esto corrió en este entorno (sin navegador, sin terraform, sin red hacia servicios reales). No darlo por
verificado hasta que corra en CI o en tu máquina. El checklist para correrlo está en `docs/verification/README.md`.

- E2E de navegador: `agent-review` (pedir a la IA en el editor) y todo lo listado en la ronda 2.
- `deploy/selfhost/tests/caddy-access-log.test.sh`: necesita un Caddy real. El chequeo estático del filtro sí corre.
- `local-verify.sh --run`: E2E real-stack (recovery y colaboración), capturas de ui-review en 390, 768, 1280 y 1920
  en claro y oscuro, `terraform test`, Schemathesis sobre `docs/api/openapi.json`, ZAP baseline y tokens alterados.
  Solo se corrió en modo simulacro (el modo por defecto, que muestra los comandos sin ejecutarlos) y sus 72 chequeos
  propios. Se niega a apuntar a un destino que no sea local. No se ejecutó pentesting.
- `pull-release.sh` y sus unidades de systemd en un host real; la verificación de la attestation contra GHCR.
- Adaptadores del agente contra Gemini, OpenAI y OpenRouter reales.

## Decisiones tomadas en la ronda 3

Siguiendo tu regla de decidir todo lo que se pueda decidir sin vos. Cada una se revierte con un commit chico.

- **Paquetes**: una pila de ocho en el orden 1, 2, C, B, D, E, F, G, verificada cada uno sobre main más los
  anteriores. Partirlos en PR independientes habría pedido reescribir commits.
- **Tope de invitaciones**: se cuenta por dueño sumando todos sus viajes, con un lock por dueño; el 409
  `collaborator_limit` trae el máximo.
- **Recuperación**: los fallos de la recuperación se cuentan por cuenta y por red del pedido, y un código nuevo nunca
  se quema por fallos anteriores, así un atacante desde otra red no deja afuera al dueño. Contra la fuerza bruta
  repartida, pasados 50 fallos en la cuenta una red con 3 fallos también queda bloqueada. Login, verificación y
  cambio de clave siguen con el tope por cuenta.
- **DELETE con If-Match**: el servidor no se afloja para clientes viejos (motivo arriba).
- **Cola del editor**: traslados y publicar quedan fuera de la cola persistida; dependen del servidor en el momento y
  reintentarlos horas después puede hacer algo que el usuario ya no quiere.
- **Token falso de los stubs**: `tok-fake-fake`, y un test que vigila la entropía de los próximos.

## Decisiones tuyas

- **Postgres destino y cuándo**, junto con PostGIS: un solo cambio de imagen (fichas 1 y 7).
- **Cuánto tiempo `API_STATUS_V2` prendido antes de la fase C**: sugiero 30 días, que cubren el service worker y los
  clientes que vuelven poco (ficha 8).
- **Cuentas solo con contraseña** antes de prender el step-up: sin passkey no pueden dar el ACR fuerte (ficha 3).
- **Vida del token durante el fuzzing local**: el kit usa 20 minutos en el Keycloak descartable; si preferís otro valor
  se cambia en `scripts/verify/kc-local.mjs`.

## Acciones manuales, por prioridad

1. **Rotar o borrar el secreto de japan-trip-worker** con el runbook de A2. El repo es público. Sigue pendiente desde
   la ronda 1.
2. **Decidir y mergear los paquetes** en el orden de [16-plan-de-prs.md](16-plan-de-prs.md). Las ramas se arman con
   `armar-paquete.sh`; ninguna está empujada. Las líneas de gitleaks que hacían falta ya están en main (#226 y #228).
3. **Desplegar con migraciones**: 0035 con el paquete 1, 0036 y 0037 con el 2, 0038 con D, frontend y backend juntos
   en 2, B, D y F.
4. **Correr la verificación local** con `scripts/verify/local-verify.sh --run all` en tu máquina o en CI, según
   `docs/verification/README.md`, y revisar las capturas.
5. **Recargar Caddy** con el filtro nuevo del log y borrar los logs de acceso viejos, que pueden tener claves BYOK y
   códigos de OIDC.
6. **OPS-03 y OPS-01**: `pin-image-digests.sh --write` con red y subirlo; paquetes de GHCR públicos, incluido
   `travelmap-release`; después `RELEASE_VERIFY_ATTESTATION`, el modelo pull (`RELEASE_PULL_ENABLED`, runbook
   `docs/security/pull-deploy-sin-runner.md`) y la VM descartable para el runner.
7. **Clave age de los backups**, como en la ronda 2.
8. **Flags, en este orden**:
   - `PASSKEYS_FROM_BACKEND=true` antes de los roles v2 del token.
   - `API_STATUS_V2=true` cuando el frontend nuevo lleve la ventana del service worker.
   - `AI_AGENT_ENABLED=true` después de la migración 0038, con una corrida por proveedor y tu clave.
   - `STEPUP_REQUIRE_ACR` y `VITE_STEPUP_ACR` solo después del LoA del realm, como clon `-vN` probado en laboratorio.
   - `VITE_PASSKEY_SIGNAL` cuando quieras; es solo del navegador.
9. **Rol de la app sin DDL** (`docs/security/db-app-role.md`), requisito de RLS.
10. **Confirmar el rename en GitHub** para que `DEFAULT_BASE` pase a `tplan`
    (`docs/design/ux-redesign-v4/05-generic-naming-and-repo-rename.md`).
11. **zod 4** en una tarea propia.

El resto de la lista de la ronda 2 (realm del recovery, tema v5, ola 3 de infra, MFA en master, agentes del repo,
límite de uso, LCP) sigue igual que en [15-estado-ejecucion.md](15-estado-ejecucion.md).
