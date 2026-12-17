# Sistema de motion

Estado: tokens, reglas y migración hechos. Origen: anexo 01 (UX-05) y anexo 02 de la auditoría 2026-12-12, ficha 10 del
roadmap ("Sistema de motion"), `docs/practices/fluidity.md` regla 4. Tests: `frontend/tests/motion-tokens.test.ts`.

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

Fuera del CSS: `ui/slideRows.ts` usa la Web Animations API con `SLIDE_MS = 160` (igual a `--jp-dur-feedback`), porque
`animate()` pide un número. Leaflet anima el mapa con su propia duración (`flyTo` de 0,8 s), ya apagada con movimiento
reducido (`animate: !reduced`).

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
