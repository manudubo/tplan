# Passkeys con la Signal API de WebAuthn

Estado: **prueba local detrás de flag** (`signalCurrentUserDetails` en la SPA). Ficha previa:
[../innovacion/passkeys-signal.md](../innovacion/passkeys-signal.md); análisis completo:
[../PASSKEY-SIGNAL.md](../PASSKEY-SIGNAL.md). No se repiten acá.

## Qué hay
- `signalUnknownCredential`: hecho en el tema de login (`passkey-signal.js`), cuando Keycloak rechaza una passkey.
- `signalAllAcceptedCredentials`: **no** se implementa. La SPA sólo conoce los UUID de Keycloak, no los ids WebAuthn,
  y una lista incompleta oculta passkeys válidas en el gestor (bloqueo). Sigue el criterio de `PASSKEY-SIGNAL.md`.
- `signalCurrentUserDetails`: nuevo, en la SPA, apagado (ver abajo).

## Ficha
- **Hipótesis:** avisar al gestor de passkeys el e-mail y el nombre actuales de la cuenta hace que el selector
  muestre la etiqueta correcta después de un cambio de nombre o de e-mail.
- **Primer experimento:** `VITE_PASSKEY_SIGNAL=true` en un build self-hosted (mismo origen que Keycloak); cambiar el
  nombre en la cuenta, volver a entrar y mirar la etiqueta en Google Password Manager.
- **Métrica:** etiqueta actualizada sí o no en Chrome 132+ y Safari 26; cero errores nuevos en `client_errors`.
- **Riesgo:** bajo: sólo cambia etiquetas, nunca oculta credenciales. Supuesto sin verificar: que el user handle
  que registra Keycloak es el UTF-8 del `sub` en base64url. Si no lo es, el gestor ignora la señal.

## Implementado
`frontend/src/modules/passkeySignal.ts`, detrás de `VITE_PASSKEY_SIGNAL` (apagado; `passkeySignalFlag.ts`). Se carga
a demanda cuando el perfil lee la lista de passkeys de la cuenta y hay al menos una. Detección de soporte, una vez
por pestaña para los mismos datos, y sólo si el host de Keycloak (el rpId por defecto) es el de la página: en GitHub
Pages es otro origen y tiraría `SecurityError`, así que sólo aplica al build self-hosted. Nunca espera la promesa ni
muestra errores. Tests: `frontend/tests/passkey-signal-spa.test.ts`. Prueba real en un navegador: pendiente.
