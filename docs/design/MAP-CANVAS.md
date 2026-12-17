# El mapa como lienzo (editor, vista de ciudad)

Ficha 10 de la hoja de ruta, paso 4: elegir el día en el mapa y agregar lugares desde el mapa. Todo está detrás de
`VITE_FEATURE_MAP_CANVAS` (apagado por defecto; en self-hosting `FEATURE_MAP_CANVAS=false`). Con el interruptor apagado el
editor no carga nada nuevo y se comporta igual que antes (lo prueba `frontend/tests/map-canvas.test.ts`).

Se construye sobre el mapa raster de Leaflet que ya existe. El mapa vectorial no se adopta ahora: ver el registro de decisión
al final.

## Qué hace

| Acción en el mapa | Cómo | Alternativa sin el mapa (WCAG 2.5.7) |
|---|---|---|
| Elegir el día que muestra el mapa | Chips sobre el mapa: "Todos" y un chip por día con fecha. Barra `role=toolbar`, un solo tab stop, flechas, Inicio y Fin; Enter o Espacio la eligen | Las pestañas de día de la lista (`#day-chips`). Los chips y las pestañas son un solo selector: los dos llaman al mismo `selectDate`; mientras los chips están, la fila de días bajo el mapa (`#te-preview-days`) se oculta |
| Agregar un punto del mapa a un día | Mantener apretado 500 ms (táctil), clic derecho, o la tecla de menú contextual / Mayús+F10 con el mapa enfocado (agrega el centro). Abre una hoja chica con el nombre del punto y "Agregar a [día]" | El buscador "Agregar un lugar" y "Marcar un pin en el mapa" de la lista |
| Guardar un punto como idea (con `VITE_FEATURE_PLACE_BANK`) | El mismo gesto; la hoja ofrece "Guardar como idea" | El interruptor "Ideas" y el mismo buscador |
| Agregar un resultado de búsqueda | Los resultados del buscador de la lista se dibujan en el mapa (marcador "+"); tocar uno abre la misma hoja con su nombre, sin consulta | La lista de resultados del buscador |
| Dar día a una idea (con los dos interruptores) | Las ideas sin día son cuadrados huecos, sin número; su popup ofrece "Agregar a [día]" | "Pasar a un día..." en la lista del banco |

Un visor (rol `viewer`) ve los chips y las ideas, pero ningún gesto abre la hoja y el clic derecho sigue siendo el del
navegador. Mientras se suelta un pin (modo "Marcar un pin en el mapa") los chips se ocultan y el gesto no hace nada.

### Nombre del punto: `GET /api/geocode/reverse`

Ruta nueva junto a la búsqueda (backend `routes/geocode.ts`), con las mismas reglas que `GET /api/geocode`:

- Sesión obligatoria; comparte el límite por usuario (20 por minuto) y por IP (30 por minuto), la compuerta de 1 petición por
  segundo hacia Nominatim (su política de uso) y el caché de 24 horas.
- Las coordenadas se redondean a 4 decimales (unos 11 m) antes de consultar: es la clave del caché del servidor y del cliente
  (`frontend/src/modules/reverseGeocode.ts`, 100 entradas, sin repetir una consulta en vuelo). Un fallo no se guarda.
- Respuestas: `{ name, display_name }` o `null` cuando no hay dirección; 400 `invalid_coordinates`, 429 `geocoder_busy`,
  502 `upstream_unavailable`, 503 `geocoder_not_configured`.
- Un Nominatim propio (`GEOCODER_URL`) tiene que servir `/reverse` junto a `/search`.
- En la build de demostración (geocodificador directo desde el navegador) no se consulta: la hoja usa el nombre "Lugar marcado"
  y lo dice.

Mientras el nombre llega, la hoja dice "Buscando el nombre de este lugar..." en una región `role=status`; si no hay nombre, el
lugar se agrega como "Lugar marcado" y se puede renombrar en la lista.

### Escritura

El lienzo no escribe por su cuenta: pide a la vista de ciudad (`MountedView.canvas`) que use las mismas llamadas del store que
la lista (`addActivity`, `addBankPlace`, `scheduleBankPlace`). Así cada alta pasa por la outbox con su Idempotency-Key, y dar
día a una idea lleva If-Match con la versión de la idea. El lienzo solo usa la API pública del store del banco (lee
`store.trip.bank`, llama `addBankPlace` y `scheduleBankPlace`); la UI del banco es de otro trabajo.

## Accesibilidad

- 2.4.11 (foco no tapado): un marcador que toma el foco o un popup que se abre debajo de los chips se desplaza (`panBy`) hasta
  quedar 8 px por debajo. Un chip que toma el foco se desplaza dentro de la fila (la fila se desplaza de lado cuando los días no
  entran). La barra deja pasar los toques entre chips (`pointer-events: none` en la barra).
- 2.5.7 (arrastre): ninguna acción necesita arrastrar; la tabla de arriba da la alternativa de cada una.
- 2.5.8 (tamaño del objetivo): chips de 32 px de alto con puntero fino y `--jp-target` (44 px) con puntero grueso; ideas 24 px,
  resultados 28 px.
- El mapa suma a su `aria-describedby` un texto que dice cómo agregar desde él (las teclas no tienen etiqueta visible), y lo
  quita cuando no se puede editar.
- El día mostrado se marca con relleno y subrayado, no solo con color. Esquinas rectas; solo tokens de tema (claro y oscuro).

## Movimiento

Tokens de `docs/design/MOTION-SYSTEM.md`: los chips entran con `--jp-dur-enter` y `--jp-ease-out` (opacidad y
`translateY(--jp-motion-shift)`), el marcador del punto apretado aparece con escala, y el cambio de chip usa
`--jp-dur-feedback`. Todo dentro de `@media (prefers-reduced-motion: no-preference)`; el `panBy` del 2.4.11 no se anima con
movimiento reducido.

## Decisiones tomadas en este trabajo

- **Mantener apretado: 500 ms y 10 px de tolerancia.** Más corto choca con el desplazamiento de la página (gestos
  cooperativos); más largo se siente roto. Un segundo dedo cancela (es un pellizco). Tras un toque largo, Android manda un
  `contextmenu` y un `click`: se ignoran en una ventana de 800 ms para no abrir la hoja dos veces.
- **4 decimales** en la consulta inversa (11 m); el lugar se guarda con 6, como un pin soltado.
- **Los chips reemplazan la fila de días bajo el mapa** mientras están: dos selectores del mismo estado confunden.
- **"Resultado de POI":** el mapa no tiene capa de puntos de interés; se toma como "resultado de la búsqueda del plan" dibujado en
  el mapa (hasta 10). Al agregar uno se limpia el buscador.
- **"Agregar a [día]" desde el mapa usa el día de la vista de ciudad** aunque la lista esté mostrando las ideas: el gesto
  eligió el día que la hoja nombra.
- **Las ideas del mapa son las del viaje entero** (el banco no tiene ciudad); las que caen fuera del encuadre de la ciudad no
  se ven.

## Registro de decisión: mapa vectorial (V4-09)

**Decisión (coordinador, 2026-12-17): no adoptar el mapa vectorial ahora.** El lienzo va sobre el mapa raster de Leaflet.

Razones (mediciones de `docs/design/ux-redesign-v4/V4-09-map.md`):

- Peso: unos 445 kB gzip perezosos (MapLibre GL 294 kB más su worker 150 kB), 6,8 veces el techo del chunk mayor de
  `frontend/build/bundle-budget.json`. Una build con el vectorial no pasa el presupuesto estricto sin una clase nueva de
  presupuesto "perezoso" (decisión D1 del dueño, pendiente).
- Primer pintado: 2448 ms contra 826 ms del raster (mediana, Chromium con WebGL por software). Tres veces más lento en el único
  entorno medido.
- Dos motores de mapa: marcadores, foco de día, gestos y pruebas duplicados mientras convivan. La fluidez propia de GL solo
  llega reescribiendo los marcadores sobre MapLibre.
- Necesita WebGL (con caída a raster: un camino más que probar).
- Nada de este paso lo necesita: chips, hoja, marcadores huecos y gestos funcionan igual en Leaflet.

Qué haría que valga la pena revisarlo:

- Una medición en teléfono real (D4 de V4-09) que muestre una ganancia clara de fluidez con GPU.
- Que el "viaje guardado" necesite mapa sin conexión: PMTiles propio (D2 y D3 de V4-09), que solo tiene sentido con el vectorial.
- Que el dueño acepte una clase de presupuesto perezoso para el chunk del mapa (D1).
- Que se decida reescribir los marcadores, el foco de día y los gestos sobre MapLibre (sin eso, la capa bajo Leaflet no da la
  fluidez de GL).

## Pruebas

- `frontend/tests/map-canvas-press.test.ts` (21): mantener apretado, cancelación, temblor, objetivos propios, clic derecho,
  teclas, consulta inversa (redondeo, caché, en vuelo, fallo, idioma), interruptor y declaraciones.
- `frontend/tests/map-canvas.test.ts` (26): chips, teclado, hoja, nombre inverso, ideas huecas, resultados, 2.4.11, y el editor
  real con el interruptor apagado (sin cambios) y encendido (sincronía de días en los dos sentidos, outbox con
  Idempotency-Key, If-Match al dar día a una idea, marcadores huecos solo con los dos interruptores, visor).
- `backend/tests/adversarial/geocode.test.ts`: 13 casos de `GET /api/geocode/reverse`.
- `tests/e2e/map-canvas.spec.ts`: **escrito, sin correr** (no hay navegador en la máquina donde se escribió). Necesita una
  build con los dos interruptores encendidos; sin `MAP_CANVAS_BUILD=1` queda en `fixme`.

## Capturas pendientes

No hay navegador en la máquina donde se hizo; ninguna captura se tomó. Pendientes, en español, claro y oscuro, a 390, 768,
1280 y 1920 px, con `VITE_FEATURE_MAP_CANVAS=true` y `VITE_FEATURE_PLACE_BANK=true` (lint y fotos de
`.claude/skills/ui-review/SKILL.md`, pasos 3 y 4; agregar la vista de ciudad con el interruptor a `layoutPages.ts`):

1. Editor, vista de ciudad (Kioto con 2 días): chips sobre el mapa, "Todos" y un día elegido.
2. La misma con más días de los que entran: la fila de chips desplazada y un chip enfocado.
3. La hoja "Agregar a [día]" abierta tras un clic derecho, con el nombre encontrado y con "Lugar marcado".
4. Una idea hueca junto a los marcadores numerados de un día, y su popup "Agregar a [día]".
5. Resultados de búsqueda dibujados en el mapa (marcador "+").
6. Modo "Marcar un pin en el mapa" con el lienzo encendido (los chips no se ven).
7. A 390 px: pestaña Mapa con los chips a la derecha del zoom (44 px), y la hoja abierta.

Qué mirar en cada una: que los chips no tapen el zoom ni el aviso del pin, que el foco no quede bajo los chips, contraste del
chip elegido y del cuadrado hueco en oscuro.

## Decisiones del dueño y acciones manuales

- Decisión del dueño: encender `FEATURE_MAP_CANVAS` (y, para las ideas en el mapa, `FEATURE_PLACE_BANK`) tras ver las capturas.
- Acción manual del dueño: desplegar el backend con `GET /api/geocode/reverse` antes de encender el interruptor (sin la ruta,
  la hoja agrega "Lugar marcado"). Con un Nominatim propio, confirmar que sirve `/reverse`.
