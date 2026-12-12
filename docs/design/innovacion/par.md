# PAR (Pushed Authorization Requests)

Estado: **solo ficha**.
Origen: anexo 09 P4 e Innovación 3. Citas: README, C-14, C-17.

## Ficha
- **Hipótesis:** mandar los parámetros de autorización por back-channel y usar un `request_uri` de un solo uso
  saca el estado de la URL y prepara el camino a un perfil tipo FAPI 2.0 para clientes públicos (PAR + PKCE S256
  + DPoP).
- **Primer experimento:** cliente de laboratorio en Terraform (no el productivo) con PAR obligatorio y una client
  policy de laboratorio; leer qué executors fallan (el anexo 09 anticipa que falla la autenticación de cliente,
  porque FAPI 2.0 está pensado para clientes confidenciales).
- **Métrica:** login completo con PAR en el e2e de laboratorio; cero parámetros de autorización en la URL del
  navegador (sólo `client_id` y `request_uri`).
- **Riesgo:** bajo en laboratorio; en producción, PAR obligatorio rompe el login con `keycloak-js` tal como está.
- **Dependencias:** FAPI 2 supported en Keycloak 26.4 (C-14, confirmado). Que PAR sea nativo en Keycloak y que
  `keycloak-js` no lo soporte salen del anexo 09 y no los revalidé (C-14). Va después de DPoP (`dpop.md`).
