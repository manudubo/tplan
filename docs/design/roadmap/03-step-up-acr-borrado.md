# Step-up con ACR para borrar la cuenta

Estado: **completo detrás de flags, sin aplicar** (backend, SPA y el flujo de Keycloak clonado; runbook:
[../../security/stepup-acr-runbook.md](../../security/stepup-acr-runbook.md)). Diseño: [../STEPUP-AND-CLIENT-SET.md](../STEPUP-AND-CLIENT-SET.md);
ficha previa: [../innovacion/step-up-acr.md](../innovacion/step-up-acr.md).

## Qué hay
- Desde ACC-01, `DELETE /api/users/me` exige `auth_time` de menos de 300 s (`REAUTH_MAX_AGE_S`) y responde
  403 `reauth_required`; la SPA vuelve a pedir el login con `prompt=login` y `max_age=0`. Eso es el `max_age`.
- Faltaba el nivel (`acr`): una sesión reciente con contraseña alcanza hoy.

## Ficha
- **Hipótesis:** pedir `acr` de passkey (LoA 2, `acr.loa.map = {"passkey":"2","password":"1"}`) para borrar la
  cuenta cierra el caso de una contraseña robada, sin tocar el login normal.
- **Primer experimento:** con `stepup_enabled` en un realm de laboratorio (flujo clonado `-vN`, nunca el de hoy),
  prender `STEPUP_REQUIRE_ACR=true` en el backend y `VITE_STEPUP_ACR=true` en la SPA, y borrar una cuenta de prueba
  con sesión de contraseña: tiene que pasar por la passkey y después borrar.
- **Métrica:** 403 `step_up_required` con `acr_values: "2"` para la sesión de contraseña; 200 después del paso de
  passkey; cero cambios en los e2e de login.
- **Riesgo:** una cuenta sólo con contraseña no llega nunca a LoA 2 y no podría borrarse (decisión 1 del diseño,
  tomada abajo). Con el flag del backend prendido y el realm sin LoA, una cuenta con passkey no puede borrarse: por
  eso el orden del runbook es flujo primero, flags después, y el rollback al revés.

## Implementado
- Backend: `STEPUP_REQUIRE_ACR` (apagado). Prendido, además de `auth_time`, exige `acr` numérico >= 2 en el token;
  si falta responde 403 `step_up_required` con las extensiones `acr_values` y `max_age`. 403 y no 401 por el mismo
  motivo que `reauth_required` (la SPA trata todo 401 como sesión muerta).
- SPA: `VITE_STEPUP_ACR` (apagado). Prendido, `step_up_required` se trata como `reauth` y el login pide
  `acr_values` con el valor que mandó el servidor.
- Keycloak: nada aplicado. El boceto del flujo y `acr.loa.map` sigue en el diseño, como clon `-vN`.

Completado el 2026-12-17 (commits `453868b3`, `704107c1`, `311e02db`):
- **Decisión 1, tomada:** una cuenta sólo con contraseña se borra con LoA 1 (contraseña tipeada de nuevo: `acr` >= 1
  y `auth_time` de menos de 300 s); una cuenta con passkey pide LoA 2. El backend decide por cuenta leyendo sus
  credenciales en Keycloak (503 si no puede) y nombra el nivel en `acr_values`. Por qué: el derecho a borrar vale
  para toda cuenta, también sin WebAuthn; una cuenta sin passkey no tiene un factor más fuerte; y Keycloak 26 no tiene
  una condición "no tiene passkey". Borrar una passkey también pide LoA 2, para que una contraseña robada no pueda
  sacar las passkeys y después borrar la cuenta como si fuera sólo de contraseña. El `acr` se acepta como número o
  como nombre del mapa (`password`, `passkey`), porque con `acr.loa.map` Keycloak pone el nombre en el token.
- **Keycloak (Terraform, sin aplicar):** `terraform/keycloak/stepup-flow.tf`, clon `browser-passkey-v2` con nivel 1
  (el login de hoy, rama por rama) y nivel 2 (passkey, max-age 0, sólo si la cuenta tiene una y no la usó en ese
  login); puntero único `browser_flow_version` (v1|v2) y `acr.loa.map` sólo con v2. `keycloak-apply.sh` lee
  `STEPUP_FLOW_ENABLED` y `BROWSER_FLOW_VERSION`; `scripts/ci/keycloak-flow.sh stepup` para el laboratorio.
- **SPA:** el login antes de borrar la cuenta pide acr 2 si el perfil listó una passkey y acr 1 si no; con el 403
  pide el nivel que nombró el servidor, con `ui_locales` y `login_hint`, y vuelve al borrado. Borrar una passkey pide
  el paso de passkey una vez y vuelve al borrado pendiente.
- **Tests:** `backend/src/account/stepup.test.ts`, `routes/account-delete.test.ts`, `routes/passkey-delete.test.ts`,
  `frontend/tests/stepup-acr.test.ts`, `frontend/tests/stepup-flow-tf.test.ts`, `deploy/selfhost/tests/scripts.test.sh`.
  Escritos, sin correr: `terraform/keycloak/tests/stepup-flow.tftest.hcl` (no hay `terraform` acá),
  `tests/e2e/idp-config.spec.ts` (SEC-13 ahora fija el puntero; necesita Keycloak) y `keycloak-flow.sh stepup`.

**Acción manual del dueño:** el runbook, en orden: laboratorio (cinco chequeos), clon en producción, puntero a v2,
y recién entonces `STEPUP_REQUIRE_ACR=true` y `STEPUP_ACR=true` juntos (`./scripts/update.sh`).

**Decisiones del dueño que quedan:** pedir LoA 2 también para registrar una passkey nueva (cierra el riesgo de enrolar
una con la contraseña robada, pero cambia el alta para todos); sumar `keycloak-flow.sh stepup` al job de CI
`keycloak-flow.yml`.
