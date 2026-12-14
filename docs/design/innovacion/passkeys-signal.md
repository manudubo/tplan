# Passkeys con la Signal API completa

Estado: **solo ficha** (`signalUnknownCredential` ya está hecho en el tema de login).
Origen: anexo 09 Innovación 1, anexo 06 I-6. Análisis previo: `docs/design/PASSKEY-SIGNAL.md` (no se repite acá).
Citas: README, C-10, C-14.

## Qué ya está
`keycloak/themes/japan-trip-v5/login/resources/js/passkey-signal.js` llama `signalUnknownCredential` con
detección de soporte cuando Keycloak rechaza una passkey que no conoce.

## Ficha
- **Hipótesis:** llamar `signalAllAcceptedCredentials` cuando la persona borra una passkey, y
  `signalCurrentUserDetails` cuando cambia nombre o e-mail, hace que el gestor deje de ofrecer passkeys borradas
  y muestre la etiqueta correcta.
- **Primer experimento:** en un tema clonado `japan-trip-v6` (regla de versionado
  `docs/practices/keycloak-theme-flow-versioning.md`), después del registro de una passkey, llamar
  `signalCurrentUserDetails` con los valores del modelo; verificar con Google Password Manager que la etiqueta cambia.
- **Métrica:** intentos de login con una passkey ya borrada (eventos de Keycloak) antes y después; en la prueba
  manual, etiqueta actualizada sí o no.
- **Riesgo:** bajo con detección de soporte. El SPA corre en otro origen que Keycloak, así que la llamada va en el
  tema (el RP ID es el de Keycloak). Soporte desigual: Chrome y Edge 132, Safari 26, Firefox no (C-10).
- **Dependencias:** un Keycloak local para probar el tema (acá no hay Docker); passkeys supported desde Keycloak 26.4 (C-14).
