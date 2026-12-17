# Runbook: step-up con ACR para borrar la cuenta o una passkey

Roadmap 03 (`docs/design/roadmap/03-step-up-acr-borrado.md`), diseño en `docs/design/STEPUP-AND-CLIENT-SET.md`.
Todo está **preparado en el repo y no aplicado**: ningún agente tocó Keycloak, el servidor ni `.env`. Los pasos
son tuyos: primero en un realm de laboratorio, después en producción, con la rama mergeada.

## Qué se preparó

| Pieza | Dónde | Por defecto |
|---|---|---|
| Flujo clonado `browser-passkey-v2` (sub-flujos y configs con `-v2`) | `terraform/keycloak/stepup-flow.tf` | no existe (`STEPUP_FLOW_ENABLED=false`) |
| Puntero único del browser flow de `japan-trip` | `local.active_browser_flow`, leído por `keycloak_authentication_bindings.browser_flow` en `flows.tf` | `v1` (`BROWSER_FLOW_VERSION=v1`) |
| Atributo del realm `acr.loa.map` = `{"password":"1","passkey":"2"}` | `terraform/keycloak/main.tf`, sólo con el puntero en `v2` | ausente |
| Validaciones | `variables.tf`, `deploy/selfhost/scripts/keycloak-apply.sh` (rechaza `v2` sin el clon) | - |
| Laboratorio | `scripts/ci/keycloak-flow.sh stepup` (verifica cada plan antes de aplicarlo) | no corre en CI |
| Backend | `STEPUP_REQUIRE_ACR` (`backend/src/account/stepup.ts`, `routes/users.ts`) | apagado |
| Página | `STEPUP_ACR` en `.env` → `VITE_STEPUP_ACR` en el build (`modules/stepUpFlag.ts`) | apagado |
| Tests | `terraform/keycloak/tests/stepup-flow.tftest.hcl` (proveedor simulado; **escrito, sin correr**: no hay `terraform` en la máquina de los agentes), `frontend/tests/stepup-flow-tf.test.ts`, `frontend/tests/stepup-acr.test.ts`, `backend/src/account/stepup.test.ts`, `backend/src/routes/account-delete.test.ts`, `backend/src/routes/passkey-delete.test.ts`, `deploy/selfhost/tests/scripts.test.sh` | - |

Sigue `docs/practices/keycloak-theme-flow-versioning.md`: `browser-passkey` (v1) no cambia; el cambio vive en el clon
y pasar a v2 es mover un puntero. Volver atrás es mover el puntero a v1. La forma del flujo está dibujada al principio
de `stepup-flow.tf`.

## Qué pide cada cuenta (decisión 1, tomada)

- **Cuenta con passkey** (`webauthn-passwordless`): borrar la cuenta o una passkey pide LoA 2, el paso de passkey
  (`acr` `2` o `passkey`), con `auth_time` de menos de 300 s.
- **Cuenta sólo con contraseña**: borrar la cuenta pide LoA 1 con la contraseña tipeada de nuevo (`acr` >= 1 y
  `auth_time` de menos de 300 s). No tiene un factor más fuerte que pedirle, y el derecho a borrar vale para todas.
- Decide el backend, leyendo las credenciales de la cuenta en Keycloak (la cuenta de servicio de
  `KEYCLOAK_RECOVERY_CLIENT_ID`, la misma del borrado de passkeys). Si Keycloak no contesta: 503 y no se toca nada.
- El 403 `step_up_required` lleva `acr_values` (`"1"` o `"2"`) y `max_age` (300); la página vuelve a pedir el login con
  ese nivel, `prompt=login`, `max_age=0`, `ui_locales` y `login_hint`, y al volver retoma el borrado.

## 1. Laboratorio (antes que nada)

Necesitás Docker, `terraform` y `jq` en tu máquina. Nada de esto toca el servidor.

```bash
export KC_WORK="$(mktemp -d)"
scripts/ci/keycloak-flow.sh start      # Keycloak descartable en :8080 y Mailpit
scripts/ci/keycloak-flow.sh apply      # el realm de hoy (v1)
scripts/ci/keycloak-flow.sh stepup     # crea el clon (plan: sólo creaciones -v2) y mueve el puntero (plan: sólo
                                       # el binding y keycloak_realm.japan_trip). Si un plan trae otra cosa, para.
```

Sin Docker sirve `scripts/ci/local-real-stack.sh start` (Keycloak en :8280, con backend y frontend en :5173), y
después, con su directorio de trabajo:

```bash
KC_WORK="${TMPDIR:-/tmp}/pruebamap-real-stack/work" KC_PORT=8280 scripts/ci/keycloak-flow.sh stepup
```

(con `LRS_DIR` propio, `KC_WORK="$LRS_DIR/work"`). En ese caso el `kcadm.sh` de abajo es el de la distribución
copiada en `LRS_DIR`, con `--server http://localhost:8280`.

Verificá con el `kcadm.sh` del contenedor (`kc-flow`); la contraseña de admin está en `$KC_WORK/admin-pass`, la pide
el prompt:

```bash
docker exec -it kc-flow /opt/keycloak/bin/kcadm.sh config credentials --server http://localhost:8080 --realm master --user admin
docker exec kc-flow /opt/keycloak/bin/kcadm.sh get realms/japan-trip --fields browserFlow,attributes
#   "browserFlow" : "browser-passkey-v2"  y  "acr.loa.map" : "{\"password\":\"1\",\"passkey\":\"2\"}"
docker exec kc-flow /opt/keycloak/bin/kcadm.sh get authentication/flows/browser-passkey-v2/executions -r japan-trip
#   las dos condiciones de LoA, con sus configs stepup-loa1-v2 (nivel 1, max-age 36000) y stepup-loa2-v2 (nivel 2, 0)
```

Chequeos en un navegador (ventana privada), con un usuario de prueba con contraseña y otro con passkey:

1. **Login normal sin cambios.** `http://localhost:8080/realms/japan-trip/account/`: pide usuario y una credencial
   (passkey o contraseña), como hoy. **Con el usuario solo no tiene que entrar.** Éste es el chequeo más importante:
   que un pedido sin `acr` corra el nivel 1 está sin verificar en 26.8.1.
2. **Paso de passkey una sola vez.** Con la app (el `local-real-stack`, con `STEPUP_REQUIRE_ACR=true` en el backend y
   el frontend construido con `VITE_STEPUP_ACR=true`), borrá la cuenta de prueba con passkey:
   - entrando con contraseña: después de la contraseña Keycloak pide la passkey; el borrado sigue;
   - entrando con passkey: la pide una sola vez (no dos).
3. **Cuenta sólo con contraseña:** borrarla pide la contraseña de nuevo y nada más; el borrado sigue.
4. **El `acr` del token.** En la pestaña Red, el header `Authorization` de `DELETE /api/users/me`; en la consola:
   `JSON.parse(atob(t.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')))` con `t` = el token. `acr` tiene que ser
   `passkey` o `2` después del paso de passkey, `password` o `1` con contraseña; `auth_time` tiene que ser el del
   paso nuevo (si no se actualiza, el backend responde 403 `reauth_required` en un bucle: anotalo y volvé a v1).
5. **Borrar una passkey** (cuenta con dos): con sesión de contraseña pide el paso de passkey, vuelve y la borra.

Al terminar: `scripts/ci/keycloak-flow.sh stop` (borra los contenedores y `$KC_WORK`).

## 2. Producción (en el servidor, `deploy/selfhost`)

Sólo después de que el laboratorio pasó los cinco chequeos.

### 2.1 Crear el clon (no cambia cómo entra nadie)

En `.env`: `STEPUP_FLOW_ENABLED=true` y `BROWSER_FLOW_VERSION=v1`.

```bash
./scripts/keycloak-apply.sh --dry-run
sed -n 1,200p state/terraform/keycloak/plan.txt
```

El plan tiene que mostrar **sólo creaciones** de `keycloak_authentication_flow.browser_passkey_v2[0]` y los
`*_v2[0]`: nada en `keycloak_realm.japan_trip`, nada en el binding, ningún destroy. Si muestra otra cosa, pará.

```bash
./scripts/keycloak-apply.sh
```

### 2.2 Mover el puntero

Dejá abierta una pestaña de la app con la sesión iniciada. En `.env`: `BROWSER_FLOW_VERSION=v2`.

```bash
./scripts/keycloak-apply.sh --dry-run    # sólo update in-place del binding y de keycloak_realm.japan_trip (acr.loa.map)
./scripts/keycloak-apply.sh
```

En una ventana privada: login con contraseña y con passkey como siempre (chequeo 1 del laboratorio), y
`./scripts/smoke.sh`.

### 2.3 Prender los flags, juntos

En `.env`:

```bash
STEPUP_REQUIRE_ACR=true      # backend
STEPUP_ACR=true              # build de la página (VITE_STEPUP_ACR)
PASSKEYS_FROM_BACKEND=true   # si todavía no estaba: el perfil lista las passkeys por el backend
PASSKEY_SIGNAL=true          # opcional, roadmap 02: Signal API en el perfil
```

```bash
./scripts/update.sh          # reconstruye la página con los VITE_*, reinicia el backend, plan de Keycloak, smoke
```

`STEPUP_ACR` y `PASSKEY_SIGNAL` cambian el build: una imagen de release armada sin ellos no sirve
(`deploy-release.sh` la rechaza); usá `update.sh`/`deploy.sh`, que construyen acá.

Probá con tu cuenta: borrar una passkey (si tenés dos) pide el paso de passkey y vuelve al borrado.

## Volver atrás

- **Página o backend raros:** `STEPUP_REQUIRE_ACR=false` y `STEPUP_ACR=false`, `./scripts/update.sh`. Con el backend
  apagado vale sólo `auth_time`, como antes.
- **Login roto o raro:** `BROWSER_FLOW_VERSION=v1` y `./scripts/keycloak-apply.sh` (saca también `acr.loa.map`).
  Apagá antes `STEPUP_REQUIRE_ACR`: con el flag prendido y sin LoA en el realm, una cuenta con passkey no puede
  borrarse.
- **Sacar el clon:** con el puntero en v1, `STEPUP_FLOW_ENABLED=false` y `./scripts/keycloak-apply.sh` (destroy de los
  `*_v2[0]`, nada más; leé el `--dry-run`).

## Riesgos que quedan

- **Enrolar una passkey con la contraseña robada.** Quien tiene la contraseña puede registrar una passkey nueva
  (acción requerida desde la cuenta) y después pasar el nivel 2. Lo mitigan los avisos de seguridad por e-mail. Cerrarlo
  del todo (pedir LoA 2 para registrar passkeys) es **decisión tuya**: cambia el alta de passkeys de todos.
- **Passkey perdida.** Una cuenta con passkey que perdió el dispositivo no puede borrar la passkey ni la cuenta hasta
  registrar otra. Salida: desde la consola de admin, Users → la cuenta → Credentials → borrar la credencial
  `webauthn-passwordless`; después la cuenta pide contraseña (nivel 1).
- **Sin verificar en un Keycloak real:** que un pedido sin `acr` corra sólo el nivel 1; que el `acr` del token traiga
  el nombre del mapa; que `auth_time` se actualice con el paso nuevo. Los tres son los chequeos 1 y 4 del laboratorio.
