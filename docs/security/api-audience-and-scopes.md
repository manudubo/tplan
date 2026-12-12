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

## Acción manual del dueño (en este orden)

1. **Backend primero.** En el `.env` del servidor poné:
   - `VALID_AUDIENCES=japan-trip-frontend,japan-trip-api`
   - `ALLOWED_AZP=japan-trip-frontend`

   Reiniciá el backend y verificá que el login y la API siguen andando. Los tokens de hoy traen solo la audiencia vieja y siguen valiendo.
2. **Keycloak, paso 1.** En tu tfvars poné `api_audience = true` y corré `terraform plan`. Tiene que mostrar un solo mapper nuevo, `audience-api`. Aplicalo vos. Según la práctica del repo (`docs/practices/keycloak-theme-flow-versioning.md`), un mapper de audiencia no es un flujo ni un tema, así que no hace falta clonar.
3. **Esperá que venzan los tokens viejos:** como mínimo el tiempo de vida del refresh token y de la sesión SSO, hoy 10 h.
4. **Paso 2:** sacá la audiencia vieja.
   - Cambiá el mapper `audience` de `main.tf` para que deje de agregar `japan-trip-frontend`. Esto es un cambio aparte, pendiente.
   - Poné `VALID_AUDIENCES=japan-trip-api`.
5. **Recién cuando exista un cliente que no sea la SPA** (por ejemplo, el servidor MCP de solo lectura):
   - poné `api_scopes = true`;
   - asignale a ese cliente los scopes que necesita, como opcionales;
   - sumalo a `ALLOWED_AZP`;
   - poné `FULL_ACCESS_AZP=japan-trip-frontend`.

## Pendiente (no resuelto acá)

- **El token de la SPA trae `manage-account` y `view-profile` del cliente `account`** (`client-policies.tf`, mapeo de roles). Un token filtrado sirve contra la Account REST API de Keycloak.
  - El arreglo es mover el listado de passkeys del perfil al backend, o pedir un token aparte con un scope opcional solo en esa pantalla.
  - Es un cambio de flujo de la SPA y del realm. Queda pospuesto para un cambio propio, con su clon `-vN` si toca flujos.
