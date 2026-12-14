# Step-up con ACR/LoA

Estado: **solo ficha**. El diseño completo ya existe: `docs/design/STEPUP-AND-CLIENT-SET.md` (KC-STEPUP-01).
Origen: anexo 09 IDP-02, P3 e Innovación 5. Citas: README, C-16, C-17.

## Ficha
- **Hipótesis:** exigir un nivel de autenticación más alto (`acr` de passkey) para borrar la cuenta o compartir
  un viaje, con la respuesta estándar `insufficient_user_authentication` de RFC 9470 (C-17), reemplaza la regla
  ad hoc de `auth_time` y la vuelve reutilizable por cualquier cliente.
- **Primer experimento:** el que fija `STEPUP-AND-CLIENT-SET.md`: `stepup_enabled = false` por defecto en
  Terraform, flujo clonado (no editar `flows.tf` en el lugar) y un endpoint de prueba que devuelva 401 con el
  desafío o 200 según `acr`, en un realm de laboratorio.
- **Métrica:** el endpoint de prueba devuelve 401 con `acr_values` correcto para una sesión de contraseña y 200
  después del paso de passkey; cero bloqueos de login en el e2e real.
- **Riesgo:** bloquear el login si el flujo con LoA queda mal (por eso flujo clonado y flag). Cómo setear
  `acr.loa.map` con el provider de Terraform sigue sin verificar; el soporte de step-up OIDC en Keycloak no lo
  revalidé contra las notas de versión (C-16, sin confirmar).
- **Dependencias:** decisiones 1 y 2 del dueño en `STEPUP-AND-CLIENT-SET.md`; AI-10 / IDP-03 (audiencia propia
  de la API) para que el backend valide tokens de su recurso.
