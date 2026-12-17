# View Transitions entre documentos

Estado: **ya hecho**, más un ajuste chico detrás de un flag (prueba local).
Origen: anexo 02 REF-09, anexo 04 Innovación 1. Citas: README, C-01 a C-06.

## Qué ya está
- `@view-transition { navigation: auto; }` con fundido corto y snapshots propios para la barra (`site-nav`) y el
  mapa (`site-map`), todo dentro de `prefers-reduced-motion: no-preference`: `frontend/src/styles/core.css`
  (bloque "Motion", cerca de la línea 2069).
- Transiciones dentro del documento con `startViewTransition` y salida limpia sin soporte, con movimiento reducido
  o con la pestaña oculta: `frontend/src/modules/motion.ts` (`withStageTransition`, `runViewTransition`).
- Desde el 2026-12-08 las View Transitions entre documentos son Baseline "newly available" (Chrome y Edge 126,
  Safari 18.2, Firefox 162) (C-01, C-03).

## Lo que agregué
- `<link rel="expect" href="#map" blocking="render">` en las páginas con `#map`, detrás de
  `VITE_VT_EXPECT_MAP` (apagado por defecto): `frontend/build/viewTransitionExpect.ts`, test
  `frontend/tests/view-transition-expect.test.ts`. Sin scripts, la CSP no cambia.

## Ficha
- **Hipótesis:** si la página nueva espera a que `#map` esté en el DOM antes del primer render, la transición
  del mapa (`site-map`) deja de arrancar sin destino, sin empeorar el LCP de forma medible.
- **Primer experimento:** build con `VITE_VT_EXPECT_MAP=true` y sin él; navegar ciudad a ciudad y
  dashboard a viaje en Chrome y Safari, con y sin red lenta.
- **Métrica:** LCP p75 de `trip.html` y de una ciudad (con y sin flag, diferencia menor a 50 ms); transiciones
  saltadas (`TimeoutError`, más de 4 s en Chrome, C-05) por cada 100 navegaciones.
- **Riesgo:** `blocking=render` retiene el primer render de toda carga, no solo de las transiciones; la guía de
  Chrome pide medirlo antes (C-06). Sólo asegura que el elemento exista, no que el mapa esté cargado.
- **Dependencias:** ninguna de código. Medir requiere un navegador real (acá no hay Playwright).

## Pendiente, no hecho
- Tipos de transición (`:active-view-transition-type()`, Interop 2026, C-02) para distinguir ir y volver:
  hoy la animación es un fundido simétrico, así que no hay nada que diferenciar todavía.
- Morph de la portada de la tarjeta del dashboard al encabezado del viaje con `pageswap`/`pagereveal` (C-04,
  anexo 04): el listener de `pagereveal` tiene que ir en un script clásico en `<head>`, que con la CSP por hashes
  es un hash más. Es un cambio visual: pasa por `.claude/skills/ui-review/SKILL.md` con capturas.

## Acción manual del dueño
Medir el LCP con y sin `VITE_VT_EXPECT_MAP=true` en un navegador real antes de encenderlo en el deploy.
La medición de laboratorio está preparada (escrita, sin correr): **Actions > Web Vitals > Run workflow**, modo
`expect-map`, o en local con los comandos de `docs/practices/web-vitals-budgets.md` ("Medición de `VITE_VT_EXPECT_MAP`").
Compara el LCP de dos builds en las mismas vistas con el criterio de 50 ms de esta ficha. No reemplaza la prueba en un
teléfono real con Safari: la acota.
