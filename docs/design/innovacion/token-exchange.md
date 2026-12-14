# Token Exchange para delegar a agentes

Estado: **solo ficha**.
Origen: anexo 09 Innovación 6, anexo 13 (b), X-ID-1 y X-ID-2. Citas: README, C-14, C-17.

## Ficha
- **Hipótesis:** un agente (por ejemplo el replanificador) que recibe un token derivado del usuario, con
  audiencia y scope reducidos y TTL corto, nunca ve el token del SPA y no puede hacer más de lo delegado.
- **Primer experimento:** en un realm de laboratorio, cliente confidencial `tplan-agent` con Standard Token
  Exchange; un `curl` con `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` y `scope=itinerary:propose`,
  y verificar que el `aud` y el `scope` del token resultante son sólo los pedidos.
- **Métrica:** el token intercambiado no sirve contra endpoints fuera de su scope (403 en todos); TTL de 5 min.
- **Riesgo:** medio. Una configuración floja amplía privilegios. La delegación con claim `act` es preview, no
  supported (C-14): no usarla en `japan-trip`.
- **Dependencias:** Standard Token Exchange supported desde Keycloak 26.2; delegación experimental en 26.7 y
  preview en 26.8 (C-14, confirmado). Antes: AI-10 / IDP-03 (audiencia `japan-trip-api` y scopes), porque hoy
  cualquier token del frontend autoriza todo.
