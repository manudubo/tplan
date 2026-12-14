# Step-up con ACR para borrar la cuenta

Estado: **prueba local detrás de flag** (backend y SPA). Diseño: [../STEPUP-AND-CLIENT-SET.md](../STEPUP-AND-CLIENT-SET.md);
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
- **Riesgo:** una cuenta sólo con contraseña no llega nunca a LoA 2 y no podría borrarse (decisión 1 del diseño).
  Con el flag del backend prendido y el realm sin LoA, nadie puede borrar: por eso los dos flags van juntos.

## Implementado
- Backend: `STEPUP_REQUIRE_ACR` (apagado). Prendido, además de `auth_time`, exige `acr` numérico >= 2 en el token;
  si falta responde 403 `step_up_required` con las extensiones `acr_values` y `max_age`. 403 y no 401 por el mismo
  motivo que `reauth_required` (la SPA trata todo 401 como sesión muerta).
- SPA: `VITE_STEPUP_ACR` (apagado). Prendido, `step_up_required` se trata como `reauth` y el login pide
  `acr_values` con el valor que mandó el servidor.
- Keycloak: nada aplicado. El boceto del flujo y `acr.loa.map` sigue en el diseño, como clon `-vN`.
