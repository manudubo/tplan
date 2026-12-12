# Runbook: segundo factor obligatorio para los admins del realm `master`

Auditoría 2026-12-12, hallazgo A3 (`docs/audits/2026-12-12-auditoria-completa/`). La consola de admin ya
no es pública (commit `e86d28f`, `docs/security/ola3-infra-runbook.md` sección 3): sólo se abre por el
listener de la tailnet, `https://<PUBLIC_HOST>:9443/auth/admin/`. Lo que faltaba de A3 es que **una
contraseña sola no alcance** para entrar a esa consola, que puede hacer cualquier cosa en Keycloak.

Todo esto está **preparado en el repo y no aplicado**: ningún agente tocó Keycloak, el servidor ni `.env`.
Los pasos son tuyos, en el servidor, con la rama mergeada.

## Qué se preparó

| Pieza | Dónde | Estado por defecto |
|---|---|---|
| Flujo clonado `master-browser-passkey-v2` (sub-flujos con `-v2`) | `terraform/keycloak/master-mfa.tf` | no existe (`MASTER_MFA_FLOW_ENABLED=false`) |
| El puntero único del browser flow de `master` | `local.master_active_browser_flow`, leído por `keycloak_authentication_bindings.master_browser_flow` en `master-passkeys.tf` | `v1` (`MASTER_BROWSER_FLOW_VERSION=v1`) |
| Variables y validaciones | `terraform/keycloak/variables.tf`, `deploy/selfhost/scripts/keycloak-apply.sh`, `deploy/selfhost/.env.example` | apagado |
| Tests | `terraform/keycloak/tests/master-mfa.tftest.hcl` (proveedor simulado; escrito, no corrido en esta máquina: no hay `terraform`), `deploy/selfhost/tests/scripts.test.sh` | - |

Sigue la práctica `docs/practices/keycloak-theme-flow-versioning.md`: el flujo de hoy
(`master-browser-passkey`, v1, en `master-passkeys.tf`) no cambia; el cambio vive en un clon v2 y el paso
a v2 es mover un puntero. Volver atrás es mover el puntero a v1.

**Requisito:** `MASTER_PASSKEYS_ENABLED=true` ya aplicado (sección "Passkey for the console" de
`docs/SELF-HOSTING.md`). Sólo entonces Terraform administra el realm `master` (lo importa y cambia sólo su
política passwordless). `keycloak-apply.sh` rechaza `MASTER_MFA_FLOW_ENABLED=true` sin eso, y
`MASTER_BROWSER_FLOW_VERSION=v2` sin el clon.

### Cómo es el flujo v2

```
master-browser-passkey-v2
├── auth-cookie                                   ALTERNATIVE  (sesión ya abierta)
└── master-passkey-forms-v2                       ALTERNATIVE
    ├── auth-username-form                        REQUIRED
    └── master-passkey-or-password-otp-v2         REQUIRED     (una de las dos ramas tiene que salir bien)
        ├── master-passkey-v2                     ALTERNATIVE
        │   └── master-passkey-if-configured-v2   CONDITIONAL
        │       ├── webauthn-authenticator-passwordless   REQUIRED
        │       └── conditional-user-configured           REQUIRED
        └── master-password-otp-v2                ALTERNATIVE
            ├── auth-password-form                REQUIRED
            └── auth-otp-form                     REQUIRED
```

- **Passkey (WebAuthn):** la política passwordless de `master` exige verificación de usuario, así que un
  passkey ya son dos factores (el dispositivo y su PIN o biometría).
- **Contraseña + OTP:** la contraseña y después un código TOTP, las dos obligatorias. Un admin que todavía
  no tiene OTP pone la contraseña y Keycloak le pide configurar la app (acción requerida "Configure OTP")
  antes de dejarlo entrar.
- **Ya no existe la rama "contraseña sola".** Ése es el cambio.

**Por qué el OTP no está dentro de un sub-flujo condicional.** `conditional-user-configured` es verdadero
sólo si el usuario tiene configurado todo lo de su sub-flujo. Si el OTP estuviera ahí, a quien no tiene
OTP se le saltearía el OTP: entraría con la contraseña sola. Por eso el OTP es `REQUIRED` a secas, y la
contraseña también, para que nadie llegue a la pantalla de configurar OTP sin haber puesto la contraseña.

**Lo que no cambia:** el flujo *direct grant*. `keycloak-apply.sh`, `backup.sh`, `status.sh`,
`add-user.sh` y `kcadm.sh` inician sesión con el cliente `admin-cli` y `grant_type=password`, que nunca
pasa por el browser flow. Ése es el camino de emergencia (abajo).

Por qué esta opción y no otra (decisión tomada): OTP o passkey cubre a cualquier admin con un celular,
sin hardware extra; WebAuthn como segundo factor después de la contraseña (llave de seguridad) no suma
nada que el passkey no dé, y agregar una tercera rama haría más difícil razonar el flujo. Las acciones
requeridas por usuario (`CONFIGURE_TOTP` en cada usuario) se descartaron porque no cubren a un admin que
se cree después y se pueden sacar desde la misma consola.

## La cuenta de emergencia (break-glass)

Es el usuario `admin` del arranque, con `KC_ADMIN_PASSWORD` de `.env`. Reglas:

1. **Nunca le configures OTP ni passkey.** El *direct grant* de `master` que trae Keycloak tiene un OTP
   condicional: si `admin` tuviera OTP, cada script necesitaría un código y `keycloak-apply.sh` dejaría de
   andar. Con v2 activo, **no inicies sesión en la consola con `admin`**: el flujo te obligaría a
   configurarle OTP. Para la consola usá tu cuenta `OWNER_ADMIN_*`.
2. Su contraseña está en `.env` (modo 600) y en el backup cifrado (`env.age`). No la copies a otro lado.
3. Se usa sólo desde la shell del servidor, con `kcadm.sh` dentro del contenedor:

   ```bash
   docker exec -it travelmap-keycloak /opt/keycloak/bin/kcadm.sh config credentials \
     --server http://localhost:8080/auth --realm master --user admin      # contraseña: KC_ADMIN_PASSWORD
   ```

   (El contenedor es `<COMPOSE_PROJECT_NAME>-keycloak`, `travelmap-keycloak` por defecto.)

**Verificá** que `admin` no tenga más que la contraseña, antes de empezar y después de cada cambio:

```bash
ADMIN_ID=$(docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh get users -r master -q username=admin -q exact=true --fields id --format csv --noquotes)
docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh get "users/$ADMIN_ID/credentials" -r master --fields type
# sólo: "type" : "password"
```

## Qué hacés vos (en el servidor, `deploy/selfhost`)

### 0. Antes de tocar nada

- La consola por la tailnet anda (`docs/SELF-HOSTING.md` "Admin console", opción A) y `MASTER_PASSKEYS_ENABLED=true`
  está aplicado (`./scripts/keycloak-apply.sh --dry-run` dice `No changes`).
- Tenés una app TOTP en el celular (Aegis, 2FAS, Google Authenticator, la del gestor de contraseñas).
- El `kcadm.sh` de arriba funciona con `admin`: es tu salida si algo sale mal.
- Recomendado: registrá ya un passkey en tu cuenta `OWNER_ADMIN_*`
  (`https://<PUBLIC_HOST>:9443/auth/realms/master/account/` → Signing in → Passwordless), en dos
  dispositivos o uno y una llave de seguridad.

### 1. Crear el clon (no cambia cómo entra nadie)

En `.env`:

```bash
MASTER_MFA_FLOW_ENABLED=true
MASTER_BROWSER_FLOW_VERSION=v1
```

```bash
./scripts/keycloak-apply.sh --dry-run
sed -n 1,200p state/terraform/keycloak/plan.txt
```

El plan tiene que mostrar **sólo creaciones** de `keycloak_authentication_flow.master_browser_mfa_v2`, sus
sub-flujos y ejecuciones `*_v2`, y nada más: ni cambios en `keycloak_realm.master`, ni en el binding, ni
destroy. Si muestra otra cosa, pará y mandá el plan. Después:

```bash
./scripts/keycloak-apply.sh
```

**Verificá:** en la consola, realm `master` → Authentication → Flows: aparece `master-browser-passkey-v2`
con la forma de arriba, y el flujo marcado como *Browser flow* sigue siendo `master-browser-passkey`.

### 2. Mover el puntero a v2

Dejá abierta una pestaña de la consola con la sesión iniciada (no la cierres hasta el paso 3).

```bash
# en .env
MASTER_BROWSER_FLOW_VERSION=v2
```

```bash
./scripts/keycloak-apply.sh --dry-run    # sólo keycloak_authentication_bindings.master_browser_flow, update in-place
./scripts/keycloak-apply.sh
```

### 3. Probar en una ventana privada (dispositivo de la tailnet)

1. Abrí `https://<PUBLIC_HOST>:9443/auth/admin/` en una ventana privada.
2. Usuario `OWNER_ADMIN_USERNAME`.
   - Con passkey: te lo pide; entrás con el passkey. "Try another way" lleva a contraseña + OTP.
   - Sin passkey: contraseña, y después la pantalla de configurar OTP (la primera vez) o el código.
3. Configurá el OTP: escaneá el QR, poné el código y un nombre de dispositivo. Entrás a la consola.
4. Cerrá sesión y volvé a entrar: contraseña y código. **Con la contraseña sola no tiene que entrar.**
5. Desde la shell, confirmá que los scripts siguen andando con el direct grant:

   ```bash
   ./scripts/keycloak-apply.sh --dry-run    # No changes
   ./scripts/status.sh
   ./scripts/smoke.sh
   ```

6. Repetí el chequeo de break-glass de arriba (`admin` sólo con `password`).

Recién entonces cerrá la pestaña del paso 2.

### Verificación de punta a punta (resumen)

- `kcadm.sh get realms/master --fields browserFlow` → `"browserFlow" : "master-browser-passkey-v2"`.
- Un admin sin passkey no entra sin código; uno con passkey entra con el passkey.
- Los scripts (`keycloak-apply.sh --dry-run`, `status.sh`, `backup.sh --dry-run`) andan sin pedir código.
- `https://<PUBLIC_HOST>/auth/admin/` sigue en 404 desde afuera (`smoke.sh --public-only`).

## Recuperación

**Perdiste el celular del OTP (y tenés passkey):** entrá con el passkey, Users → tu usuario →
Credentials → borrá la credencial `otp`; en el próximo login con contraseña te pide configurar una nueva.

**Perdiste el OTP y no tenés passkey:** desde la shell del servidor, con `admin` (break-glass):

```bash
docker exec -it travelmap-keycloak /opt/keycloak/bin/kcadm.sh config credentials \
  --server http://localhost:8080/auth --realm master --user admin      # KC_ADMIN_PASSWORD
OWNER_ID=$(docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh get users -r master -q username=<OWNER_ADMIN_USERNAME> -q exact=true --fields id --format csv --noquotes)
docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh get "users/$OWNER_ID/credentials" -r master --fields id,type,userLabel
docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh delete "users/$OWNER_ID/credentials/<id de la credencial otp>" -r master
```

En el próximo login, contraseña y configurar OTP de nuevo.

**Nadie puede entrar a la consola** (el flujo v2 falla para todos): volvé atrás con el puntero (abajo,
camino rápido).

**Perdiste también `KC_ADMIN_PASSWORD`:** está en el último backup cifrado (`env.age`, se abre con tu
clave age, `docs/security/backups-cifrados.md`). Sin eso, el último recurso es el arranque de Keycloak
con un admin temporal (`KC_BOOTSTRAP_ADMIN_USERNAME`/`PASSWORD` en un contenedor aparte), que no está
preparado en este repo.

## Volver atrás (rollback)

De más rápido a más prolijo. La contraseña de los scripts nunca dejó de andar, así que nada de esto
necesita un código.

1. **Camino rápido, desde la shell** (Terraform queda desalineado hasta el paso 2):

   ```bash
   docker exec -it travelmap-keycloak /opt/keycloak/bin/kcadm.sh config credentials \
     --server http://localhost:8080/auth --realm master --user admin      # KC_ADMIN_PASSWORD
   docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh update realms/master -s browserFlow=master-browser-passkey
   ```

2. **El rollback de la práctica: mover el puntero.** En `.env`, `MASTER_BROWSER_FLOW_VERSION=v1`, y:

   ```bash
   ./scripts/keycloak-apply.sh --dry-run    # sólo el binding vuelve a master-browser-passkey
   ./scripts/keycloak-apply.sh
   ```

   El clon v2 queda creado (es evidencia; no lo borres mientras investigás).

3. **Sacar el clon** (cuando ya no lo quieras): `MASTER_MFA_FLOW_ENABLED=false` con el puntero en v1,
   `./scripts/keycloak-apply.sh --dry-run` tiene que listar sólo objetos `*_v2` como destroy, y
   `ALLOW_DESTROY=1 ./scripts/keycloak-apply.sh`.

Las credenciales OTP que se hayan configurado quedan en los usuarios; no molestan con v1 (el flujo v1 no
tiene OTP). Borralas en Users → Credentials si querés.

## Sin Terraform (si no querés `MASTER_PASSKEYS_ENABLED`)

Se puede hacer lo mismo a mano en la consola por la tailnet, con el mismo criterio de clonar:
Authentication → Flows → `browser` → Duplicate como `browser-mfa-v2`; en el sub-flujo de formularios
poner "Browser - Conditional OTP" en **Required** (o reemplazarlo por un "OTP Form" Required fuera del
condicional, por lo explicado arriba); Action → Bind flow → Browser flow. Rollback: volver a bindear
`browser`. La desventaja: Terraform no lo ve, y el próximo `MASTER_PASSKEYS_ENABLED=true` lo pisaría. Por
eso se recomienda la versión con Terraform.

## Qué no está verificado

Contra un Keycloak real (26.8.1): que el `auth-otp-form` REQUIRED encole "Configure OTP" a un admin sin OTP
(es el comportamiento documentado de Keycloak), la lista de "Try another way" y que la importación de
`master` no cambie nada más (eso ya lo cubre el plan de `MASTER_PASSKEYS_ENABLED`). Los tests de Terraform
con proveedor simulado (`tests/master-mfa.tftest.hcl`) se escribieron pero no se corrieron en esta máquina
(no hay binario de `terraform`); corren en CI en el job `keycloak-flow` ("Terraform plan guards").
