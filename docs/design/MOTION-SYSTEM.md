# Sistema de motion

Estado: tokens, reglas y migración hechos; motion v2 escrito detrás de `VITE_FEATURE_MOTION_V2` (apagado), sin medir en un
teléfono. Origen: anexo 01 (UX-05) y anexo 02 de la auditoría 2026-12-12, ficha 10 del
roadmap ("Sistema de motion"), `docs/practices/fluidity.md` regla 4. Tests: `frontend/tests/motion-tokens.test.ts`,
`motion-v2.test.ts` y `motion-v2-wiring.test.ts`.

## Tokens

Todos en `:root` de `frontend/src/styles/core.css`, junto a los demás tokens `--jp-*`.

| Token | Valor | Para qué |
|---|---|---|
| `--jp-dur-press` | 80 ms | La escala al apretar un botón. Única duración por debajo de 150 ms: tiene que llegar antes de levantar el dedo. |
| `--jp-dur-feedback` | 160 ms | Respuesta inmediata: hover, color, foco, un fundido chico. |
| `--jp-dur-enter` | 200 ms | Algo aparece o se va: toast, snackbar, overlay, sheet, fila nueva. |
| `--jp-dur-context` | 320 ms | Cambia el contexto: pestaña de día, parada movida, sheet que se cierra (motion v2), cambio de tema. |
| `--jp-dur-loop` | 900 ms | Una vuelta de un indicador de carga que se repite. |
| `--jp-dur-fast`, `--jp-dur` | alias | Nombres viejos: apuntan a `feedback` y `enter`. Se mantienen por los usos que ya existían. |
| `--jp-ease` | `cubic-bezier(.2, 0, 0, 1)` | Curva estándar. |
| `--jp-ease-out` | `cubic-bezier(0, 0, 0, 1)` | Entrar: arranca rápido y se asienta. |
| `--jp-ease-in` | `cubic-bezier(.3, 0, 1, 1)` | Salir: toma velocidad y se va. |
| `--jp-ease-inout` | `cubic-bezier(.4, 0, .2, 1)` | Un loop que va y vuelve (barras de carga). |
| `--jp-motion-shift` | 8 px | Lo máximo que se desplaza algo al entrar o salir. |

Rangos (los fija el test): respuesta inmediata entre 150 y 250 ms, cambio de contexto entre 300 y 400 ms.

## Reglas

1. Toda `transition` y `animation` (y sus `-duration` y `-delay`) usa un token. Nada de `0.2s` ni `150ms` sueltos, ni
   siquiera como valor de respaldo dentro de `var()`. Vale `calc()` sobre un token (`calc(2 * var(--jp-dur-context))`).
2. Se anima `transform`, `translate`, `scale`, `rotate` y `opacity`. Los `@keyframes` sólo pueden tocar esas propiedades.
3. Excepción de clase, permitida sin lista: pintura barata cuyo cambio es el objetivo (`color`, `background-color`,
   `border-color`, `outline-color`, `box-shadow`, `fill`, `stroke`) en hover, foco o apretado. Nunca el atajo
   `background`, que también interpola posición y tamaño: se transiciona `background-color`.
4. `prefers-reduced-motion: reduce` pone todos los tokens de duración en 0,01 ms y `--jp-motion-shift` en 0. La regla
   general que ya existía (`*, *::before, *::after` con `0.01ms !important`) sigue abajo para lo que no use token. El
   movimiento nuevo va además dentro de `@media (prefers-reduced-motion: no-preference)`.
   Única excepción: los indicadores de carga (`.loader`, `.loading-bar`). Congelados dejaban de decir que algo pasa
   (UX-22, C-04 de la ronda 4), así que con `reduce` dejan de desplazarse y laten en opacidad (0,35 a 1) con
   `--jp-loading-pulse` (1,5 s), un token que no es de duración de movimiento: el cambio de opacidad no es movimiento
   para WCAG 2.3.3.
5. Desde TypeScript, un `scrollTo`/`scrollIntoView` con `behavior: 'smooth'` pregunta antes `prefersReducedMotion()`
   (`modules/motion.ts`): la regla CSS `scroll-behavior: auto` no gana contra el `behavior` que pasa el script.
6. Una View Transition se arranca sólo con `runViewTransition`, `withStageTransition` o `runMotionTransition`
   (`modules/motion.ts`), que manejan las tres promesas (test `view-transition-rejections`).

## Excepciones

Propiedades de layout que se animan a propósito. El test falla si aparece otra o si una de estas deja de usarse.

| Archivo | Propiedad | Por qué |
|---|---|---|
| `trip-edit-sheet.css` | `height` | El sheet anclado del editor (prototipo, `?layout=sheet`) salta entre alturas y su contenido se reacomoda; con `transform` se estiraría. |
| `trip-edit-sheet.css` | `bottom` | La atribución del mapa acompaña a ese sheet para que nunca quede tapada; Leaflet la ubica con `bottom`. |

`--jp-dur-press` (80 ms) es la única duración por debajo del rango de respuesta: la escala al apretar tiene que verse antes de
que se levante el dedo.

Fuera del CSS: `ui/slideRows.ts` usa la Web Animations API con `SLIDE_MS = 160` (igual a `--jp-dur-feedback`), porque
`animate()` pide un número. Leaflet anima el mapa con su propia duración (`flyTo` de 0,8 s), ya apagada con movimiento
reducido (`animate: !reduced`).

## Qué habilita el flag

`VITE_FEATURE_MOTION_V2` (opt-in, `modules/motionFlag.ts`; en el servidor propio `FEATURE_MOTION_V2=true` en
`deploy/selfhost/.env` y `./scripts/update.sh`; en local `VITE_FEATURE_MOTION_V2=true npm run dev`). Todo pasa por
`runMotionTransition` (`modules/motion.ts`) y los estilos de `styles/motion-v2.css`, inertes sin el atributo
`data-motion-vt` en `<html>`.

| Dónde | Qué se ve | Tiempo | Lo que no cambia |
|---|---|---|---|
| Pestaña de día: páginas de ciudad del demo, vista de ciudad de `trip.html`, editor | La lista del día sale con un fundido corto y la nueva entra 8 px desde el lado de su pestaña. El resto de la página queda quieto. | sale en `feedback`, entra en `context` | Estado del botón, foco, anuncio para lector de pantalla y mapa: sincrónicos como antes. Un click por script (enlace profundo, reset del mapa) es instantáneo. |
| Parada soltada en otro lugar (ruta del editor) | Cada fila viaja a su nuevo lugar. | `context` | Subir/Bajar y las flechas siguen instantáneos (llegan en ráfaga; `slideRows.ts` explica por qué). Mismo anuncio y foco. |
| Sheet o diálogo que cierra la persona (botón, Escape, fondo) | El panel baja 24 px mientras se desvanece; el fondo atenuado vuelve con un fundido. | `enter` | La apertura ya animaba con CSS. `close()` desde código sigue instantáneo. El foco vuelve a quien lo abrió. |

Nunca corre con `prefers-reduced-motion: reduce`, sin `document.startViewTransition` (cae a un cambio instantáneo), con la
pestaña oculta o con el flag apagado: en esos casos el código hace exactamente lo de antes. Durante la transición
`::view-transition` lleva `pointer-events: none`, para que un segundo toque llegue a la página y no al snapshot; está
escrito, falta verlo en un teléfono (abajo).

## Cómo medir INP y jank en un teléfono real

Lo mismo con el flag apagado y encendido, cinco veces cada interacción, en un Android de gama media y en un iPhone:
cambiar de día en una ciudad, cambiar de día en el editor, soltar una parada y cerrar un sheet.

1. **INP.** Android: Chrome del teléfono conectado por USB, `chrome://inspect` en la computadora, panel Performance con
   "Live metrics": la fila Interactions da la duración de cada toque. En la consola, para cualquier navegador:
   `new PerformanceObserver((l) => l.getEntries().forEach((e) => console.log(e.name, Math.round(e.duration)))).observe({ type: 'event', durationThreshold: 16, buffered: true })`.
   Bueno: por debajo de 200 ms. La transición aplica el cambio un frame más tarde, así que la diferencia esperable entre
   apagado y encendido es de uno o dos frames; más que eso es una regresión.
2. **Jank.** Grabar en Performance mientras dura la transición: en la pista Frames no tiene que haber frames rojos ni
   amarillos, y en Main no tiene que aparecer Layout dentro de los 320 ms (sólo Paint y Composite). En iPhone, Safari de la
   Mac > Desarrollo > el teléfono > Timelines, "Rendering Frames" y "Layout & Rendering", con el mismo criterio.
3. **Movimiento reducido.** Activarlo en el sistema y repetir: ningún desplazamiento, cambios instantáneos.
4. Anotar mediana y máximo por interacción, modelo de teléfono y navegador. Con eso el dueño decide si encender el flag.

## Pendiente

- Capturas (sin navegador acá, escrito y sin correr): el skip link con foco en `index.html` y en una ciudad; la página de
  ciudad, `trip.html` en una ciudad, el editor en una ciudad y en la ruta, y un sheet abierto, a 390, 768, 1280 y 1920 px,
  claro y oscuro. Los cambios de duración (120 a 160 ms en el fundido entre páginas, 600 a 320 ms en la aparición de los
  widgets) no se ven en una captura.
- Videos con el flag encendido, en un teléfono: cambio de día (adelante y atrás), parada soltada, sheet cerrado con el
  botón y con Escape, y los mismos con movimiento reducido.
- Confirmar que un segundo toque durante la transición no se pierde (Chrome Android y Safari iOS).
- Medición de INP y jank de arriba, y la decisión del dueño de encender `FEATURE_MOTION_V2`.

## Inventario (antes de la migración, 2026-12-17)

Duración y curva originales, y a qué token pasaron. Las de color son la excepción de clase de la regla 3.

| Dónde | Qué anima | Antes | Ahora |
|---|---|---|---|
| `core.css` `body` | `background-color`, `color` (cambio de tema) | 0,4 s ease | `context`, `ease` |
| `core.css` `.btn` (base y `no-preference`) | colores; `scale` al apretar | 0,15 s ease; `press` | `feedback`; `press` |
| `core.css` `.textarea`, `.toast-close`, `.widget-link` | `border-color` / `color` | 0,15 a 0,2 s | `feedback` |
| `core.css` `.day-btn`, `.legend-item`, `.popup-link` | `background`, `border-color`, `color`, `box-shadow` | 0,2 s ease | `feedback`, `background-color` |
| `core.css` `.hotel-btn`, `.legend-action-btn`, `.calendar-btn` | colores y `transform` | 0,2 s ease | `feedback` |
| `core.css` `.loader::before` (`spin`) | `transform` en loop | 0,9 s ease-in-out | `loop`, `ease-inout` |
| `core.css` `.page-card`, `.widgets-section` (`fadeIn`) | `opacity` | 0,4 s; 0,6 s con 0,4 s de demora | `context`, `ease-out` (demora `context`) |
| `core.css` `.skip-link` | `top` | 0,2 s ease | `transform`, `enter`, `ease-out` |
| `core.css` `.toast--exiting` | `opacity` | 0,2 s ease | `enter`, `ease-in` |
| `core.css` `.overlay`, `.modal`, `.toast` | `opacity`, `translate` | `--jp-dur` | igual (alias de `enter`) |
| `core.css` View Transition entre páginas (`root`, `site-nav`, `site-map`) | fundido | `--jp-dur-fast` (120 ms) | alias de `feedback` (160 ms) |
| `core.css` `.map-gesture-hint` | `opacity` | 0,15 s ease-out | `feedback`, `ease-out` |
| `sheet.css` `.jp-sheet__panel`, `::backdrop` | `opacity`, `transform` | `var(--jp-dur, 200ms)` | `enter`, `ease-out` |
| `trip-edit.css` `.te-snackbar`, `.is-entering` | `opacity`, `translate` | `--jp-dur` | igual |
| `trip-edit-activity.css` `.te-act` (fila nueva resaltada) | `background-color` | 0,6 s ease | `calc(2 * context)` |
| `trip-edit-addplace.css` `.te-added` | `opacity` | 0,18 s ease-out | `enter`, `ease-out` |
| `trip-edit-reorder.css` modo reordenar (View Transition) | grupos | 160 ms ease-out | `feedback`, `ease-out` |
| `trip-edit-sheet.css` sheet anclado | `height`, `bottom` | `--jp-dur` | igual (excepción) |
| `trip-view.css` `.dest-tab`, `.trip-card` | colores | 0,15 s ease | `feedback` |
| `ai-planner.css` (chips, opciones, checks, medidor, paneles, View Transition del diálogo) | colores, `opacity`, `transform` | 0,12 a 0,22 s | `feedback`, `enter` |
| `auth-ui.css` `.onboarding-overlay` | `opacity` | 0,18 s ease-out | `enter`, `ease-out` |
| `account.css` `.loading-bar::before` | `transform` en loop | 0,9 s ease-in-out | `loop`, `ease-inout` |
| `landing.css` `.city-card` | colores, `box-shadow`, `transform` | 0,2 s ease | `feedback` |
| `map-focus.css` marcador atenuado | `opacity` | 0,15 s | `feedback` |
| `index.html` `.landing-btn` | colores | 0,15 s ease | `feedback` |
| `components/Navbar.ts`, `searchBarStyles.ts`, `searchPanelStyles.ts` | colores, `box-shadow`; spinner | 0,1 a 0,15 s; 0,8 s linear | `feedback`; `loop`, `linear` |
| `auth/AuthGuard.ts` barra de carga | `transform` en loop | 0,9 s ease-in-out | `loop`, `ease-inout` |
| `modules/motion.ts` (diálogo IA, cambio de parada en `tripDetail`) | View Transition | CSS de arriba | igual |
| `ui/slideRows.ts` | `transform` (WAAPI) | 160 ms ease-out | igual (ver Excepciones) |
| `nav.ts`, `cityPage.ts`, `trip-edit/app.ts` | scroll suave | `smooth` siempre | `smooth` sólo sin movimiento reducido |
