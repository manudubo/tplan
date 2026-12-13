# Frontend: design system, componentes, i18n, auth del cliente, API client, HTML y build

El front tiene una base mejor que la media: tokens `--jp-*` con modo oscuro, i18n tipado con paridad garantizada por el compilador (2143 claves en en y es, 0 faltantes y 0 huérfanas medidas con script), auth del cliente muy robusta (tokens solo en memoria, PKCE S256, silent check acotado, señales entre pestañas sin datos) y un build con CSP por hashes, speculation rules y presupuesto de bundle. Los problemas no están en la base sino en los bordes, y son de tres familias.

1. **Accesibilidad visual.** El modo oscuro reutiliza el acento claro `#8fabe8` como relleno con texto blanco: 2,29:1, medido en Playwright sobre el día activo de una página de ciudad. El verde de éxito, los íconos blancos sobre markers amarillos o celestes y los números blancos sobre rojo también fallan 3:1 o 4,5:1. La búsqueda global no expone un combobox ARIA: las flechas mueven una selección que el lector de pantalla no ve.
2. **Deriva del sistema.** No hay `@layer`. Hay 59 `!important`, 11 tokens muertos, unos 188 `44px` literales en vez de `--jp-target` y 72 `font-size` en px crudos. Hay breakpoints con solapamiento off-by-one (640 contra 640) que dejan una banda de 600 a 640 px con la búsqueda a medio camino entre desktop y teléfono. El `theme-color` del manifest y del build no coincide con `--jp-bg`.
3. **Datos y textos.** Una tabla de la demo (`data/maps.ts`) se aplica a los viajes reales de los usuarios con un match parcial: "Check-in Hotel ..." abre el mapa de un hotel de Nagoya. Los países se muestran en inglés a usuarios en español. Plurales manuales en anuncios para lectores de pantalla ("1 locations"). Auth tiene un segundo sistema de mensajes fuera del catálogo tipado.

Recomendación de fondo: quedarse en **CSS nativo con `@layer`, tokens semánticos en OKLCH y Lightning CSS** como transformador (bajar nesting y generar fallbacks para el piso iOS 16 y Firefox 115). Descarto Tailwind 4: exige Safari 16.4, Chrome 111 y Firefox 128, por encima del piso declarado. La sección de Innovación propone, como mejora progresiva, View Transitions entre páginas, anchor positioning y Popover para la búsqueda, y temas derivados de la portada del viaje.

## Hallazgos

### Alto

#### DS-01. Modo oscuro: el acento claro se usa como relleno con texto blanco (2,29:1)
**Dónde:**
- `frontend/src/styles/core.css:859-863` (`.day-btn.active`)
- `core.css:1098-1102` (`.legend-action-btn:hover`), `core.css:1370-1373` (`.calendar-btn:hover`), `core.css:1491-1494` (`.popup-link:hover`)
- `frontend/src/modules/highlight.ts:28-29`: el `<mark>` de la búsqueda, con `background: var(--jp-accent)` y `color: var(--jp-white)` inline. Lo incluyo porque pinta con tokens de este sistema.
- Tokens en `core.css:268` (`--jp-accent: #8fabe8` en dark) y `core.css:245` (`--jp-white`).

**Por qué importa.** En claro, blanco sobre `#234a8f` da 8,58:1. En oscuro el mismo par pasa a blanco sobre `#8fabe8`, que da **2,29:1**. Falla WCAG 1.4.3 (4,5:1) en el texto del día seleccionado, que además es el control principal de la página de ciudad. Lo verifiqué con Playwright en `kyoto.html` con `colorScheme: 'dark'`: el computed de `.day-btn.active` es `rgb(143,171,232)` de fondo y `rgb(255,255,255)` de texto. Pasa lo mismo con la coincidencia resaltada en cada resultado de búsqueda y con los hovers de las acciones de mapa. El sistema ya tiene el token correcto, `--jp-accent-solid` (`#2f5bb0` en dark, 6,47:1 con blanco), pero estas reglas no lo usan.

**Cómo arreglarlo.** Separar "acento para texto o borde" de "acento para relleno", con un token de tinta encima:
```css
:root            { --jp-on-accent: #fff; }
[data-theme="dark"] { --jp-on-accent: #fff; } /* sobre accent-solid, 6.47:1 */

.day-btn.active,
.legend-action-btn:hover,
.calendar-btn:hover,
.popup-link:hover {
  background: var(--jp-accent-solid);
  border-color: var(--jp-accent-solid);
  color: var(--jp-on-accent);
}
```
En `highlight.ts`, cambiar el estilo inline por una clase (`mark.className = 'hl'`) y definir `.hl { background: var(--jp-accent-subtle); color: var(--jp-accent-text); }`, que da 7,4:1 en claro y 7,1:1 en oscuro. Además evita escribir estilos inline. Agregar un test de contraste de tokens (ver DS-09) que recorra pares `fondo/tinta` declarados.

**Esfuerzo:** S

#### DS-02. Otros fallos de contraste: verde de éxito, íconos blancos sobre markers y números blancos sobre rojo
**Dónde:**
- `core.css:186` `--jp-success: #34c759`, usado como relleno en:
  - `trip-edit-share.css:17`: el check del checklist, con `.te-check-mark` en `color: var(--jp-white)`.
  - `trip-view.css:429`: las barras `.trip-progress-bar > span` y `.trip-card-progress > span`.
- `frontend/src/components/searchPanelStyles.ts:58` (`.result-icon.has-color { color: white }`) sobre los fondos `--jp-marker-2/3/4/5`.
- `.te-num` con blanco sobre `#ff3b30`, en las reglas de numeración del editor.
- Colores de día de la demo en `frontend/src/data/itinerary.ts:13, 31, 42, 53, 64` (`#ff3b30`, `#ffcc00`, `#34c759`, `#5ac8fa`, `#007aff`).

**Por qué importa.** Medido con script ((entorno de la auditoría, no incluido), fórmula de luminancia relativa de WCAG 2.2):

| Par | Ratio | Mínimo | Criterio |
|---|---|---|---|
| Blanco / `#34c759` (check hecho) | 2,22 claro, 2,02 oscuro | 3:1 (ícono de estado) | 1.4.11 |
| `#34c759` / surface `#fffdf9` (barra de progreso) | 2,19 claro | 3:1 | 1.4.11 |
| Blanco / marker-3 `#ffcc00` (ícono en resultados) | 1,51 | 3:1 | 1.4.11 |
| Blanco / marker-5 `#5ac8fa` | 1,90 | 3:1 | 1.4.11 |
| Blanco / marker-2 `#ff9500` y marker-4 `#34c759` | 2,20 y 2,22 | 3:1 | 1.4.11 |
| Blanco / `#ff3b30` (`.te-num`, texto) | 3,55 | 4,5:1 | 1.4.3 |
| Blanco / `#007aff` (número de día 6 en la demo) | 4,02 | 4,5:1 | 1.4.3 |
| `--jp-hotel` `#ff9500` / surface (relleno de hotel en claro) | 2,16 | 3:1 si es el único indicador | 1.4.11 |

El propio `core.css:225-235` ya resolvió esto para los markers del mapa, con `--jp-marker-N-fg` (tinta `#1d1d1f` o blanco, la que pase). El panel de búsqueda y el editor no lo usan.

**Cómo arreglarlo.**
```css
/* core.css: dos verdes con roles distintos */
--jp-success:       #1e7a34;   /* relleno con blanco: 5.3:1 */
--jp-success-accent:#34c759;   /* solo decoración junto a texto */

/* searchPanelStyles.ts */
.result-icon.has-color { color: var(--marker-fg, var(--jp-text)); }
```
En `searchPanel.ts`, al pintar el ícono, setear `--marker-fg: var(--jp-marker-${n}-fg)` además del fondo. Para `.te-num`, usar `--jp-marker-1-fg` (`#1d1d1f`, 4,74:1). Las barras de progreso deberían agregar un borde de 1 px en `--jp-border-strong` o usar `--jp-success-text`.

**Esfuerzo:** S

#### DS-03. La búsqueda global no es un combobox accesible: las flechas mueven una selección invisible para el lector de pantalla
**Dónde:**
- `frontend/src/components/SearchBar.ts:105-118`: el input tiene `aria-controls` y `aria-autocomplete="list"`, pero no `role="combobox"`, `aria-expanded` ni `aria-activedescendant`.
- `SearchBar.ts:126`: `role="listbox"`.
- `frontend/src/components/searchPanel.ts:394, 451, 570, 582`: los `li` tienen `role="presentation"`.
- `searchPanel.ts:586`: las `a` tienen `role="option"`, pero sin `id`.
- `searchPanelStyles.ts:27`: `.search-result.selected` solo cambia el fondo.

**Por qué importa.** Lo verifiqué con Playwright a 599, 620 y 640 px. Después de escribir "kyo" y apretar flecha abajo, el foco sigue en `INPUT.search-input` con `aria-activedescendant=null` y `aria-expanded=null`. El usuario de lector de pantalla no se entera de qué resultado quedó elegido, ni de que la lista se abrió (WCAG 4.1.2 y 1.3.1; patrón "Combobox With Listbox Popup" del APG de WAI-ARIA 1.2). Además el listbox contiene encabezados de sección con `presentation` en vez de `role="group"` con nombre, y botones de alcance (scope-bar) dentro de un `listbox`: un listbox solo puede tener `option` o `group`. La selección visual es solo un cambio de fondo `surface-subtle` contra `surface`, que en claro son el mismo color (`#fffdf9`, en `core.css:164-166`), así que tampoco se ve sin lector de pantalla.

**Cómo arreglarlo.**
```html
<input role="combobox" aria-expanded="false" aria-controls="search-dropdown"
       aria-autocomplete="list" aria-activedescendant="">
<div id="search-dropdown" role="listbox" aria-label="…">
  <div role="group" aria-labelledby="g-cities">
    <div id="g-cities" role="presentation">Ciudades</div>
    <a role="option" id="opt-0" aria-selected="false">…</a>
  </div>
</div>
```
- Al abrir o cerrar, actualizar `input.setAttribute('aria-expanded', String(open))`.
- Al mover la selección, actualizar `input.setAttribute('aria-activedescendant', opt.id)` y `aria-selected` en la opción.
- Sacar la scope-bar fuera del `listbox`, por ejemplo a un `role="toolbar"` encima.
- Estilo de selección visible no solo por color:
  ```css
  .search-result[aria-selected="true"] {
    background: var(--jp-accent-subtle);
    box-shadow: inset 3px 0 0 var(--jp-accent);
  }
  ```

**Esfuerzo:** M

#### DS-04. `getMapsUrl` contamina los viajes reales con links de la demo (match parcial y prototipo de Object)
**Dónde:**
- `frontend/src/data/maps.ts:90-112`.
- Lo usan con datos de usuarios `frontend/src/modules/activityLinks.ts:20` (`resolveActivityMapsUrl`, usado por la página de viaje y la tarjeta Hoy) y `frontend/src/pages/tripDetail.ts:780` (hotel).

**Por qué importa.** La tabla es la planilla de la demo, pero se consulta para cualquier actividad u hotel de cualquier usuario, antes del fallback correcto (búsqueda de Google Maps por nombre y ciudad). Lo probé con una copia en scratch:

| Nombre de actividad | Resultado |
|---|---|
| `"Check-in Hotel"` | link del hotel de la demo en Nagoya (`hotelName.includes(key) \|\| key.includes(hotelName)`) |
| `"Check-in "` | link del primer hotel de la tabla |
| `"Check-in Ryokan Gion Hatanaka"` | link de "Gion" |
| `"constructor"`, `"toString"` | `function Object() { [native code] }` (`name in MAPS_URLS` mira el prototipo) |

Un viajero que toca "Ver en mapa" en su check-in termina en otro hotel. En una app de viaje, eso cuesta tiempo real. Además la demo misma tiene 4 entradas rotas por drift de nombres:
- `Hamarikyu Gardens` contra `Jardines Hamarikyu`
- `Templo Komyo-in` contra `Komyo-in Temple`
- `Hounokidaira Ski (day 2)` contra `(Day 2)`
- `Minoh Falls` sin uso

`Mont Deus Ski Park` y `Hounokidaira Ski Area` comparten la misma URL (`maps.ts:42-44`), probablemente un error de la planilla.

**Cómo arreglarlo.** Mover el link a los datos de la demo (`mapsUrl` en cada actividad de `itinerary.ts`, que el tipo `Activity` ya tiene) y borrar la búsqueda por nombre. Si se quiere conservar la tabla, solo para la demo y con coincidencia exacta:
```ts
const MAPS_URLS = new Map<string, string>([/* … */]);
export function getMapsUrl(name: string): string | null {
  return MAPS_URLS.get(name) ?? null;
}
// activityLinks.ts / tripDetail.ts: llamar a getMapsUrl solo si el viaje es la demo
```
Agregar un test que falle si algún nombre de `ITINERARY` no tiene URL.

**Esfuerzo:** S

### Medio

#### DS-05. El piso de navegadores declarado no se cumple en CSS, y el chequeo de piso no lo detecta
**Dónde:**
- `frontend/package.json:35-45`: el browserslist declara iOS y Safari ≥16, Chrome ≥100, Firefox ≥115 y Samsung ≥20.
- 32 usos de `:has()` en 12 hojas, entre ellos:
  - `share-sheet.css:30`: el foco de las opciones de compartir.
  - `ai-planner.css:294`: el estado elegido de los chips.
- 18 de `color-mix()`, entre ellos `core.css:247` (`--jp-accent-border`).
- `@container` en `trip-edit-activity.css:30` y siguientes, `trip-edit-reorder.css:38` y `trip-edit-transit.css:29`.
- Un solo `@supports`, en `core.css:2278`.
- `frontend/scripts/check-browser-floor.mjs:17`: solo valida que esbuild pueda parsear con ese target.

**Por qué importa.** Soporte de cada función contra el piso:

| Función | Soporte | Afuera del piso |
|---|---|---|
| `:has()` | Chrome 105, Safari 15.4, Firefox 121 | Firefox 115 a 120 |
| `color-mix()` | Chrome 111, Safari 16.2, Firefox 113 | Chrome 100 a 110, Samsung 20, iOS 16.0 y 16.1 |
| Container queries | Chrome 105, Safari 16, Firefox 110 | Chrome 100 a 104 |

En esos navegadores, una regla con `:has()` en una lista de selectores se descarta entera. Así, en Firefox 115 ESR las opciones de compartir pierden el indicador de foco (`share-sheet.css:30`) y los chips del planificador no muestran cuál está elegido (`ai-planner.css:294`). Es un fallo de WCAG 2.4.7 solo en esos navegadores. `check-browser-floor.mjs` da una falsa garantía: esbuild no "baja" selectores ni funciones de color, solo detecta sintaxis que no sabe imprimir.

**Cómo arreglarlo.** Elegir una de dos:
- **(a)** Subir el piso a lo que el CSS realmente usa: Safari 16.2, Chrome 111, Firefox 121. Es el camino honesto; el tráfico de Firefox 115 ESR es mínimo.
- **(b)** Usar Lightning CSS como transformador con los mismos targets, para que genere fallbacks de `color-mix`/`oklch`, y envolver los estados críticos en alternativas sin `:has()`:
  ```css
  .share-option input:focus-visible + .share-option-title { outline: var(--jp-focus-ring); }   /* base */
  @supports selector(:has(*)) {
    .share-option:has(input:focus-visible) { outline: var(--jp-focus-ring); }
  }
  ```

En los dos casos, cambiar el test de piso para que use `browserslist` con la base de datos de `caniuse-lite`, por ejemplo con `lightningcss` y su opción `targets` más `errorRecovery: false`, o con el plugin `doiuse` de stylelint.

**Esfuerzo:** M

#### DS-06. Breakpoints con solapamiento: en la banda de 600 a 640 px la búsqueda se abre como un dropdown sin botón de cerrar
**Dónde:**
- `frontend/src/components/SearchBar.ts:142` (`max-width: 599px`, el sheet de teléfono).
- `searchBarStyles.ts:198` (`max-width: 599px`).
- `searchBarStyles.ts:52` y `BottomNav.ts:17` (`max-width: 640px`, la barra inferior y el colapso del header).
- En todas las hojas hay 17 `max-width: 640px` contra 5 `min-width: 640px`, 9 `max-width: 639px` contra 3 `min-width: 641px`, y 8 `max-width: 480px` contra 2 `min-width: 481px`.

**Por qué importa.** Lo verifiqué con capturas en Playwright:
- **A 599 px**, la búsqueda abierta desde la barra inferior es una hoja a pantalla completa, con botón de cerrar y ayuda de teclado.
- **A 620 y 640 px**, el header ya colapsó y la barra inferior se muestra, pero la búsqueda se abre como el dropdown de desktop: queda pegado arriba (y=0), sin botón de cerrar y con la página visible detrás. En esa banda (teléfonos grandes en horizontal y tablets chicas partidas) solo se cierra con Escape, que en touch no existe.
- **A exactamente 640 px** se aplican a la vez las reglas `max-width: 640px` y `min-width: 640px`.

Es un bug de clase: hay umbrales en 599, 600, 639, 640 y 641 que intentan ser el mismo.

**Cómo arreglarlo.** Un solo par de breakpoints como tokens. Las custom media de Media Queries 5 hoy necesitan un transformador; Lightning CSS las soporta con `drafts.customMedia`:
```css
@custom-media --phone (width < 640px);
@custom-media --wide  (width >= 640px);
```
Sin transformador, usar el truco `max-width: 639.98px` y `min-width: 640px` en todos lados. La sintaxis de rango (`width < 640px`) es Safari 16.4+, fuera del piso iOS 16. Unificar `SearchBar.ts:142` con `BottomNav.ts:17`: el sheet de teléfono tiene que aparecer cuando aparece la barra inferior, con la misma condición, incluida la de orientación de `searchBarStyles.ts:52`.

**Esfuerzo:** S

#### DS-07. Indicadores de foco débiles e inconsistentes
**Dónde:**
- `core.css:584-606`: `.form-group input` y `.input` tienen `outline: none`, y en foco solo cambia `border-color` en un borde de 1 px.
- `trip-edit-activity.css:122` (`.te-act-name:focus`) y `ai-planner.css:339-340` (`.ai-name-input`).
- Variantes de anillo:
  - `trip-edit-share.css` (`summary:focus-visible` con `2px solid var(--jp-text)`)
  - `trip-edit-sheet.css` (offset -2)
  - `trip-edit-addplace.css`
  - `searchPanelStyles.ts` (`.search-result:focus`, `.link-btn`)
  - el resto usa `--jp-focus-ring`
- 17 `outline: none`. Varios son legítimos en contenedores que reciben foco programático (`today-now.css:6`, `change-queue.css:8`, `trip-edit.css:300`).

**Por qué importa.** Un cambio de color en un borde de 1 px entre `--jp-border-strong` (`rgba(20,17,15,.14)`) y el acento es un indicador muy débil. Técnicamente cumple 2.4.7 (AA), pero no se acerca a 2.4.13 Focus Appearance (AAA de WCAG 2.2: perímetro de 2 px y 3:1 contra el estado sin foco). En campos de formulario es justo donde más se navega con teclado. La mezcla de cuatro estilos de anillo rompe la predictibilidad.

**Cómo arreglarlo.** Un solo patrón de foco, aplicado en la capa `base` (ver la propuesta de `@layer`):
```css
@layer base {
  :where(input, textarea, select, [contenteditable]):focus-visible,
  :where(a, button, summary, [tabindex]):focus-visible {
    outline: var(--jp-focus-ring);
    outline-offset: var(--jp-focus-offset);
  }
  :where(input, textarea, select):focus-visible { outline-offset: 0; border-color: var(--jp-accent); }
}
```
Borrar las variantes locales y dejar `outline: none` solo en contenedores con `tabindex="-1"`. Esos conviene cambiarlos a `:focus:not(:focus-visible)`.

**Esfuerzo:** S

#### DS-08. Arquitectura de la cascada: sin `@layer`, 59 `!important` y reglas parchadas por duplicado
**Dónde:**
- Ninguna hoja de `src/styles` declara `@layer`; lo confirmé con grep.
- Los `!important` se reparten así: `core.css` 24 (entre ellos `core.css:1417-1426` y `1511-1519`, que pisan Leaflet), `print.css` 15, `print-doc.css` 9, `map.css` 5, `itinerary-rows.css` 2, y uno en cada una de `ai-planner`, `map-focus`, `trip-docs`, `trip-edit` y `trip-save`.
- Hay duplicados v1/v2 en `today-now.css`: `.today-now` (líneas 5 y 37), `.today-places` (15 y 47), `.today-place` (16 y 48) y `.today-place-link` (19 y 50), parchados por la sección "UX redesign v2" (línea 30). Ya informé duplicados equivalentes entre `core.css` y `trip-view.css`.
- CSS muerto en `landing.css:36` (`.city-card::before` con `content: none`).

**Por qué importa.** Sin capas, el orden de import y la especificidad son el único mecanismo de prioridad, y por eso aparecen `!important` y redefiniciones "v2" que pisan las "v1". Cada parche sube el costo del siguiente cambio, y hoy no hay forma de saber qué regla gana sin abrir DevTools. Los `!important` contra Leaflet son entendibles (estilos inline de la librería), pero con capas se resuelven poniendo el CSS de Leaflet en una capa baja.

**Cómo arreglarlo.**
```css
/* entrada única, primera línea de cada página */
@layer reset, vendor, tokens, base, layout, components, utilities, overrides;
@import url('leaflet/dist/leaflet.css') layer(vendor);
```
- Migrar por hoja: `core.css` se parte en `tokens`, `base` y `components`, y cada pantalla va a `components`.
- Los parches de impresión van a `overrides` dentro de `@media print`, sin `!important`. Los `!important` contra estilos inline de Leaflet se quedan, son el único caso legítimo.
- Fusionar las dos versiones de `today-now.css` y borrar la v1.

Soporte de `@layer`: Safari 15.4, Chrome 99 y Firefox 97, todos dentro del piso.

**Esfuerzo:** M

#### DS-09. Tokens: muertos, no definidos y valores crudos que los esquivan
**Dónde:**
- **11 tokens definidos y nunca leídos** (con script sobre `src/**/*.{css,ts,html}` y `*.html`): `--jp-accent-hover`, `--jp-blur`, `--jp-blur-strong`, `--jp-directions`, `--jp-gradient-glass`, `--jp-gradient-shine`, `--jp-optional-bg`, `--jp-shadow-glass`, `--jp-shadow-glass-hover`, `--jp-shadow-sm` y `--jp-text-display`. Están en `core.css:163-287`, restos del skin "glass".
- **Leídos y nunca definidos** (sobreviven por el fallback): `--jp-surface-2` (`trip-edit.css:587, 597`) y `--jp-danger-text` (`change-queue.css:16`).
- **Valores crudos:**
  - unos 188 `44px` literales contra `var(--jp-target)` (el más alto, `trip-edit-activity.css` con 30)
  - 72 `font-size` en px fuera de la escala (`trip-edit.css` 29, `trip-edit-activity.css` 20, `trip-edit-share.css` 7)
  - 12 `z-index` numéricos pese a la escala `--jp-z-*`
  - 38 colores crudos fuera del bloque de tokens (17 son de `print.css`, que es legítimo)
- El patrón `min-height:44px; min-width:44px; white-space:normal; text-align:center; line-height:1.2` está repetido unas 8 veces (change-queue, today-now, trip-docs, offline-trip, trip-save).
- `--jp-surface`, `--jp-surface-raised` y `--jp-surface-subtle` valen lo mismo en claro (`#fffdf9`, `core.css:164-166`). Por eso cualquier estado que dependa de "subtle contra surface" es invisible (ver DS-03).

**Por qué importa.** Los tokens muertos confunden a quien diseña, porque sugieren que hay blur y sombras disponibles. Los no definidos ocultan errores de nombre. Los literales hacen que cambiar el tamaño mínimo de target o la escala de texto sea una búsqueda y reemplazo manual sobre 30 hojas.

**Cómo arreglarlo.**
- Un test de tokens en CI que falle con tokens no definidos, con tokens sin uso y con `font-size`, `z-index` o `44px` literales fuera de una lista de excepciones. El script de este informe sirve de base: regex `var\(--x` contra `--x:`.
- Stylelint con `declaration-property-value-disallowed-list` para `font-size: /px$/` y `z-index: /^\d/`.
- Extraer el patrón repetido a una utilidad:
  ```css
  @layer utilities { .u-target { min-block-size: var(--jp-target); min-inline-size: var(--jp-target); } }
  ```
- Definir `--jp-surface-subtle` distinto de `--jp-surface` en claro, por ejemplo `#f9f6f1`.

**Esfuerzo:** M

#### DS-10. Tema: el color de la barra del navegador y del manifest no coincide con el fondo, el toggle pierde "sistema" y el título instalado es de la marca vieja
**Dónde:**
- `frontend/build/mobileMetaPlugin.ts:14-15, 22, 61-62`: `#f5f5f7` y `#000`. El comentario cita `main.css`, que no existe.
- `frontend/public/manifest.json:9-10`: `background_color` y `theme_color` en `#f5f5f7`.
- `core.css:163, 258`: `--jp-bg` es `#f6f3ee` en claro y `#121214` en oscuro.
- `mobileMetaPlugin.ts:24`: `APP_TITLE = 'Japan 2026'`, que va a `apple-mobile-web-app-title` (`mobileMetaPlugin.ts:68`).
- `frontend/src/components/Navbar.ts:473, 525`: el toggle binario claro/oscuro, con `aria-label` "Toggle theme" que pisa el `sr-label`.

**Por qué importa.**
- La franja del navegador y la splash de la PWA quedan en un gris azulado o negro puro que no es el papel cálido de la app: se ve una "costura" arriba en iOS y Android.
- Al instalar en iOS, el ícono se llama "Japan 2026".
- El toggle del header solo alterna claro y oscuro, mientras que el footer y el perfil ofrecen "sistema": tocar el toggle una vez fija el tema para siempre sin camino visible de vuelta.
- El `aria-label` fijo anula el texto que dice a qué tema se cambia, así que el lector de pantalla no anuncia el estado (4.1.2).
- Los SVG del toggle no tienen `aria-hidden`.

**Cómo arreglarlo.**
```ts
// mobileMetaPlugin.ts
export const THEME_COLOR_LIGHT = '#f6f3ee'; // = --jp-bg (core.css:163)
export const THEME_COLOR_DARK  = '#121214'; // = --jp-bg dark (core.css:258)
export const APP_TITLE = 'TPlan';
```
- En el manifest, usar los mismos valores.
- Mejor: generar los dos desde los tokens en build, con un test que compare el valor de `--jp-bg` parseado de `core.css`.
- En el toggle, sacar el `aria-label` y dejar que el `sr-label` nombre la acción, o usar `aria-pressed`.
- Ofrecer un menú de tres estados (claro, oscuro, sistema) o un tercer estado en el ciclo.
- Actualizar `meta[name=theme-color]` en runtime cuando el usuario elige un tema distinto del sistema.

**Esfuerzo:** S

#### DS-11. Plurales armados a mano y concordancia rota en textos que leen los lectores de pantalla
**Dónde:**
- `frontend/src/i18n/catalog/en/trip.ts:137` (`'Current temperature {n} degrees'`) y `trip.ts:138` (`'High on {date}: {n} degrees'`).
- `trip.ts:41` (`'Map of {name} loaded with {n} locations'`) y `trip.ts:87` (`'Showing {day}: {n} locations'`).
- `en/site.ts:75` (`demo.showingDay`) y `en/mapText.ts:19` (`'Overview map loaded with {n} cities'`).
- Los pares en `catalog/es/*`.
- `trip.ts:70-73` (`tripPage.missingLocations`).

**Por qué importa.** Son strings planos con `{n}` y sin formas de plural: producen "1 degrees", "1 locations" y "1 cities", y lo mismo en es ("1 ubicaciones"). Varios son anuncios `aria-live` al cargar el mapa, así que el error se escucha en cada visita. `missingLocations` sí tiene `one`/`other`, pero la forma se elige por `{n}` cuando el sustantivo concuerda con `{total}`: "1 of 5 city has no location yet". En 65 claves el plural está bien resuelto con `Intl.PluralRules`, así que es un descuido puntual y no de arquitectura.

**Cómo arreglarlo.** Pasar a `plural()` las 6 claves y reescribir `missingLocations` para que no dependa de dos números:
```ts
'tripPage.mapLoaded': { one: 'Map of {name} loaded with {n} location', other: 'Map of {name} loaded with {n} locations' },
'tripPage.missingLocations': { one: '{n} city has no location yet (of {total}) and is not on the map.',
                               other: '{n} cities have no location yet (of {total}) and are not on the map.' },
```
Para la temperatura, usar `Intl.NumberFormat(tag, { style: 'unit', unit: 'celsius' })`, que además resuelve "°C" contra "grados" por idioma. Agregar al script de paridad una regla: un valor con `{n}` que no sea objeto plural falla.

**Esfuerzo:** S

#### DS-12. Auth tiene su propio sistema de mensajes fuera del catálogo tipado, con errores de tono, y un componente muerto en inglés
**Dónde:**
- `frontend/src/auth/authMessages.ts:10-234`: 116 claves por idioma, `as const`, con la paridad controlada solo por un test.
- `authMessages.ts:214`: "Si alguna vez **inicias** sesión", tuteo en una app con voseo.
- `authMessages.ts:227`: `pwChangeCancel` es "Cancel" en en y "Volver" en es.
- `authMessages.ts:137`: "servicio de **acceso**" contra "servicio de inicio de sesión" en el resto.
- `authMessages.ts:169`: "¡Bienvenido!", masculino genérico.
- `frontend/src/auth/AuthGuard.ts:1-155`: `<auth-guard>` sin ningún uso en `src` ni en los HTML (grep). Tiene textos hardcodeados en inglés ("Checking authentication…", "Retry"), colores de fallback del skin viejo (`#0071e3`, `#ff3b30`), una animación infinita sin `prefers-reduced-motion` y un error sin `role="alert"`.

**Por qué importa.** Dos sistemas de i18n tienen el doble de reglas, y el tipado de paridad, que es la mejor parte del i18n principal, no cubre auth. El tuteo y el "Cancel"/"Volver" son el tipo de inconsistencia que el catálogo principal ya evita. `AuthGuard` es código muerto que confunde y que alguien puede reusar creyendo que está al día.

**Cómo arreglarlo.**
- Mover las 116 claves a un área `auth` del catálogo (`catalog/en/auth.ts`, `catalog/es/auth.ts` tipado contra en) y dejar `authText` como fachada sobre `t()`.
- Corregir:
  - "Si alguna vez iniciás sesión"
  - `pwChangeCancel: 'Cancelar'`
  - "servicio de inicio de sesión"
  - "¡Te damos la bienvenida!" o "Correo verificado. Ya podés seguir."
- Borrar `AuthGuard.ts`.

**Esfuerzo:** M

#### DS-13. Datos sin localizar: países en inglés, fechas y etiquetas de la demo armadas a mano, e inglés con reloj del navegador
**Dónde:**
- `frontend/src/data/countries.ts:80-136`: 249 nombres en inglés, ordenados con `localeCompare(…, 'en')`.
- `frontend/src/data/itinerary.ts:9, 99, 123, 167, 237, 283, 307, 330` (`dates`) y `itinerary.ts:12` y siguientes (`label`): `dates: "22 Feb – 1 Mar 2026"` y `label: "Sun 22"`.
- Nombres mezclados: "Palacio Imperial", "Santuario Hie", "Explorar Nagoya", "Recorrer Hakone", "Museos de Arte" y "~75 USD con equipo", junto a notas en inglés.
- `frontend/src/i18n/format.ts:13-15`: `dateLocale()` devuelve `undefined` en inglés, así que se usa el default del navegador, con posible formato en-US y 12 h, mientras el resto del app usa en-GB.
- `frontend/src/data/tiles.ts:146`: "Data from" sin traducir.

**Por qué importa.** Un usuario en español elige el país de su viaje en una lista en inglés ("Japan (JP)"), y el orden alfabético no es el de su idioma: "Türkiye" y "Czechia" no están donde los busca. La demo se ve mitad en castellano y mitad en inglés en cualquiera de los dos idiomas. Las fechas y los días de la semana no siguen el idioma elegido. La interfaz en inglés muestra horas en 12 o 24 h según el navegador, mientras las fechas siguen en-GB.

**Cómo arreglarlo.**
```ts
// countries.ts: el dato es el código; el nombre lo da el runtime
const names = new Intl.DisplayNames([intlLocale()], { type: 'region', fallback: 'code' });
const collator = new Intl.Collator(intlLocale());
export const countries = () => CODES.map((code) => ({ code, name: names.of(code)! }))
  .sort((a, b) => collator.compare(a.name, b.name));
```
`Intl.DisplayNames` está desde Safari 14.1 y Chrome 81, dentro del piso. Lo mismo para monedas (`type: 'currency'`) en el presupuesto.
- En la demo, derivar `label` y `dates` de las claves ISO con `formatDay` y `Intl.DateTimeFormat.formatRange`, y llevar nombres y notas a un solo idioma, o a claves de catálogo.
- `dateLocale()` debería devolver siempre `intlLocale()`.

**Esfuerzo:** M

#### DS-14. API client: sin timeout por defecto, preflight innecesario en GET públicos, rutas sin codificar y errores sin tipo
**Dónde:**
- `frontend/src/api/client.ts:68-71`: `Content-Type: application/json` en toda request, incluido el GET.
- `client.ts:179-184`: `fetch` sin `signal` salvo que el llamador lo pase. Nueve módulos crean su propio `AbortController`, y `modules/boundedFetch.ts` ya resuelve el presupuesto de tiempo, pero `request()` no lo usa.
- Rutas sin `encodeURIComponent`: `client.ts:252` (`getTrip`), `275` (`updateTrip`), `318` (`revokeTripShare`), `323` (`deleteTrip`), `597` (`getPublicTrip`) y todos los `/trips/${tripId}/destinations/${destId}…`. En cambio `client.ts:291, 296, 301, 350` (cover, passkeys), `budgetApi.ts:171` y `calendarApi.ts:218` sí codifican.
- `client.ts:235-237`: un sobre con `success: false` lanza `Error` genérico en vez de `ApiError`.
- `client.ts:305-312`: `getPublicCoverBlob` sin timeout.

**Por qué importa.**
- Un backend que acepta la conexión y no responde deja loaders girando hasta el timeout del navegador, que son minutos. La pantalla offline existe pero no se activa por esa vía.
- `Content-Type: application/json` en un GET sin cuerpo convierte una request simple en no simple, y `getPublicTrip` (sin auth) paga un preflight CORS extra en el primer render de un viaje compartido, que es justo la página que ve alguien nuevo.
- La codificación inconsistente: `getPublicTrip(slug)` toma el slug de la URL, y un slug con `/` o `?` cambia de endpoint. El riesgo es bajo porque no hay token, pero es un error de forma.
- El `Error` genérico rompe el `instanceof ApiError` de los llamadores.
- Sobre ETag: el cliente ya manda `If-Match` con la versión (bien), pero no usa `If-None-Match` en lecturas, una oportunidad para la tarjeta "Hoy" y la recarga del dashboard.

**Cómo arreglarlo.**
```ts
const DEFAULT_TIMEOUT_MS = 15_000;
const headers: Record<string, string> = {};
if (options.rawBody) headers['Content-Type'] = options.rawBody.type;
else if (body !== undefined) headers['Content-Type'] = 'application/json';

const timeout = AbortSignal.timeout?.(DEFAULT_TIMEOUT_MS);  // Safari 16, Chrome 103: con fallback
const signal = options.signal && timeout ? AbortSignal.any?.([options.signal, timeout]) ?? options.signal : (options.signal ?? timeout);

const seg = encodeURIComponent; // y usar `/trips/${seg(tripId)}` en todas las rutas
if (!envelope.success) throw new ApiError(response.status, envelope.code ?? 'unknown', envelope.error);
```
`AbortSignal.any` es Chrome 116 y Safari 17.4, así que hace falta un pequeño combinador para el piso; `boundedFetch.ts` ya tiene el patrón. Para ETag, devolver `ETag` en `GET /trips/:id` desde el backend y guardar `{etag, data}` en el cache existente (`tripCache`).

**Esfuerzo:** M

#### DS-15. El presupuesto de bundle ya no limita nada
**Dónde:** `frontend/build/bundle-budget.json:1-37`, con su campo `note` de 144.947 caracteres (140 entradas "Raised", 8 "Lowered" y 3 sin aprobar), y `frontend/build/bundleBudget.ts:1-127`.

**Por qué importa.** El total de JS gzip pasó de 185 KB a 482 KB. `trip-edit` sola pesa 185.760 B gzip, tanto como todo el sitio cuando se fijó el presupuesto. Cada subida quedó registrada como "Raised" en un string. Un presupuesto que se sube en cada PR documenta el crecimiento pero no lo frena. En el teléfono de gama media con 4G que la app tiene como público (uso en viaje), 480 KB de JS gzip son varios segundos de parseo.

**Cómo arreglarlo.**
- Mover las notas a un `CHANGELOG` aparte y dejar en el JSON solo números.
- Fijar un techo global (por ejemplo 300 KB gzip para la ruta crítica de `trip.html`) que no se pueda subir sin cambiar un segundo archivo con aprobación explícita.
- Medir con `rollup-plugin-visualizer` qué hay en `trip-edit`. Candidatos probables: MapLibre o Leaflet cargados de forma estática, catálogos en y es (ver DS-24) y dompurify en rutas que no lo necesitan.

**Esfuerzo:** M

#### DS-16. Web Components: re-render con innerHTML, estilos duplicados por instancia y registro sin guard
**Dónde:**
- `frontend/src/components/BottomNav.ts:71`: `shadow.innerHTML` en cada cambio de sesión.
- `BottomNav.ts:200`: un `MutationObserver` sobre `style` de `<html>`.
- `Navbar.ts:554`: `customElements.define('travel-nav', …)` sin `customElements.get`, a diferencia de `BottomNav`.
- `Navbar.ts:217, 371, 385`: el patrón sr-only copiado tres veces con `clip: rect()`, que está deprecado.
- `Navbar.ts:494`: `href` con `dest.tripId` sin codificar dentro de un template de `innerHTML`.
- `<style>` dentro de cada shadow root en `BottomNav.ts`, `Navbar.ts`, `SearchBar.ts` y `searchBarStyles.ts`.

**Por qué importa.**
- Reescribir el shadow root entero cuando cambia la sesión destruye el elemento con foco: si el usuario estaba sobre "Mi cuenta" cuando la sesión se revalida, el foco vuelve a `<body>` (WCAG 2.4.3).
- Un `define` sin guard tira `NotSupportedError` si el módulo se evalúa dos veces (HMR o dos entradas), y rompe la navegación.
- `clip` está deprecado en CSS Masking.
- El `href` sin codificar es una inyección de atributo de bajo riesgo: `tripId` viene del servidor, pero la plantilla no lo trata como dato.

**Cómo arreglarlo.**
```ts
const sheet = new CSSStyleSheet(); sheet.replaceSync(STYLES);      // una vez por módulo
this.shadow.adoptedStyleSheets = [sheet];                            // Safari 16.4+: fallback <style> si no existe
if (!customElements.get('travel-nav')) customElements.define('travel-nav', TravelNav);
```
- Actualizar solo los nodos que cambian (texto y `href` del ítem de cuenta) en vez de `innerHTML`.
- Para el sr-only, usar `clip-path: inset(50%)` y extraerlo a una hoja compartida adoptada.
- Construir el link con `new URL('trip.html', location.href)` y `searchParams.set('tripId', …)`.

`adoptedStyleSheets` es Safari 16.4, así que necesita fallback para iOS 16.0 a 16.3.

**Esfuerzo:** M

#### DS-17. CSP: estilos inline permitidos, sin Trusted Types y sin reporte
**Dónde:** `frontend/build/cspPlugin.ts:170` (`"style-src 'self' 'unsafe-inline'"`). No hay `require-trusted-types-for`, `upgrade-insecure-requests` ni `report-to` en la política, que se arma entre `cspPlugin.ts:150` y `cspPlugin.ts:240` aproximadamente. Los HTML la llevan en `<meta>`.

**Por qué importa.**
- `script-src` está muy bien cerrado con hashes. `style-src 'unsafe-inline'` deja abierta la exfiltración por CSS ante una inyección de marcado, con selectores de atributo y `background:url()` hacia hosts permitidos en `img-src`.
- La app usa mucho `innerHTML` con plantillas (componentes, B3 del informe anterior). Trusted Types convertiría cualquier asignación peligrosa nueva en un error visible en Chromium.
- Sin reporte, no hay forma de enterarse de violaciones en producción.

Una política en `<meta>` no admite `report-to` ni `frame-ancestors`: hace falta cabecera HTTP desde el host, aunque GitHub Pages no lo permite.

**Cómo arreglarlo.**
- Hoy:
  - agregar `upgrade-insecure-requests`
  - mover los `<style>` inline de los HTML a archivos con hash, con `style-src-elem 'self' 'sha256-…'`
  - dejar `style-src-attr 'unsafe-inline'` solo si hace falta para Leaflet (CSP3 separa elementos de atributos)
- Como experimento, `require-trusted-types-for 'script'` en modo `Content-Security-Policy-Report-Only` en un build de preview, con una política `default` que pase por DOMPurify, que ya es dependencia.
- Si algún día hay un host con cabeceras, `report-to`.

**Esfuerzo:** M

### Bajo

#### DS-18. Carga de fuentes: cuatro pesos estáticos de Inter, sin fallback métrico para Instrument Serif y una dependencia sin uso
**Dónde:**
- `frontend/src/assets/fonts/inter/*.woff2`: 8 archivos, 4 pesos × latin y latin-ext. Latin suma unos 97 KB y latin-ext unos 143 KB.
- `frontend/index.html:18-19`: preload de 400 y 600.
- `core.css:6-8`: `Inter Fallback` con `size-adjust: 107.64%`. Instrument Serif no tiene equivalente, en `core.css:89` y siguientes.
- `frontend/package.json`: `@fontsource` en devDependencies sin uso.

**Por qué importa.** Cuatro archivos estáticos por subset cuando la familia tiene versión variable. Una sola Inter variable con `wght` de 400 a 700, subset latin, ronda los 70 KB según el subset; conviene medirla. Ahorra requests, permite pesos intermedios y deja jugar con `font-variation-settings` (ver Innovación). El título display en Instrument Serif hace un salto de layout (CLS) al cargar, porque no tiene un `@font-face` de fallback con `size-adjust`, `ascent-override` y `descent-override` sobre Georgia.

**Cómo arreglarlo.**
```css
@font-face { font-family: 'Inter'; src: url(inter-latin-var.woff2) format('woff2-variations');
             font-weight: 400 700; font-display: swap; unicode-range: U+0000-00FF, …; }
@font-face { font-family: 'Instrument Serif Fallback'; src: local('Georgia');
             size-adjust: 92%; ascent-override: 98%; descent-override: 26%; } /* calibrar con fontaine/capsize */
--jp-font-display: 'Instrument Serif', 'Instrument Serif Fallback', Georgia, serif;
```
Quitar `@fontsource` de `package.json`.

**Esfuerzo:** S

#### DS-19. El hero es un dibujo de líneas servido como foto raster en siete archivos y con `will-change` permanente
**Dónde:**
- `frontend/public/landing-photo-v4-*.{avif,webp,jpg}`: de 27 KB a 114 KB, 7 archivos.
- `frontend/index.html:13-15`: tres preloads con `fetchpriority="high"`.
- `index.html:79`: el comentario dice "photo".
- `index.html:139`: `will-change: transform, opacity` permanente.

**Por qué importa.** La imagen es un mapa topográfico de líneas sobre fondo claro (lo inspeccioné). Como SVG pesaría unos pocos KB, escalaría sin buckets, podría pintarse con `currentColor` y tokens (y adaptarse al modo oscuro sin un segundo archivo), y dejaría de competir con el CSS y las fuentes por el ancho de banda del LCP. `will-change` permanente reserva una capa de composición durante toda la vida de la página.

**Cómo arreglarlo.** Vectorizar el hero en SVG, inline o como `<img>` con `fetchpriority="high"`, y teñirlo con `stroke: var(--jp-accent)`. Aplicar `will-change` solo durante la animación de entrada, o borrarlo: las animaciones de `transform` y `opacity` ya se componen.

**Esfuerzo:** S

#### DS-20. Targets táctiles por debajo del recomendado en controles secundarios
**Dónde:**
- `trip-edit-transit.css:17` (`.te-transit-edit`, 36 px) y `trip-edit-transit.css:26` (summary `.te-transit-more`, 36 px, además a 13 px en `--jp-text-tertiary`).
- `searchPanelStyles.ts:188` (`.link-btn`, 28 px).

**Por qué importa.** Todos pasan el mínimo AA de 24×24 (WCAG 2.5.8); lo verifiqué en Playwright, sin targets menores de 24 px en la página de ciudad. Pero en una app que se usa caminando y con una mano, el estándar del propio sistema es `--jp-target: 44px` (2.5.5 AAA, HIG de Apple y Material).

**Cómo arreglarlo.** Llevarlos a `var(--jp-target)` en `(pointer: coarse)`:
```css
@media (pointer: coarse) { .te-transit-edit, .te-transit-more > summary, .link-btn { min-block-size: var(--jp-target); } }
```

**Esfuerzo:** S

#### DS-21. HTML y manifest: metadatos incompletos o inconsistentes
**Dónde:**
- `frontend/public/manifest.json:12` dice `"lang": "en"`, pero los shortcuts de `manifest.json:33-36` están en español ("Hoy", "Mis viajes", "Nuevo viaje"). No hay `screenshots` ni ícono `monochrome`.
- Páginas de ciudad, por ejemplo `frontend/kyoto.html:55`: el botón `hotel-btn` muestra solo "H" con `title`, sin `aria-label`. El `title` no es un nombre accesible confiable en táctil.
- Páginas de ciudad sin favicon. Un `tablist` de días sin `tabpanel` asociado (`role="tab"` y `aria-selected` verificados en Playwright).
- Fechas de la demo: 2027 en `index.html` y 2026 en las páginas de ciudad y en `itinerary.ts`.

**Por qué importa.**
- El sistema operativo muestra los shortcuts en español a un usuario en inglés.
- Sin `screenshots`, Chrome Android muestra el diálogo de instalación pobre.
- El botón "H" se anuncia como "H, botón".
- Un `tablist` sin paneles promete un patrón de teclado (flechas) que no se cumple.

**Cómo arreglarlo.**
- Shortcuts en inglés y un `manifest.es.json` si se quiere localizar. Agregar `screenshots` (narrow y wide) y un `monochrome` 512.
- `aria-label` desde el catálogo en `hotel-btn`.
- O tabpanel real con `aria-controls`, o bajar a botones con `aria-pressed`.
- Unificar el año de la demo, o mejor derivarlo de `itinerary.ts` (DS-13).

**Esfuerzo:** S

#### DS-22. Detalles de la búsqueda: texto hardcodeado, ayuda de teclado en touch y Enter sin efecto
**Dónde:**
- `frontend/src/components/searchPanel.ts:348`: `suggestionsHeader: 'Cities'`.
- `searchPanel.ts:40-42`: los `<kbd>` de ayuda se muestran siempre, también en la captura a 599 px.
- El manejador de Enter sin selección hace `preventDefault` y nada más.

**Por qué importa.** "Cities" aparece en inglés a un usuario en español. La ayuda "↑ ↓ ↵ esc" no sirve en un teléfono y ocupa una fila. Enter sin selección parece roto.

**Cómo arreglarlo.**
- `t('search.suggestions.cities')`.
- Envolver la ayuda en `@media (hover: hover) and (pointer: fine)`.
- Con Enter sin selección, elegir el primer resultado, que es el comportamiento estándar de los combobox con autocompletado de lista.

**Esfuerzo:** S

#### DS-23. Terminología en español inconsistente
**Dónde:** catálogos `frontend/src/i18n/catalog/es/*.ts`. Ejemplos medidos con script:
- "Dueño", "Propietario", "persona propietaria", "organizador" y "quien creó el viaje" (`editor.cover.forbidden`, que además es falso después de un traspaso de propiedad).
- Monto / Importe; tipo de cambio / tasa de cambio; Planear / Planificar; Aquí / acá.
- "Volver al panel" / "Volver a Mis viajes".
- "Intentá de nuevo" / "Probá de nuevo" / "Reintentar"; "No pudimos" / "No se pudo".
- "Tokyo" (la RAE recomienda "Tokio").
- Comillas « », “ ” y " mezcladas; "..." contra "…".
- En inglés, "Email" contra "e-mail".

**Por qué importa.** La voz del producto se siente escrita por varias personas, y algunas variantes cambian el sentido: "quien creó el viaje" no es el dueño actual.

**Cómo arreglarlo.** Un glosario de 20 términos en `docs/` (propietario, importe, tipo de cambio, planificar, acá, reintentar, comillas latinas o inglesas, elipsis) y un test que rechace las variantes descartadas en `catalog/es`.

**Esfuerzo:** S

#### DS-24. Carga de catálogos: los usuarios en español descargan los dos idiomas, y los formateadores se crean en cada llamada
**Dónde:**
- `frontend/src/i18n/areas/*.ts`, por ejemplo `areas/trip.ts:9-10`: siempre `registerCatalog('en', en)` y, en es, `await import(es)` con top-level await.
- `frontend/src/i18n/format.ts:18, 28, 33, 38`: `new Intl.*` en cada llamada.

**Por qué importa.**
- Un usuario en español baja y evalúa los catálogos en (de fallback) y los es de cada área.
- El top-level await en 23 módulos serializa la evaluación del grafo: cada área espera su import antes de que sigan sus dependientes.
- Crear un `Intl.DateTimeFormat` es caro (ms en móviles), y se hace por cada fecha de cada lista.

**Cómo arreglarlo.**
- Que el loader importe solo el idioma activo y caiga a en de forma perezosa por clave faltante (la paridad tipada garantiza que no falta ninguna).
- Precargar el chunk del idioma con `<link rel="modulepreload">` desde el HTML, que ya sabe el idioma por el script de arranque.
- Memoizar los formateadores por `locale + JSON.stringify(options)`.

**Esfuerzo:** S

#### DS-25. Diálogos y anuncios de auth: confirmación nativa en un caso, contador que anuncia cada segundo
**Dónde:**
- `frontend/src/auth/signOutAsk.ts:22`: `window.confirm` cuando hay cambios sin enviar. Si además hay documentos, se usa la hoja propia, en `signOutAsk.ts:20`.
- `frontend/src/auth/verifyEmail.ts:161-166`: el texto del botón "Reenviar código en {s} s" se reescribe cada segundo.

**Por qué importa.** La misma decisión ("cerrar sesión pierde cosas") usa dos interfaces según el caso. `window.confirm` no respeta tema ni idioma de los botones (los pone el navegador), y en iOS instalado como PWA se ve fuera de lugar. Un botón con foco cuyo nombre cambia cada segundo hace que algunos lectores de pantalla lo relean en cada cambio.

**Cómo arreglarlo.**
- Usar siempre la hoja de `modules/tripDocs/signOut.ts`, generalizada a "cambios y/o documentos".
- En el botón, dejar el nombre fijo ("Reenviar código") con `aria-disabled` y poner la cuenta regresiva en un texto aparte, `aria-hidden` y visible. Anunciar solo cuando vuelve a estar disponible.

**Esfuerzo:** S

#### DS-26. Escala tipográfica fija en px y base de 14 px
**Dónde:**
- `core.css:114-121`: de `--jp-text-xs` 12 px a `--jp-text-3xl` 32 px. Lo más usado es `--jp-text-sm` 13 px, con 96 usos, y `--jp-text-base` 14 px, con 67.
- `core.css:123`: solo el display es fluido (`clamp(44px, 9vw, 88px)`).

**Por qué importa.** Texto de cuerpo de 13 y 14 px en px fijos no escala con la preferencia de tamaño de texto del sistema en Android, ni con el zoom de texto de Firefox. En una app que se lee al sol y caminando, 13 px en `--jp-text-tertiary` es el límite de lo cómodo. `9vw` en el display ignora el zoom del usuario: WCAG 1.4.4 exige que el texto se pueda agrandar al 200%, y `vw` no responde al zoom de texto. Hay que combinarlo con `rem`.

**Cómo arreglarlo.**
```css
--jp-text-sm:   clamp(0.8125rem, 0.78rem + 0.15vw, 0.875rem);
--jp-text-base: clamp(0.875rem, 0.84rem + 0.2vw, 1rem);
--jp-text-display: clamp(2.75rem, 1.5rem + 6vw, 5.5rem);   /* rem + vw: respeta el zoom */
```
Generar la escala con Utopia (utopia.fyi, de James Gilyead y Trys Mudford), con una razón entre 1,2 y 1,25.

**Esfuerzo:** M

#### DS-27. El styleguide no muestra los tokens
**Dónde:** `frontend/dev/styleguide.ts:1-316`, `frontend/dev/styleguide.html:1-38` y `frontend/dev/styleguide.css:1-22`.

**Por qué importa.** El styleguide muestra componentes, pero no la paleta, la escala ni los pares de contraste. Los fallos de DS-01 y DS-02 habrían saltado a la vista en una grilla de "fondo con tinta, en claro y oscuro".

**Cómo arreglarlo.** Una sección generada: leer `getComputedStyle(document.documentElement)` para cada `--jp-*` y mostrar swatches con el ratio contra blanco y contra `--jp-text`, en los dos temas. También la escala tipográfica con tamaños reales y los targets. Es la versión mínima de una "token gallery" estilo Storybook.

**Esfuerzo:** S

### Info

#### DS-28. Referencias rotas en comentarios y herramientas
**Dónde:**
- `frontend/build/mobileMetaPlugin.ts:14` y `frontend/src/data/tiles.ts:16` citan `main.css`, que no existe: hoy es `core.css` y `map.css`.
- `frontend/build/tileGuard.ts` referencia `scripts/check-live-tiles.ts`, que no existe.
- `frontend/src/i18n/catalog/en/mapText.ts` cita `../es/map.ts`; el archivo real es `es/mapText.ts`.

**Por qué importa.** Mandan a quien mantiene a archivos que no están.

**Cómo arreglarlo.** Corregir las rutas. Un test barato es un grep de `\b[\w/.-]+\.(ts|css|md)\b` en comentarios contra el árbol.

**Esfuerzo:** S

#### DS-29. Identificadores heredados de la marca anterior
**Dónde:**
- Defaults `japan-trip-frontend` y `japan-trip` en `frontend/src/auth/keycloak.ts`.
- Prefijos `travelmap.*` en `frontend/src/auth/clientState.ts:144-156`.
- `APP_TITLE` (ver DS-10).

**Por qué importa.** No es un bug. Las claves de almacenamiento no deberían renombrarse sin migración, porque se perderían preferencias. El realm y el client son configuración del servidor.

**Cómo arreglarlo.** Documentar que son identificadores estables y no marca, para que nadie los "arregle" sin migrar.

**Esfuerzo:** S

#### DS-30. La demo parece un viaje real
**Dónde:** `frontend/src/data/itinerary.ts` (hoteles concretos, horarios de reservas y notas) y `frontend/src/data/maps.ts:1` ("sourced from Areas_Japon.xlsx").

**Por qué importa.** Todo es público en el bundle. Si es el viaje real de alguien, publica dónde se alojó y en qué fechas. Ya pasó (feb-mar 2026), así que el riesgo es bajo, pero vale como decisión consciente.

**Cómo arreglarlo.** Si no es intencional, anonimizar hoteles y horarios en la próxima revisión de la demo.

**Esfuerzo:** S

#### DS-31. Mensajes de error internos de auth en inglés
**Dónde:** `frontend/src/auth/keycloak.ts`, en `getToken()` ("Failed to refresh access token — please log in again", "No access token available").

**Por qué importa.** Hoy solo llegan a la consola, porque `buildHeaders` los atrapa en `client.ts:81-87`. Si algún llamador los mostrara, saldrían en inglés.

**Cómo arreglarlo.** Usar clases de error con `code` y dejar el texto a la interfaz.

**Esfuerzo:** S

## Lo que está bien

- **Tokens y modo oscuro con criterio.**
  - Los markers del mapa resolvieron la tinta por color (`core.css:225-235`), y el comentario documenta el ratio de cada ajuste (`#0071ed`, `#a946dc`).
  - `--jp-danger-fg` cambia de blanco a tinta en oscuro por contraste (`core.css:191, 280`).
  - `color-scheme` declarado y `--jp-safe-*` desde `env()`.
- **Movimiento responsable.**
  - `prefers-reduced-motion` global (`core.css:1916-1919`) y local en ai-planner.
  - Reorden con View Transition y su alternativa reducida.
  - Las animaciones del hero usan `transform` y `opacity`.
- **i18n tipado.**
  - `es` tipado contra `en`, así que la paridad la garantiza el compilador (2143 claves medidas, 0 faltantes, 0 huérfanas, 0 desajustes de placeholders).
  - `plural()` con `Intl.PluralRules` y fallback a `other`.
  - `tNodes` sin `innerHTML`; `lang` por bloque en las piezas de auth.
  - Selector de idioma con nombres nativos y `lang` por opción.
  - `Intl.ListFormat` y `RelativeTimeFormat`.
- **Auth del cliente de muy buen nivel.**
  - Tokens solo en memoria, PKCE S256 y `check-sso` acotado a 4 s con estado `unavailable` explícito.
  - Recuperación `prompt=none` una vez por pestaña.
  - `returnTo` validado (`sameAppPath`).
  - Logout RP-initiated con `id_token_hint`, que limpia el almacenamiento por cuenta (`clientState.ts`) antes de redirigir.
  - Señales entre pestañas sin datos, y BroadcastChannel cerrado en `pagehide` para no romper el bfcache (`crossTab.ts:30-69`).
  - Medición de la duración del check con User Timing y sin datos personales (`sessionTiming.ts`).
  - Distinción honesta entre "sesión terminada" y "no se pudo confirmar" (`authStatusUI.ts:417-422`).
  - Polyfill de `Promise.withResolvers` justificado por el piso (`promiseWithResolvers.ts`).
- **Formularios de credenciales bien hechos.**
  - `passwordrules` para gestores de contraseñas.
  - Campo `username` oculto para que el gestor archive la contraseña nueva en la cuenta correcta (`passwordRules.ts:27-38`).
  - Longitud en code points.
  - NFKC antes de comparar con el correo, con test de contrato contra el backend.
- **API client.**
  - Una sola revalidación compartida por ráfaga de 401 (`client.ts:126-147`).
  - Sin redirección automática que pueda entrar en bucle.
  - `If-Match` e `Idempotency-Key` para la cola de cambios.
  - `Retry-After` parseado.
  - `authFlows.ts` devuelve resultados en vez de excepciones, y manda `Content-Language` (safelisted, sin preflight).
- **Build.**
  - CSP con hashes y sin `unsafe-inline` en scripts.
  - Hosts de imágenes, tiles e IA derivados de una sola fuente (`coverHosts.ts`, `tiles.ts`, `aiProviders.ts`), con fallo de build ante configuraciones inválidas (`tiles.ts:74-101`).
  - Precompresión.
  - Speculation rules moderadas.
  - Bloqueo de `user-scalable` y `maximum-scale` (`mobileMetaPlugin.ts:30`).
- **Container queries por nombre** (`te-acts`) en el editor, `content-visibility` en listas largas y `@starting-style` ya en uso.

## Propuestas de mejora y modernización

### 1. Recomendación de stack de estilos

| Opción | Pros | Contras en este repo | Veredicto |
|---|---|---|---|
| **Tailwind 4** | Velocidad, convenciones, `@theme` con tokens CSS | Requiere Safari 16.4, Chrome 111 y Firefox 128 (usa `@property`, `color-mix`, capas en cascada): **rompe el piso declarado** (iOS 16, Chrome 100, Firefox 115). Shadow DOM: hay que inyectar la hoja en cada componente. Migrar 9.000 líneas | No |
| **Open Props** | Tokens bien pensados (escalas, easings, `--ease-spring-*`), solo CSS, se puede importar parcialmente | Prefijos y escalas propias, que se mezclan con `--jp-*`. No resuelve la cascada | Usarlo como **referencia y fuente** de easings y escalas, no como dependencia |
| **vanilla-extract** | Tipado de tokens en TS, CSS estático, cero runtime | Otra capa de build. Los componentes con shadow DOM necesitan strings y no clases globales. El valor (tipado) se obtiene más barato con un test de tokens | No, por costo y beneficio |
| **CSS nativo + `@layer` + Lightning CSS** | Cero dependencias de runtime. Las capas resuelven DS-08. Lightning CSS baja nesting, `oklch`, `color-mix` y custom media para el piso, a partir del mismo browserslist. Encaja con Vite 8 (`css.transformer: 'lightningcss'`) | Hay que escribir las reglas de lint uno mismo (stylelint) | **Sí** |

Configuración mínima:
```ts
// vite.config.ts
import browserslist from 'browserslist';
import { browserslistToTargets } from 'lightningcss';
export default defineConfig({
  css: {
    transformer: 'lightningcss',
    lightningcss: {
      targets: browserslistToTargets(browserslist()),   // el mismo piso de package.json
      drafts: { customMedia: true },
    },
  },
  build: { cssMinify: 'lightningcss' },
});
```

### 2. Design system objetivo, mínimo

**Capas:**
```css
@layer reset, vendor, tokens, base, layout, components, utilities, overrides;
```

**Tokens en tres niveles:** primitivos, semánticos y de componente. Los primitivos en OKLCH, para que el contraste sea predecible por la L. OKLCH es Safari 15.4, Chrome 111 y Firefox 113; Lightning CSS genera el hex de fallback.
```css
@layer tokens {
  :root {
    /* primitivos: una rampa por tono, L fija por escalón */
    --ink-1000: oklch(17% 0.01 60);  --ink-700: oklch(42% 0.01 60);  --ink-500: oklch(52% 0.015 60);
    --paper-50: oklch(97.5% 0.008 80); --paper-0: oklch(99.5% 0.006 80);
    --indigo-700: oklch(40% 0.12 262); --indigo-300: oklch(75% 0.08 262);
    --green-700: oklch(50% 0.13 150);  --red-700: oklch(50% 0.2 27);

    /* semánticos: lo único que leen los componentes */
    --color-bg: var(--paper-50);           --color-surface: var(--paper-0);
    --color-surface-sunken: oklch(95% 0.01 80);
    --color-text: var(--ink-1000);         --color-text-muted: var(--ink-700);
    --color-accent-text: var(--indigo-700);
    --color-accent-fill: var(--indigo-700); --color-on-accent: white;      /* par garantizado ≥ 4.5 */
    --color-success-fill: var(--green-700); --color-on-success: white;
    --color-danger-fill: var(--red-700);    --color-on-danger: white;
    --color-focus: var(--indigo-700);

    /* escala */
    --space-1: 0.25rem; --space-2: 0.5rem; --space-3: 0.75rem; --space-4: 1rem; --space-6: 1.5rem; --space-8: 2rem;
    --text-sm: clamp(0.8125rem, 0.78rem + 0.15vw, 0.875rem);
    --text-md: clamp(0.9375rem, 0.9rem + 0.2vw, 1rem);
    --text-lg: clamp(1.125rem, 1.05rem + 0.35vw, 1.25rem);
    --text-display: clamp(2.75rem, 1.5rem + 6vw, 5.5rem);
    --target: 44px; --target-min: 24px;
    --radius: 0; --dur-1: 80ms; --dur-2: 200ms; --ease-out: cubic-bezier(.2, 0, 0, 1);
    --focus-ring: 2px solid var(--color-focus);
  }
  [data-theme="dark"] {
    --color-bg: oklch(17% 0.005 285);      --color-surface: oklch(21% 0.006 285);
    --color-text: oklch(95% 0.01 80);      --color-text-muted: oklch(76% 0.01 80);
    --color-accent-text: var(--indigo-300);
    --color-accent-fill: oklch(48% 0.14 262); --color-on-accent: white;   /* nunca el 300 como relleno */
    --color-success-fill: oklch(72% 0.17 150); --color-on-success: oklch(17% 0.01 60);
    --color-focus: var(--indigo-300);
  }
}
```
La regla que evita DS-01 y DS-02 de forma estructural: **todo `*-fill` tiene su `on-*`, y el test de tokens valida cada par en los dos temas**.

**Componentes base**, ocho alcanzan para todo lo que hay hoy:

| Componente | Notas |
|---|---|
| `Button` | variantes primary, secondary, ghost, danger; tamaños sm y md; `aria-busy` |
| `IconButton` | nombre accesible obligatorio |
| `Field` | label, ayuda y error con `aria-describedby` |
| `Sheet` / `Dialog` | sobre `<dialog>` |
| `Popover` / `Menu` | sobre Popover API, con fallback |
| `Tabs` | o segmentado con `aria-pressed` |
| `Toast` / `Notice` | live region |
| `Combobox` | ver DS-03 |

Ejemplo de `Button` con capas y nesting (Lightning CSS lo baja):
```css
@layer components {
  .btn {
    min-block-size: var(--target); padding-inline: var(--space-4);
    font: 600 var(--text-md)/1.2 var(--jp-font);
    border: 1px solid transparent; border-radius: var(--radius);
    transition: background-color var(--dur-2) var(--ease-out);
    &:focus-visible { outline: var(--focus-ring); outline-offset: 2px; }
    &[aria-busy="true"] { cursor: progress; }
    &.primary { background: var(--color-accent-fill); color: var(--color-on-accent); }
    &.danger  { background: var(--color-danger-fill); color: var(--color-on-danger); }
    &.secondary { background: var(--color-surface); color: var(--color-text); border-color: var(--color-border-strong); }
    @media (hover: hover) { &.primary:hover { background: oklch(from var(--color-accent-fill) calc(l - 0.06) c h); } }
  }
}
```
La última línea usa relative color syntax. Se puede envolver en `@supports (color: oklch(from red l c h))` y declarar antes un hover fijo.

**Web Components**: una hoja compartida adoptada (`adoptedStyleSheets`, con fallback de `<style>` para iOS menor de 16.4) que exponga los tokens y las utilidades `sr-only` y foco, y `::part()` para que las páginas ajusten sin `!important`.

**Plan de migración por fases:**
1. Capas, con `core.css` partido.
2. Tokens semánticos con alias a los `--jp-*` actuales, para no tocar todas las hojas a la vez.
3. Test de tokens y contraste en CI.
4. Migración por pantalla.
5. Borrar los alias.

### 3. i18n
- Un solo sistema: el catálogo tipado, con auth adentro (DS-12).
- Cargar solo el idioma activo (DS-24).
- `Intl.DisplayNames` para países y monedas (DS-13).
- Formas de plural obligatorias para `{n}`, con chequeo en el script de paridad (DS-11).
- Glosario (DS-23).
- A mediano plazo, evaluar ICU MessageFormat 2 (`Intl.MessageFormat`, en propuesta TC39) cuando aparezcan idiomas con plurales `few`/`many`. Hoy en y es solo usan `one`/`other` y el sistema actual alcanza.

### 4. API client
`request()` con timeout por defecto, headers mínimos, rutas codificadas por construcción y errores siempre `ApiError` (DS-14). Para codificar por construcción conviene un tagged template:
```ts
const path = (s: TemplateStringsArray, ...v: (string|number)[]) => s.reduce((a, p, i) => a + p + (i < v.length ? encodeURIComponent(String(v[i])) : ''), '');
request(path`/trips/${tripId}/destinations/${destId}`)
```

### 5. Build
- Presupuesto con techo duro (DS-15).
- CSP con `style-src-elem` por hash y Trusted Types en report-only (DS-17).
- Test de piso basado en caniuse y no en el parser de esbuild (DS-05).
- `theme-color` y manifest generados desde los tokens (DS-10).

## Innovación

Toda idea va como mejora progresiva: el piso (iOS 16, Firefox 115) sigue funcionando sin ella.

### I-1. View Transitions entre páginas, con continuidad de objetos
**Idea.** La app es multipágina (dashboard, viaje, ciudad, editor). Con transiciones entre documentos, la tarjeta del viaje en el dashboard "se convierte" en el encabezado de `trip.html`, y el número de un día en la lista se desliza al marker del mapa.

**Base teórica.**
- *CSS View Transitions Module Level 2* (CSSWG, Working Draft): `@view-transition { navigation: auto; }`, `view-transition-name`, `view-transition-class` y los eventos `pageswap`/`pagereveal` de la especificación HTML (WHATWG, "Navigation API" y "pagereveal").
- El principio de continuidad espacial de Material Motion (*container transform*).
- La investigación de "object constancy" (Mike Bostock, 2012) sobre seguir un objeto entre estados.

**Aplicación en el repo.** El sitio ya declara `@view-transition`. Falta nombrar objetos compartidos con un nombre estable por id:
```css
.trip-card[data-trip-id] { view-transition-name: attr(data-trip-id type(<custom-ident>), none); } /* futuro */
```
Hoy, nombrarlos desde JS en `pageswap` y `pagereveal` (`el.style.viewTransitionName = 'trip-' + id`), solo para el objeto clickeado: así se evitan nombres duplicados.

**Primer experimento.** Dashboard a `trip.html`: nombrar la portada (`trip-cover`) y el título (`trip-title`) de la tarjeta tocada, con duración 250 ms y `prefers-reduced-motion: reduce` como fundido simple. Medir INP y CLS con `web-vitals` antes y después.

**Riesgo.** Soporte: Chrome 126+ y Safari 18.2+; Firefox sin soporte entre documentos al momento de escribir. Nombres duplicados abortan la transición (por eso, solo el objeto clickeado). Speculation rules con prerender pueden adelantar `pagereveal`: probar con `prerender` y sin él.

### I-2. Anchor positioning y Popover API para la búsqueda, los menús y los popups del mapa
**Idea.** Reemplazar el posicionamiento manual (el dropdown con `position: absolute` que falla en DS-06, y los menús) por elementos `popover` anclados al disparador con CSS. El navegador maneja top layer, cierre con Escape o tap afuera y foco de retorno, y `position-try` voltea el popover cuando no hay lugar.

**Base teórica.**
- *CSS Anchor Positioning Module Level 1* (CSSWG): `anchor-name`, `position-anchor`, `position-area`, `position-try-fallbacks`.
- Atributo `popover` de HTML (WHATWG, "The popover attribute") y `popovertarget`.
- El patrón "light dismiss" de Open UI (open-ui.org), donde nació la API.

**Aplicación en el repo.**
```html
<input id="q" role="combobox" style="anchor-name: --q">
<div id="search-dropdown" popover="manual" role="listbox" style="position-anchor: --q">…</div>
```
```css
#search-dropdown { position-area: block-end span-inline-end; position-try-fallbacks: flip-block;
                   inline-size: anchor-size(width); margin: 0; }
@media (width < 640px) { #search-dropdown { inset: 0; position-area: none; } }  /* sheet en teléfono, mismo nodo */
```
Esto unifica el sheet de teléfono y el dropdown de desktop en un solo elemento y elimina la banda rota de DS-06.

**Primer experimento.** El menú de cuenta del header como `popover` anclado, detrás de `@supports (anchor-name: --a)`, con fallback al posicionamiento actual. Probar con teclado y con VoiceOver.

**Riesgo.** Anchor positioning está en Chrome 125+ y Safari 26; Firefox lo estaba implementando. Popover está en Safari 17+, Chrome 114+ y Firefox 125+, y no llega a iOS 16. Hace falta el fallback actual durante un tiempo: el costo es mantener dos caminos.

### I-3. `@starting-style` y `transition-behavior: allow-discrete` para entradas y salidas sin JS
**Idea.** Sheets, toasts y avisos (`auth-notice`, `session-ended`) aparecen y desaparecen con transición sin clases temporales ni `setTimeout`, incluso cuando pasan de `display: none` a visibles o entran al top layer.

**Base teórica.** *CSS Transitions Level 2* (CSSWG): `@starting-style` y `transition-behavior`, junto con `overlay` y `display` animables de forma discreta. El principio de Disney y Pixar de "anticipación y continuidad" que Material y la HIG de Apple aplican a la aparición de superficies.

**Aplicación en el repo.**
```css
.auth-notice { transition: opacity var(--dur-2), translate var(--dur-2), display var(--dur-2) allow-discrete; }
@starting-style { .auth-notice { opacity: 0; translate: 0 8px; } }
dialog[open] { transition: opacity .2s, overlay .2s allow-discrete, display .2s allow-discrete; }
@starting-style { dialog[open] { opacity: 0; } }
```

**Primer experimento.** El aviso de "Tu sesión terminó" (`authStatusUI.ts:369`) y el snackbar de reorden. Ya hay `@starting-style` en el repo, así que es extender el patrón.

**Riesgo.** Safari 17.5+, Chrome 117+ y Firefox 129+. En navegadores sin soporte aparecen sin animar, que es aceptable.

### I-4. Animaciones ligadas al scroll para la lectura del itinerario
**Idea.** En la página de viaje, el día visible se marca en la barra de días y el mapa se centra a medida que se hace scroll, sin listeners de scroll en JS. El encabezado se compacta con el scroll, y la línea de tiempo de cada día "se llena" mientras se lee.

**Base teórica.** *Scroll-driven Animations* (CSSWG, Working Draft): `scroll-timeline`, `view-timeline`, `animation-timeline`, `animation-range` y `timeline-scope`. Las animaciones corren en el hilo del compositor si solo tocan `transform` y `opacity` (Chrome "Compositor-driven animations"), lo que mejora INP frente a handlers de scroll.

**Aplicación en el repo.**
```css
@media (prefers-reduced-motion: no-preference) {
  .day-group { view-timeline: --day block; }
  .day-group .day-progress { transform-origin: 0 50%; animation: fill linear both; animation-timeline: --day;
                             animation-range: entry 20% exit 20%; }
  @keyframes fill { from { scale: 0 1; } to { scale: 1 1; } }
}
```
Para sincronizar el mapa sí hace falta JS. `IntersectionObserver`, que ya está disponible, alcanza; la animación cubre solo lo visual.

**Primer experimento.** Barra de progreso por día en `trip.html` y header compacto en el dashboard. Comparar INP en un Android de gama media con el trace de Chrome.

**Riesgo.** Chrome 115+ y Safari 26; Firefox detrás de flag. Sin soporte no se ve, lo que está bien porque es decorativo. Con `prefers-reduced-motion` no se activa.

### I-5. Color en OKLCH y relative color syntax: un sistema donde el contraste se calcula
**Idea.** Definir cada rampa de color por luminosidad perceptual (la L de OKLCH) y derivar hover, borde y fondo sutil con relative color syntax. Así un tono nuevo, por ejemplo el color de un viaje, hereda contraste correcto por construcción.

**Base teórica.**
- *CSS Color Module Level 4* (`oklch()`) y *Level 5* (relative color syntax `oklch(from …)`, `color-mix()`) del CSSWG.
- OKLab, de Björn Ottosson (2020), espacio perceptualmente uniforme.
- APCA (Andrew Somers, borrador para WCAG 3) como métrica complementaria del contraste por luminancia de WCAG 2.
- Radix Colors y el generador de paletas de Evil Martians (huetone) como referentes de rampas con L fija.

**Aplicación en el repo.**
```css
:root { --trip-hue: 262; }
.trip { --accent: oklch(45% 0.13 var(--trip-hue));
        --accent-subtle: oklch(from var(--accent) 96% calc(c * 0.25) h);
        --accent-hover: oklch(from var(--accent) calc(l - 0.06) c h); }
[data-theme="dark"] .trip { --accent: oklch(78% 0.09 var(--trip-hue)); --on-accent: oklch(20% 0.02 var(--trip-hue)); }
```
Con L 45% en claro, cualquier tono da al menos 4,5:1 con blanco salvo amarillos y verdes muy saturados; el croma se limita para esos casos.

**Primer experimento.** Reescribir los 8 `--jp-marker-*` como un solo `oklch(L C h)` con L fija por tema, y generar `--jp-marker-N-fg` automáticamente (tinta si L > 65%, blanco si no). Validar con el script de contraste de este informe convertido en test.

**Riesgo.** `oklch` es Chrome 111+ y relative color Chrome 119+ y Safari 18+. Lightning CSS genera fallback estático solo para valores constantes, no para `var()` dentro de `from`: los derivados dinámicos necesitan un valor previo declarado.

### I-6. Temas dinámicos a partir de la portada del viaje
**Idea.** Cada viaje tiene portada (subida o de Wikimedia). Extraer su color dominante en el cliente y teñir el encabezado, los acentos y la barra de días del viaje, garantizando contraste, para que cada viaje "se sienta" distinto sin que el usuario elija nada.

**Base teórica.**
- Material You / *Dynamic Color* de Google (Material Color Utilities, librería abierta): espacio HCT (hue, chroma, tone) y algoritmo de cuantización Wu y "score" para elegir un color fuente usable.
- La teoría de color de Ottosson (OKLCH) para fijar luminosidad.
- *CSS Color 5* para derivar.

**Aplicación en el repo.** La portada ya se re-encodea en el navegador al subirla (`putTripCover`, WebP de unos 100 KB). En ese mismo paso:
1. Dibujar la imagen a 64×64 en un `OffscreenCanvas`, cuantizar con `@material/material-color-utilities` (`QuantizerCelebi` + `Score`) y quedarse con el hue.
2. Guardar solo el hue (`trip.theme_hue`, un entero) en el backend.
3. Pintar con `style="--trip-hue: 212"` y las reglas de I-5.

Las imágenes de Wikimedia son de otro origen: dibujarlas en canvas exige CORS (Wikimedia lo da en `upload.wikimedia.org`), así que se usa `crossOrigin = 'anonymous'`.

**Primer experimento.**
- En el editor, al subir la portada, calcular el hue y mostrar una vista previa del encabezado teñido con la opción "Usar colores de la foto".
- Medir en 20 portadas reales que el par acento/blanco dé al menos 4,5:1 en los dos temas con L fija.
- Medir el costo en un teléfono de gama media (objetivo: menos de 30 ms).

**Riesgo.**
- Fotos casi grises dan hue inestable: si el croma es menor que 0,03, caer al acento por defecto.
- La librería pesa unos 30 KB minificada: cargarla solo en el editor.
- Respetar `prefers-contrast: more` volviendo a la paleta base.

### I-7. Tipografía variable con ejes ligados al contexto
**Idea.** Con Inter variable (`wght`, y `opsz` en Inter 4), ajustar el peso y el tamaño óptico por tamaño y por tema. En oscuro el texto claro se ve más grueso: bajar unos 20 a 30 de peso compensa la irradiación. Los títulos grandes usan `opsz` de display.

**Base teórica.**
- *CSS Fonts Module Level 4* (`font-variation-settings`, `font-optical-sizing`) y OpenType Font Variations (ISO/IEC 14496-22).
- El fenómeno de irradiación óptica documentado en tipografía para fondos oscuros (por ejemplo la guía de Apple para SF en Dark Mode).
- "Grade" en Material 3.

**Aplicación en el repo.**
```css
@font-face { font-family: Inter; src: url(InterVariable.woff2) format('woff2-variations'); font-weight: 100 900; }
:root { --wght-body: 400; } [data-theme="dark"] { --wght-body: 375; }
body { font-weight: var(--wght-body); font-optical-sizing: auto; }
```

**Primer experimento.** Con DS-18 hecho (un archivo variable), comparar legibilidad en oscuro con 5 personas en una tarea de lectura del itinerario, y medir bytes contra los 4 estáticos.

**Riesgo.** El grade (`GRAD`) no existe en Inter: se simula con `wght`, que cambia el ancho y puede mover el layout. Probar con `font-size-adjust` y tests visuales.

### I-8. Movimiento con física (spring) accesible
**Idea.** Reemplazar las curvas `ease` genéricas por resortes con parámetros (rigidez y amortiguación) para gestos: reordenar actividades, abrir la hoja inferior, el snackbar. Con reducción de movimiento, el resorte se convierte en fundido.

**Base teórica.**
- *CSS Easing Functions Level 2* (CSSWG): `linear()` con puntos, que permite aproximar un resorte en CSS puro. Generadores de Jake Archibald y Adam Argyle ("linear() easing generator").
- Los "Springs" de la HIG de Apple (respuesta y amortiguación) y la teoría del oscilador amortiguado.
- Media Queries 5: `prefers-reduced-motion`.

**Aplicación en el repo.**
```css
:root {
  --ease-spring: linear(0, 0.009, 0.035 2.1%, 0.141, 0.281 6.7%, 0.723 12.9%, 0.938 16.7%, 1.017, 1.077, 1.121,
                         1.149 24.3%, 1.159, 1.163, 1.161, 1.154 29.9%, 1.129 32.8%, 1.051 39.6%, 1.017 43.1%,
                         0.991, 0.977 51%, 0.974 53.8%, 0.975 57.1%, 0.997 69.8%, 1.003 76.9%, 1);
  --dur-spring: 500ms;
}
@media (prefers-reduced-motion: reduce) { :root { --ease-spring: linear; --dur-spring: 1ms; } }
.sheet[open] { transition: translate var(--dur-spring) var(--ease-spring); }
```

**Primer experimento.** La hoja inferior de `sheet.css` y el reordenamiento de `trip-edit-reorder.css`. Prueba con 5 personas: preferencia y tasa de error al soltar.

**Riesgo.** `linear()` es Chrome 113+, Safari 17.2+ y Firefox 112+; fuera de eso cae a `ease`, lo que está bien. Un resorte con rebote marcado puede marear: amortiguación alta (sobrepaso menor que 5%) en superficies grandes.

## Manifiesto de cobertura

Leí completos, línea por línea, todos los archivos de texto no-test del área. Para verificar usé scripts y pruebas que guardé en (entorno de la auditoría, no incluido):
- paridad y uso de claves i18n (`check_i18n.py`, `pairs.py`)
- contraste (`contrast.py`)
- tokens no definidos o sin uso (inline)
- `getMapsUrl` sobre una copia (`maps_probe.ts`)
- Playwright contra `http://localhost:5173/PruebaMapJapan/`:
  - búsqueda a 599, 620, 640 y 641 px
  - página de ciudad en oscuro
  - targets menores de 24 y de 44 px

No modifiqué nada del repo.

### Configuración y HTML

| Archivo | Líneas |
|---|---|
| frontend/package.json | 49 |
| frontend/tsconfig.json | 26 |
| frontend/vite.config.ts | 88 |
| frontend/.env.example | 4 |
| frontend/vitest.config.ts | 28 |
| frontend/vitest.live.config.ts | 16 |
| frontend/public-assets.lock.json | 15 |
| frontend/index.html | 480 |
| frontend/dashboard.html | 201 |
| frontend/trip.html | 203 |
| frontend/profile.html | 125 |
| frontend/trip-edit.html | 94 |
| frontend/recover.html | 55 |
| frontend/account-deleted.html | 61 |
| frontend/privacy.html | 114 |
| frontend/tokyo.html | 71 |
| frontend/kyoto.html | 69 |
| frontend/osaka.html | 67 |
| frontend/takayama.html | 67 |
| frontend/hakone.html | 65 |
| frontend/nagoya.html | 65 |
| frontend/naoshima.html | 65 |
| frontend/tokyo2.html | 65 |

### build, scripts, dev y public

| Archivo | Líneas |
|---|---|
| frontend/build/authPreloadPlugin.ts | 30 |
| frontend/build/basePath.ts | 38 |
| frontend/build/bootGuardPlugin.ts | 145 |
| frontend/build/buildTarget.ts | 15 |
| frontend/build/bundle-budget.json | 37 |
| frontend/build/bundleBudget.ts | 127 |
| frontend/build/cspPlugin.ts | 340 |
| frontend/build/mobileMetaPlugin.ts | 100 |
| frontend/build/optionalEnv.ts | 37 |
| frontend/build/precompress.d.mts | 8 |
| frontend/build/precompress.mjs | 77 |
| frontend/build/publicAssets.ts | 35 |
| frontend/build/signupGatePlugin.ts | 29 |
| frontend/build/speculationRules.ts | 109 |
| frontend/build/swVersionPlugin.ts | 151 |
| frontend/build/tileGuard.ts | 214 |
| frontend/build/todayManifestPlugin.ts | 38 |
| frontend/scripts/ai-live-check.ts | 4 |
| frontend/scripts/aiLiveCheck.ts | 226 |
| frontend/scripts/check-browser-floor.mjs | 22 |
| frontend/scripts/lock-public-assets.ts | 13 |
| frontend/dev/styleguide.html | 38 |
| frontend/dev/styleguide.css | 22 |
| frontend/dev/styleguide.ts | 316 |
| frontend/public/manifest.json | 38 |
| frontend/public/silent-check-sso.html | 3 |
| frontend/public/brand/tplan-logo.svg | 1 |
| frontend/src/assets/brand/tplan-logo.svg | 1 |
| frontend/src/assets/fonts/inter/OFL.txt | 93 |
| frontend/src/assets/fonts/instrument-serif/OFL.txt | 93 |

### src (styles, components, auth, api, data, i18n)

| Archivo | Líneas |
|---|---|
| frontend/src/styles/account.css | 627 |
| frontend/src/styles/ai-planner.css | 428 |
| frontend/src/styles/auth-ui.css | 268 |
| frontend/src/styles/budget.css | 143 |
| frontend/src/styles/change-queue.css | 67 |
| frontend/src/styles/city-widgets.css | 125 |
| frontend/src/styles/city.css | 251 |
| frontend/src/styles/core.css | 2441 |
| frontend/src/styles/dashboard.css | 275 |
| frontend/src/styles/failure.css | 52 |
| frontend/src/styles/itinerary-rows.css | 320 |
| frontend/src/styles/landing.css | 98 |
| frontend/src/styles/map-focus.css | 85 |
| frontend/src/styles/map.css | 181 |
| frontend/src/styles/offline-trip.css | 33 |
| frontend/src/styles/print-doc.css | 89 |
| frontend/src/styles/print.css | 121 |
| frontend/src/styles/quickDates.css | 18 |
| frontend/src/styles/share-sheet.css | 101 |
| frontend/src/styles/sheet.css | 187 |
| frontend/src/styles/today-now.css | 66 |
| frontend/src/styles/trip-city.css | 62 |
| frontend/src/styles/trip-docs.css | 55 |
| frontend/src/styles/trip-edit-activity.css | 474 |
| frontend/src/styles/trip-edit-addplace.css | 27 |
| frontend/src/styles/trip-edit-cover.css | 107 |
| frontend/src/styles/trip-edit-reorder.css | 81 |
| frontend/src/styles/trip-edit-share.css | 73 |
| frontend/src/styles/trip-edit-sheet.css | 145 |
| frontend/src/styles/trip-edit-transit.css | 36 |
| frontend/src/styles/trip-edit.css | 631 |
| frontend/src/styles/trip-more.css | 32 |
| frontend/src/styles/trip-save.css | 14 |
| frontend/src/styles/trip-view.css | 1329 |
| frontend/src/components/BottomNav.ts | 211 |
| frontend/src/components/Navbar.ts | 555 |
| frontend/src/components/SearchBar.ts | 216 |
| frontend/src/components/searchBarStyles.ts | 295 |
| frontend/src/components/searchPanel.ts | 691 |
| frontend/src/components/searchPanelStyles.ts | 275 |
| frontend/src/auth/AuthGuard.ts | 155 |
| frontend/src/auth/authMessages.ts | 270 |
| frontend/src/auth/authStatusUI.ts | 519 |
| frontend/src/auth/clientState.ts | 124 |
| frontend/src/auth/crossTab.ts | 114 |
| frontend/src/auth/emailEvent.ts | 7 |
| frontend/src/auth/homeIntent.ts | 25 |
| frontend/src/auth/keycloak.ts | 1207 |
| frontend/src/auth/passwordRules.ts | 76 |
| frontend/src/auth/promiseWithResolvers.ts | 38 |
| frontend/src/auth/registration.ts | 132 |
| frontend/src/auth/registrationFlag.ts | 19 |
| frontend/src/auth/sessionTiming.ts | 175 |
| frontend/src/auth/signOutAsk.ts | 23 |
| frontend/src/auth/signOutGuard.ts | 45 |
| frontend/src/auth/verifyEmail.ts | 353 |
| frontend/src/api/authFlows.ts | 143 |
| frontend/src/api/budgetApi.ts | 45 |
| frontend/src/api/calendarApi.ts | 42 |
| frontend/src/api/client.ts | 783 |
| frontend/src/data/aiProviders.ts | 124 |
| frontend/src/data/countries.ts | 82 |
| frontend/src/data/countryCurrencies.ts | 40 |
| frontend/src/data/coverHosts.ts | 26 |
| frontend/src/data/itinerary.ts | 348 |
| frontend/src/data/maps.ts | 116 |
| frontend/src/data/tiles.ts | 153 |
| frontend/src/i18n/areas/addplace.ts | 10 |
| frontend/src/i18n/areas/ai.ts | 10 |
| frontend/src/i18n/areas/collab.ts | 11 |
| frontend/src/i18n/areas/core.ts | 10 |
| frontend/src/i18n/areas/dashboard.ts | 10 |
| frontend/src/i18n/areas/deleted.ts | 10 |
| frontend/src/i18n/areas/editor.ts | 10 |
| frontend/src/i18n/areas/failure.ts | 10 |
| frontend/src/i18n/areas/hints.ts | 10 |
| frontend/src/i18n/areas/inapp.ts | 10 |
| frontend/src/i18n/areas/mapText.ts | 10 |
| frontend/src/i18n/areas/mapsheet.ts | 10 |
| frontend/src/i18n/areas/privacy.ts | 10 |
| frontend/src/i18n/areas/profile.ts | 10 |
| frontend/src/i18n/areas/queue.ts | 10 |
| frontend/src/i18n/areas/quick.ts | 10 |
| frontend/src/i18n/areas/reorder.ts | 10 |
| frontend/src/i18n/areas/savedTrip.ts | 10 |
| frontend/src/i18n/areas/sheet.ts | 10 |
| frontend/src/i18n/areas/site.ts | 11 |
| frontend/src/i18n/areas/trip.ts | 10 |
| frontend/src/i18n/areas/tripDocs.ts | 10 |
| frontend/src/i18n/areas/trips.ts | 10 |
| frontend/src/i18n/catalog/en/addplace.ts | 23 |
| frontend/src/i18n/catalog/en/ai.ts | 503 |
| frontend/src/i18n/catalog/en/collab.ts | 178 |
| frontend/src/i18n/catalog/en/core.ts | 125 |
| frontend/src/i18n/catalog/en/dashboard.ts | 78 |
| frontend/src/i18n/catalog/en/deleted.ts | 28 |
| frontend/src/i18n/catalog/en/editor.ts | 555 |
| frontend/src/i18n/catalog/en/failure.ts | 20 |
| frontend/src/i18n/catalog/en/hints.ts | 33 |
| frontend/src/i18n/catalog/en/inapp.ts | 15 |
| frontend/src/i18n/catalog/en/mapText.ts | 54 |
| frontend/src/i18n/catalog/en/mapsheet.ts | 21 |
| frontend/src/i18n/catalog/en/privacy.ts | 64 |
| frontend/src/i18n/catalog/en/profile.ts | 99 |
| frontend/src/i18n/catalog/en/queue.ts | 120 |
| frontend/src/i18n/catalog/en/quick.ts | 26 |
| frontend/src/i18n/catalog/en/reorder.ts | 16 |
| frontend/src/i18n/catalog/en/savedTrip.ts | 68 |
| frontend/src/i18n/catalog/en/sheet.ts | 10 |
| frontend/src/i18n/catalog/en/site.ts | 96 |
| frontend/src/i18n/catalog/en/trip.ts | 217 |
| frontend/src/i18n/catalog/en/tripDocs.ts | 81 |
| frontend/src/i18n/catalog/en/trips.ts | 111 |
| frontend/src/i18n/catalog/es/addplace.ts | 19 |
| frontend/src/i18n/catalog/es/ai.ts | 498 |
| frontend/src/i18n/catalog/es/collab.ts | 174 |
| frontend/src/i18n/catalog/es/core.ts | 122 |
| frontend/src/i18n/catalog/es/dashboard.ts | 75 |
| frontend/src/i18n/catalog/es/deleted.ts | 25 |
| frontend/src/i18n/catalog/es/editor.ts | 551 |
| frontend/src/i18n/catalog/es/failure.ts | 16 |
| frontend/src/i18n/catalog/es/hints.ts | 31 |
| frontend/src/i18n/catalog/es/inapp.ts | 13 |
| frontend/src/i18n/catalog/es/mapText.ts | 51 |
| frontend/src/i18n/catalog/es/mapsheet.ts | 18 |
| frontend/src/i18n/catalog/es/privacy.ts | 61 |
| frontend/src/i18n/catalog/es/profile.ts | 96 |
| frontend/src/i18n/catalog/es/queue.ts | 109 |
| frontend/src/i18n/catalog/es/quick.ts | 23 |
| frontend/src/i18n/catalog/es/reorder.ts | 13 |
| frontend/src/i18n/catalog/es/savedTrip.ts | 63 |
| frontend/src/i18n/catalog/es/sheet.ts | 7 |
| frontend/src/i18n/catalog/es/site.ts | 93 |
| frontend/src/i18n/catalog/es/trip.ts | 213 |
| frontend/src/i18n/catalog/es/tripDocs.ts | 69 |
| frontend/src/i18n/catalog/es/trips.ts | 108 |
| frontend/src/i18n/catalog/keys.ts | 48 |
| frontend/src/i18n/catalog/types.ts | 14 |
| frontend/src/i18n/format.ts | 39 |
| frontend/src/i18n/index.ts | 161 |
| frontend/src/i18n/languageSwitch.ts | 85 |
| frontend/src/i18n/locale.ts | 123 |
| frontend/src/i18n/registry.ts | 13 |

### Totales

| Grupo | Archivos | Líneas |
|---|---|---|
| Configuración | 7 | 226 |
| HTML de la raíz | 16 | 1.867 |
| build, scripts y dev | 24 | 2.171 |
| public (manifest, silent-check-sso, logo) | 3 | 42 |
| src/assets (SVG y licencias) | 3 | 187 |
| src/styles | 34 | 9.042 |
| src/components | 6 | 2.243 |
| src/auth | 16 | 3.282 |
| src/api | 4 | 1.013 |
| src/data | 7 | 889 |
| src/i18n | 76 | 5.704 |
| **Total** | **196** | **26.666** |

### Lo que quedó afuera, y por qué

- `frontend/public/sw.js`: lo revisa otro agente, según el brief.
- Binarios, sin leer por ser binarios:
  - `src/assets/fonts/**/*.woff2`: medí solo tamaños.
  - `public/icons/*.png`.
  - `public/landing-photo-v4*`: medí tamaños e inspeccioné una vez visualmente.
- Los archivos `*.test.ts` del área: fuera del alcance ("no-test").
- Para verificar hallazgos abrí fragmentos de archivos de otras áreas, sin auditarlos: `modules/highlight.ts`, `modules/activityLinks.ts`, `modules/boundedFetch.ts` y `pages/tripDetail.ts:774-786`.
