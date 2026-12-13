# DPoP

Estado: **solo ficha**. Ficha previa con hipótesis, experimento, métrica y riesgo:
[../innovacion/dpop.md](../innovacion/dpop.md). Decisión del dueño "no ahora":
[../DPOP-AND-RECOVERY-SCOPE.md](../DPOP-AND-RECOVERY-SCOPE.md), sección 2.6.

## Ficha (resumen; el detalle está en la ficha previa)
- **Hipótesis:** atar los refresh tokens del SPA a una clave no extraíble vuelve inútil un token filtrado.
- **Primer experimento:** cliente de laboratorio con DPoP opcional y el backend verificando proofs sólo en el log.
- **Métrica:** cero proofs inválidos o ausentes en una semana de log antes de exigir.
- **Riesgo:** medio. No protege de un XSS que firma en vivo; hace falta un store de `jti` y cuidado con `htu` detrás
  del proxy. `keycloak-js` 26.2.4 (`package-lock.json`) no trae DPoP publicado (sin confirmar, C-18): hoy haría
  falta otra librería OAuth, que es una dependencia nueva.

## Implementado
Nada. Un modo sólo-log en el backend necesita verificar firmas JWS de proofs y guardar `jti`: no es chico, y sin un
cliente que mande proofs no mide nada. Orden sugerido: primero step-up (ficha 03) y token exchange (ficha 05).
