# Speculation Rules

Estado: **ya hecho** (prefetch). Prerender descartado a propósito por ahora.
Origen: anexo 02 (resumen), anexo 04 Innovación 2. Citas: README, C-07 a C-09.

## Qué ya está
`frontend/build/speculationRules.ts` (test `frontend/tests/speculation-rules.test.ts`): reglas `prefetch` con
`eagerness: moderate` sólo hacia las páginas públicas (landing y ciudades), nunca `/api`, `/auth` ni páginas con
sesión; nada con Save-Data o sin soporte; el bloque va con hash en la CSP.

## Diferencia con el anexo 04
El anexo propone `prerender` de `trip.html*` desde el dashboard. El repo lo descarta: una página prerenderizada
corre su script en segundo plano (Leaflet, tiles de OpenStreetMap, el chequeo silencioso de Keycloak). Además,
en móvil `moderate` ya no espera un toque: desde agosto de 2025 Chrome dispara por heurísticas del viewport
(C-08), así que un prerender en móvil gastaría datos y tiles sin intención clara.

## Ficha (prerender de viaje, si se retoma)
- **Hipótesis:** prerenderizar `trip.html` al pasar el puntero sobre una tarjeta del dashboard baja el tiempo
  hasta el itinerario visible sin efectos laterales.
- **Primer experimento:** sólo escritorio (regla con `eagerness: moderate` y una condición que excluya puntero
  grueso, o el loader decidiendo por `matchMedia('(hover: hover)')`); en `tripDetail.ts`, no pedir tiles, no
  refrescar tokens ni escribir nada mientras `document.prerendering` sea true, y arrancar en `prerenderingchange` (C-09).
- **Métrica:** tiempo de navegación tarjeta a itinerario con y sin regla; requests a tiles y a Keycloak hechos
  por prerenders no activados (objetivo: 0).
- **Riesgo:** medio. Chequeo silencioso de sesión y tiles en segundo plano; política de OSM (no precargar tiles).
- **Dependencias:** auditar cada efecto de `tripDetail.ts` antes de activar; la CSP ya hashea el bloque.
