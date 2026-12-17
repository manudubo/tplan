# DPoP (tokens atados a una clave)

Estado: **primer experimento implementado, apagado** (2026-12-17; ver `docs/design/roadmap/04-dpop.md` y
`docs/security/dpop-log-only.md`). La decisión previa "no ahora" (`docs/design/DPOP-AND-RECOVERY-SCOPE.md`, 2.6) quedó
reemplazada cuando el dueño pidió desarrollar todas las fichas.
Origen: anexo 09 Innovación 2, anexo 13 X-ID-4. Citas: README, C-14, C-17, C-18.

## Ficha
- **Hipótesis:** atar los refresh tokens del SPA (y más adelante los de agentes de servidor) a una clave no
  extraíble hace inútil un token robado de logs o de una extensión.
- **Primer experimento:** el del doc previo, sin enforcement: cliente de laboratorio con DPoP opcional, el backend
  verifica proofs en modo sólo-log una semana, y recién después exige. Alternativa del anexo 09: sólo refresh
  tokens atados para clientes públicos, que no toca el backend.
- **Métrica:** proofs inválidos o ausentes en el log (objetivo 0 antes de exigir); un refresh sin header `DPoP`
  rechazado en el cliente de laboratorio.
- **Riesgo:** medio. No protege de un XSS que firma proofs en vivo; el backend necesita un store de `jti` contra
  replay y cuidado con la URL detrás del proxy (`htu`).
- **Dependencias:** DPoP supported en Keycloak desde 26.4 (C-14, confirmado). Soporte publicado en `keycloak-js`:
  sin confirmar (C-18); hasta entonces haría falta otra librería OAuth, que es una dependencia nueva para revisar.
