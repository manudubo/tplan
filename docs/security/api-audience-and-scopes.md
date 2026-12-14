# Audiencia propia de la API y scopes (IDP-03, AI-10)

Estado: **preparado, no aplicado.** Nada de esto cambia el comportamiento hasta que el dueño haga los pasos de abajo.

## Qué se hizo en el repo

- **Backend, scopes** (`backend/src/auth/scopes.ts`, aplicado en `middleware/auth.ts`):
  - La SPA y cualquier cliente de `FULL_ACCESS_AZP` conservan el acceso completo. Si `FULL_ACCESS_AZP` no está, vale `ALLOWED_AZP`, que es lo de hoy.
  - Un cliente aceptado en `ALLOWED_AZP` que no esté en `FULL_ACCESS_AZP` necesita en su token:
    - `tplan:read` para GET;
    - `tplan:write` para cualquier otro método;
    - `tplan:account` para `/api/users` y `/api/auth`.
  - Sin el scope recibe 403 `insufficient_scope`, con `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."` (RFC 6750).
- **Backend, audiencia:** ya acepta una lista. `VALID_AUDIENCES` admite varias separadas por coma, y `ALLOWED_AZP` es una lista aparte. La transición es solo configuración.
- **Terraform** (`terraform/keycloak/api-audience.tf`, prueba en `tests/api-audience.tftest.hcl`). Hay dos interruptores, apagados:
  - `api_audience`: suma `japan-trip-api` al `aud` del access token, junto a `japan-trip-frontend`. El ID token no lo recibe.
  - `api_scopes`: crea los client scopes opcionales `tplan:read`, `tplan:write` y `tplan:account`, sin asignarlos a ningún cliente. La SPA no puede pedirlos.
  - La prueba `terraform test` no se corrió en el entorno donde se preparó, porque no tiene terraform. Corre con el proveedor simulado, como las demás de `tests/`.
- **Terraform, roles del cliente `account` en el token de la SPA** (`terraform/keycloak/account-roles-v2.tf`, prueba en `tests/account-roles-v2.tftest.hcl` y `frontend/tests/account-roles-v2.test.ts`). Clonado como v2, apagado:
  - **v1 (lo de hoy con full scope apagado):** `manage-account` y `view-profile` mapeados en el propio cliente (`client-policies.tf`). `manage-account` es compuesto e incluye `manage-account-links`. Con un token filtrado se puede escribir en la Account REST API: borrar credenciales, cambiar el perfil, cerrar sesiones, desvincular proveedores.
  - **v2:** un client scope `japan-trip-frontend-account-v2` con un solo rol, `account/view-profile`, asignado como scope por defecto solo al cliente `japan-trip-frontend`. No cambia el claim `scope`.
  - **Por qué alcanza con `view-profile`:** la SPA hace una sola llamada a la Account REST API, `GET /realms/japan-trip/account/credentials?type=...` (lista de passkeys en el perfil y en la campaña de passkeys). Keycloak acepta ese GET con `manage-account` o con `view-profile`. Toda escritura (borrar o renombrar una credencial, `POST /account`, cerrar sesiones, desvincular cuentas) pide `manage-account`. Agregar o quitar una passkey no pasa por la Account API (flujo `kc_action` y `DELETE /api/users/me/passkeys/:id` del backend). La prueba de `frontend/tests` falla si la SPA suma otra llamada a la Account API.
  - **Sin verificar contra un Keycloak real:** lo de los roles sale del código de Keycloak (`AccountCredentialResource`). El CI de Keycloak sigue verificando v1, que es el camino que tenés pendiente. El paso 2 de abajo lo comprueba en tu realm.
  - **Lista de passkeys desde el backend** (`GET /api/users/me/passkeys`, `backend/src/routes/users.ts`, prueba en `backend/src/routes/passkey-list.test.ts` y `frontend/tests/passkey-source.test.ts`). El backend lee las passkeys del usuario con la service account que ya usa para borrar una passkey y para la recuperación (`KEYCLOAK_RECOVERY_CLIENT_ID`, rol `manage-users`) y devuelve solo `id`, `type`, `userLabel` y `createdDate`. Detrás de `PASSKEYS_FROM_BACKEND`, apagado por defecto: apagado responde 404 y el perfil lee la Account REST API como antes; prendido, el perfil usa el backend y no vuelve a Keycloak para la lista. Así la lista del perfil no depende de los roles `account` del token de la SPA. La campaña de passkeys (`countCredentials`) sigue contando por la Account REST API.
  - Dos interruptores, como un tema o un flujo: `frontend_account_scope_v2` crea el clon sin asignarlo a nadie, y `frontend_account_roles` (`"v1"` o `"v2"`) es el puntero.

## Acción manual del dueño (en este orden)

Los interruptores de Terraform van en `deploy/selfhost/state/terraform/keycloak/identity.auto.tfvars.json`. El script no toca ese archivo y no lleva secretos (`docs/SELF-HOSTING.md`, "Identity hardening"). Después de cada cambio corré `./scripts/keycloak-apply.sh --dry-run`, leé el plan y recién ahí aplicá. Nunca juntes dos pasos en un mismo apply.

### A. Roles del cliente `account` (v2), antes de la audiencia

Va primero porque es más chico. Solo afecta la Account API de Keycloak, se comprueba en un minuto y no tiene ventana de espera. Además cierra antes la escritura con un token filtrado. Si algo falla acá, la audiencia de la API todavía no se movió y el diagnóstico es uno solo.

0. **Requisito: KC-POL-01 aplicado.** `frontend_dedicated_scope = true` y después `frontend_full_scope_allowed = false`, como dice `docs/SELF-HOSTING.md` ("Client policies and a dedicated scope"). Con full scope prendido, que es el valor por defecto, el token lleva todos los roles del usuario y v2 no achica nada. Terraform rechaza el puntero en `"v2"` en ese caso.
0b. **Primero el backend, con la lista de passkeys prendida.** En `deploy/selfhost/.env` poné `PASSKEYS_FROM_BACKEND=true` y desplegá (`deploy.sh`). Requiere que la recuperación ya funcione (`KEYCLOAK_RECOVERY_CLIENT_ID` y su secreto): es la misma service account. Comprobá con un usuario de prueba: abrí el perfil y en las herramientas del navegador mirá que la lista sale de `GET /api/users/me/passkeys` con 200 y que no hay pedido a `/account/credentials` para la lista. Si responde 503, la service account no está configurada o Keycloak no contesta: no sigas. Rollback de este paso: sacá la variable (o `false`) y desplegá; el perfil vuelve a leer Keycloak. No apagues este paso mientras el puntero esté en `"v2"` (paso 2): apagá primero el puntero.
1. **Crear el clon.** Poné `"frontend_account_scope_v2": true`. El dry-run tiene que mostrar exactamente dos creaciones: `keycloak_openid_client_scope.frontend_account_v2[0]` y `keycloak_generic_role_mapper.frontend_account_v2["view-profile"]`. Nada más. Aplicá. El token no cambia, porque el scope no está asignado a ningún cliente.
2. **Mover el puntero.** Poné `"frontend_account_roles": "v2"`. El dry-run tiene que mostrar:
   - una actualización, `keycloak_openid_client_default_scopes.japan_trip_frontend[0]`, que suma `japan-trip-frontend-account-v2`;
   - dos destrucciones, `keycloak_generic_role_mapper.frontend_scope_account_role["manage-account"]` y `["view-profile"]` (el mapeo v1 en el cliente);
   - nada más.

   El script se niega a destruir, así que aplicá con `ALLOW_DESTROY=1` después de leer el plan. Durante unos segundos, un token emitido entre los dos cambios puede no traer `view-profile`. Recargar el perfil lo arregla.
3. **Comprobá en tu realm:**
   - En la consola (realm `japan-trip`, Clients, `japan-trip-frontend`, Client scopes, Evaluate), el access token trae en `resource_access` solo `account` con `view-profile`. No trae `manage-account` ni `manage-account-links`.
   - En la app, en una ventana privada, entrá y abrí el perfil: la lista de passkeys carga, desde `GET /api/users/me/passkeys` (paso 0b).
   - Con ese token, `DELETE /realms/japan-trip/account/credentials/<id>` responde 403. Usá un usuario de prueba.
   - Los tokens emitidos antes siguen con los roles viejos hasta vencer (vida del access token). El refresh ya emite el token nuevo.
4. **Rollback:** poné `"frontend_account_roles": "v1"` (y recién después, si hace falta, `PASSKEYS_FROM_BACKEND` en falso: el orden inverso al de la activación). Es una actualización (saca el scope v2 de los defaults) y dos creaciones (vuelve el mapeo v1). No hay destrucción. El scope v2 queda en el realm como evidencia, según `docs/practices/keycloak-theme-flow-versioning.md`. Recién cuando v2 esté estable, y en un commit aparte, se puede borrar el código de v1.

### B. Audiencia de la API

1. **Backend primero.** En el `.env` del servidor poné:
   - `VALID_AUDIENCES=japan-trip-frontend,japan-trip-api`
   - `ALLOWED_AZP=japan-trip-frontend`

   Reiniciá el backend y verificá que el login y la API siguen andando. Los tokens de hoy traen solo la audiencia vieja y siguen valiendo.
2. **Keycloak, paso 1.** Poné `"api_audience": true` y corré el dry-run. Tiene que mostrar un solo mapper nuevo, `audience-api`. Aplicalo vos. Según la práctica del repo (`docs/practices/keycloak-theme-flow-versioning.md`), un mapper de audiencia no es un flujo ni un tema, así que no hace falta clonar.
3. **Esperá que venzan los tokens viejos:** como mínimo el tiempo de vida del refresh token y de la sesión SSO, hoy 10 h.
4. **Paso 2:** sacá la audiencia vieja.
   - Cambiá el mapper `audience` de `main.tf` para que deje de agregar `japan-trip-frontend`. Esto es un cambio aparte, pendiente.
   - Poné `VALID_AUDIENCES=japan-trip-api`.
5. **Recién cuando exista un cliente que no sea la SPA** (por ejemplo, el servidor MCP de solo lectura):
   - poné `api_scopes = true`;
   - asignale a ese cliente los scopes que necesita, como opcionales;
   - sumalo a `ALLOWED_AZP`;
   - poné `FULL_ACCESS_AZP=japan-trip-frontend`.

Los dos cambios son independientes: A toca `resource_access` y B toca `aud`. Si ya hiciste B, A se hace igual, en cualquier momento después del paso 0.

## Pendiente (no resuelto acá)

- **Con v2, un token filtrado de la SPA todavía puede leer** en la Account REST API el perfil, las sesiones y los metadatos de las credenciales. No puede escribir nada. Son datos del mismo usuario dueño del token.
  - El listado del perfil ya se puede leer desde el backend (`PASSKEYS_FROM_BACKEND`, paso 0b). Para sacar también `view-profile` falta mover el conteo de la campaña de passkeys (`countCredentials`, que también cuenta contraseñas) al backend y después un clon v3 sin roles `account`. Queda para un cambio propio, si hace falta.
- **El CI de Keycloak verifica v1** (`scripts/ci/keycloak-flow.sh`, `tests/e2e/idp-spa-token.spec.ts`). Cuando v2 esté aplicado en tu realm, el CI tiene que pasar a verificar v2: puntero en `"v2"`, `resource_access` con solo `view-profile`, el GET de credenciales en 200 y el DELETE en 403.
