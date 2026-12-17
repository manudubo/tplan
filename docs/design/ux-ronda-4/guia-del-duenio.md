# Rondas 4 y 5: qué hace el dueño, paso a paso

Fecha: 2026-12-17. Son las acciones en vivo que quedaron del [roadmap](../roadmap/README.md) y de la
[ficha 10](../roadmap/10-ux-ui-profundizacion.md). Llevar los cambios a `main` ya no es un paso tuyo: lo hago yo.
Seguí el orden: cada paso necesita el anterior.

## 1. Desplegar en el Legion (Termius, 10 a 15 minutos)

Conectate al Legion como `manu` y pegá esto, un bloque por vez.

**1.1. Dejar la copia en main y sin cambios sueltos.**

```bash
cd ~/travelmap
git status --short
```

Si ese comando lista archivos (el 13 de diciembre una sesión dejó cambios en `deploy/selfhost/` que no van),
guardalos en un parche y descartalos:

```bash
cd ~/travelmap
git diff > ~/travelmap-cambios-sueltos-2026-12-17.patch
git checkout -- .
```

Después, en cualquier caso:

```bash
cd ~/travelmap
git switch main
git status --short
```

El último `git status --short` no tiene que mostrar nada.

**1.2. Sacar del `.env` los apagados viejos.** Las funciones nuevas vienen prendidas por defecto. Si tu `.env` tiene
alguna de estas líneas en `false` u `off` (por ejemplo, copiada de un `.env.example` viejo), le gana al valor por
defecto. Este comando las muestra (ningún secreto) y las borra:

```bash
cd ~/travelmap/deploy/selfhost
K='FEATURE_INDOC_HANDOFF|FEATURE_MOTION_V2|FEATURE_COVER_THEME|FEATURE_PLACE_BANK|FEATURE_INVITE_LINK|FEATURE_DPOP|FEATURE_MAP_CANVAS|PASSKEY_SIGNAL|WEB_VITALS_BEACON|WEB_VITALS_BEACON_ENABLED|API_STATUS_V2|INVITE_EMAIL_ENABLED|PLACES_NEARBY_ENABLED|DPOP_MODE'
grep -nE "^($K)=(false|off)$" .env
sed -i -E "/^($K)=(false|off)$/d" .env
```

**1.3. Actualizar.**

```bash
cd ~/travelmap/deploy/selfhost
./scripts/update.sh
```

Hace backup, `git pull`, reconstruye, migra la base (0039 a 0043) y corre el smoke test. Termina bien si no dice
`UPDATE FINISHED BUT THE LIVE SITE FAILED`. La primera vez recrea el contenedor de Postgres una sola vez (cambió su
entorno, no sus datos). Si en "Keycloak configuration changes" aparece un plan con cambios, no lo apliques todavía: es
el paso 3.

**1.4. Comprobar.** Abrí https://legion-server.tailad4a36.ts.net/version.json: el commit tiene que ser el último de
`main`.

**Apagar una función:** poné la línea en `false` en `deploy/selfhost/.env` (por ejemplo `FEATURE_COVER_THEME=false`) y
corré `cd ~/travelmap/deploy/selfhost && ./scripts/update.sh --no-pull`.

### Qué queda prendido con este despliegue

| Función | Variable | Doc |
|---|---|---|
| Movimiento v2 | `FEATURE_MOTION_V2` | [MOTION-SYSTEM.md](../MOTION-SYSTEM.md) |
| Color del viaje según la portada | `FEATURE_COVER_THEME` | [COVER-THEME.md](../COVER-THEME.md) |
| Banco de ideas, con arrastre, deshacer y ciudad por idea | `FEATURE_PLACE_BANK` | [PLACE-BANK.md](../PLACE-BANK.md) |
| Mapa como lienzo | `FEATURE_MAP_CANVAS` | [MAP-CANVAS.md](../MAP-CANVAS.md) |
| Enlace de invitación | `FEATURE_INVITE_LINK` | [INVITATIONS.md](../INVITATIONS.md) |
| Mail a quien se invita | `INVITE_EMAIL_ENABLED` | [INVITATIONS.md](../INVITATIONS.md) |
| Editor en el mismo documento | `FEATURE_INDOC_HANDOFF` | [FEWER-DOCUMENTS-SESSION-CHECKS.md](../FEWER-DOCUMENTS-SESSION-CHECKS.md) |
| Status nuevos de la API (empieza el plazo de 30 días de la fase C) | `API_STATUS_V2` | [ficha 08](../roadmap/08-openapi-fases.md) |
| Lugares cerca del hotel (haversine hasta que haya PostGIS) | `PLACES_NEARBY_ENABLED` | [ficha 07](../roadmap/07-postgis-lugares.md) |
| Web Vitals de campo, 10 % de las visitas, sin datos personales | `WEB_VITALS_BEACON`, `WEB_VITALS_BEACON_ENABLED` | [web-vitals-budgets.md](../../practices/web-vitals-budgets.md) |
| DPoP en modo registro (nunca rechaza) | `FEATURE_DPOP`, `DPOP_MODE=log` | [dpop-log-only.md](../../security/dpop-log-only.md) |
| Signal API de passkeys | `PASSKEY_SIGNAL` | [ficha 02](../roadmap/02-passkeys-signal-api.md) |
| Revisión de UX y presupuestos de Web Vitals en CI | `UX_REVIEW_ENABLED`, `WEB_VITALS_ENABLED` (variables del repo; prendidas salvo que valgan `false`) | [ux-review-ci.md](../../practices/ux-review-ci.md), [web-vitals-budgets.md](../../practices/web-vitals-budgets.md) |

El mail a quien se invita usa la misma configuración de correo que los códigos de inicio de sesión
(`EMAIL_PROVIDER`, `SMTP_*`, `MAIL_FROM`), no Keycloak: no hace falta nada nuevo.

## 2. Cuentas de prueba (5 minutos)

Abrir una cuenta en un sitio es un paso que siempre hace la persona, así que estas dos las creás vos. Desde el
teléfono o la compu, en https://legion-server.tailad4a36.ts.net, **Crear cuenta**:

- `manudubovis+tplan1@gmail.com`
- `manudubovis+tplan2@gmail.com`

Verificá cada una con el mail que llega a tu Gmail. Cuando inicie sesión, la app te muestra un formulario para que
escribas la contraseña vos; yo no la veo.

## 3. Lo que necesita un cambio en vivo (cuando quieras, cada uno con su runbook)

Estas funciones están terminadas y probadas en el repo, pero quedan apagadas porque prenderlas sin el cambio en vivo
rompería producción (por ejemplo, el borrado de cuenta pediría un nivel de inicio de sesión que Keycloak todavía no
sabe dar). Cada runbook tiene los comandos exactos, con `--dry-run` primero.

| Qué | Cambio en vivo | Runbook |
|---|---|---|
| Tema de inicio de sesión v6 (menos campos al registrarse, orden de foco, mail que pasa al registro) | reconstruir la imagen de Keycloak y `terraform apply` | [keycloak-theme-flow-versioning.md](../../practices/keycloak-theme-flow-versioning.md) |
| Step-up por nivel antes de borrar la cuenta o una passkey (ficha 03) | flujo `browser-passkey-v2` y `acr.loa.map` en Keycloak, después `STEPUP_REQUIRE_ACR` y `STEPUP_ACR` | [stepup-acr-runbook.md](../../security/stepup-acr-runbook.md) |
| Lista completa de passkeys desde el backend (ficha 02) | `PASSKEYS_FROM_BACKEND=true` con el cliente de administración de Keycloak | [ficha 02](../roadmap/02-passkeys-signal-api.md) |
| Token propio del agente (ficha 05) | cliente `tplan-agent-runtime` en Keycloak y su secreto | [agent-token-exchange-runbook.md](../../security/agent-token-exchange-runbook.md) |
| MCP remoto con OAuth 2.1 (ficha 09) | clientes de Keycloak, servicio en compose y ruta en Caddy | [mcp-remoto-runbook.md](../../security/mcp-remoto-runbook.md) |
| RLS en todas las tablas (ficha 06) | roles `travelmap_app` y `travelmap_jobs` en Postgres, después `DB_RLS_CONTEXT` y `rls.sh` tabla por tabla | [rls-runbook.md](../../security/rls-runbook.md) |
| Postgres 18 con PostGIS (fichas 01 y 07) | volcado y restauración a un volumen nuevo | [upgrade-postgres-18-postgis.md](../../security/upgrade-postgres-18-postgis.md) |
| Node 24 (ficha 01) | `NODE_IMAGE` en `.env` cuando el workflow "Upgrade compatibility" esté verde | [ficha 01](../roadmap/01-upgrade-hono-node-postgres.md) |

## 4. Medición en el teléfono (20 minutos)

Hacelo después de los pasos 1 y 2, con `manudubovis+tplan1`.

1. Iniciá sesión en el teléfono y creá un viaje cualquiera (así el panel no aparece vacío).
2. Empezá a grabar la pantalla (iPhone: Centro de control; Android: grabador de pantalla).
3. Hacé las cinco tareas, una por vez, leyendo la consigna antes de empezar:
   - (a) "Creá un viaje a Kioto de 5 días."
   - (b) "Agregá 3 lugares a cada día." Si ves "Ideas", podés usarlo.
   - (c) "En el día 2, pasá el tercer lugar al primer puesto."
   - (d) "Compartí el viaje con manudubovis+tplan2@gmail.com para que pueda editarlo."
   - (e) Poné el teléfono en modo avión y abrí el viaje.
4. Cortá la grabación.
5. Mandame en el chat, por tarea: cuánto tardaste, si la completaste, un número del 1 al 7 de qué tan fácil fue y lo
   que te hizo dudar. El video guardalo; sirve para contar toques en la próxima ronda.

El protocolo completo está en [tareas-nucleo.md](tareas-nucleo.md).
