# Passkeys con la Signal API de WebAuthn

Estado: **completo detrás de flags, sin probar en un dispositivo real** (las tres señales en la SPA del build
self-hosted; `VITE_PASSKEY_SIGNAL` y `PASSKEYS_FROM_BACKEND` apagados). Ficha previa:
[../innovacion/passkeys-signal.md](../innovacion/passkeys-signal.md); análisis completo:
[../PASSKEY-SIGNAL.md](../PASSKEY-SIGNAL.md). No se repiten acá.

## Qué hay
- `signalUnknownCredential`: hecho en el tema de login (`passkey-signal.js`), cuando Keycloak rechaza una passkey.
- `signalAllAcceptedCredentials`: ahora sí, con los ids WebAuthn que da el backend y sólo con la lista completa
  (ver abajo).
- `signalCurrentUserDetails`: en la SPA, apagado (ver abajo).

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

Completado el 2026-12-17 (commits `7ed96b10`, `e2ac68e6`, `d69f46e4`):
- Backend, sólo con `PASSKEYS_FROM_BACKEND`: `GET /api/users/me/passkeys/ids` devuelve `{userId, credentialIds,
  complete}` (user handle = base64url del UTF-8 del `sub`; cada id es el `credentialId` de `credentialData`,
  normalizado a base64url; `complete` es falso si alguno no se pudo leer). 404 con el flag apagado, 503 si Keycloak
  no contesta, `no-store`. El `DELETE` de una passkey devuelve además su `credentialId`. Tests:
  `backend/src/routes/passkey-list.test.ts`, `passkey-delete.test.ts`.
- SPA: `signalAllAcceptedCredentials` después de listar las passkeys, sólo si el backend sirve los ids y la lista
  está completa, no vacía, no es más corta que la de la pantalla y es del usuario de la sesión; una vez por pestaña
  por lista. `signalUnknownCredential` con el id de la passkey que la app acaba de borrar.
  `signalCurrentUserDetails` sólo cuando el nombre o el e-mail cambiaron (marca por navegador, un hash). Detección de
  soporte de cada método por separado; sin soporte no pasa nada. Tests: `frontend/tests/passkey-signal-spa.test.ts`,
  `passkey-source.test.ts`.
- Build self-hosted: `PASSKEY_SIGNAL` en `.env` → `VITE_PASSKEY_SIGNAL` (Dockerfile, compose; test en
  `frontend/tests/stepup-acr.test.ts`).

**Acción manual del dueño:** en el servidor, `PASSKEYS_FROM_BACKEND=true` y `PASSKEY_SIGNAL=true`,
`./scripts/update.sh`; después, en Chrome 132+ y Safari 26 con el gestor de passkeys: cambiar el nombre y mirar la
etiqueta, borrar una passkey desde el perfil y ver que desaparece del gestor, y que las demás siguen. Si alguna passkey
válida desaparece del gestor, `PASSKEY_SIGNAL=false` y avisar: el supuesto del user handle o de la codificación está
mal.
