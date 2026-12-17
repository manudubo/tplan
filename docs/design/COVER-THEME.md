# Tema del viaje a partir de su portada

Estado: implementado detrás de `VITE_FEATURE_COVER_THEME`, apagado por defecto (`FEATURE_COVER_THEME=false` en
`deploy/selfhost/.env`). Origen: auditoría 2026-12-12, anexo 03, ideas I-5 e I-6; ficha 10 del roadmap.

## Hipótesis

Si cada viaje toma su color de la foto de portada, la persona reconoce sus viajes más rápido en el dashboard y siente
el viaje como propio, sin elegir nada. La condición es que el color nunca baje el contraste: se calcula, no se confía.

## Método

1. **Semilla** (`frontend/src/modules/coverTheme.ts`, `seedFromPixels`). La portada subida (un WebP de unos 100 KB que
   llega como `blob:` del mismo origen) se dibuja a 48×48 en un canvas fuera de pantalla. Cada píxel de tono medio
   (L entre 0,2 y 0,92) vota por su tono en un histograma de 36 bins, con peso igual a su croma. Gana la ventana de tres
   bins vecinos con más peso; la semilla es la media circular, ponderada por croma, dentro de esa ventana. Es
   determinista y no depende del orden de los píxeles. Sin dependencias nuevas: es la idea del "score" de Material You
   reducida a un histograma.
2. **Caídas a los tokens por defecto.** Menos del 20 % de píxeles de tono medio (foto nocturna o quemada), menos del 3 %
   de píxeles con color en el tono ganador, croma de la semilla menor que 0,04 (casi gris), o L de la semilla fuera de
   0,2 a 0,92. También si ninguna luminosidad hace pasar todos los pares (no pasa en el barrido de los tests).
3. **Derivación en OKLCH** (`deriveCoverTheme`). Se conservan el tono y el croma (tope 0,16 en claro y 0,12 en oscuro).
   La L parte de un tono fijo por tema, 0,52 en claro y 0,80 en oscuro (como los tonos 40 y 80 de Material), y se mueve
   de a 0,005 solo hacia donde sube el contraste hasta que pasan todos los pares. Cada color se lleva a la gama sRGB
   bajando croma (CSS Color 4) y se mide en los 8 bits que se pintan.
   - Claro: acento oscuro, relleno igual al acento, tinta blanca.
   - Oscuro: acento claro, relleno claro con tinta casi negra del mismo tono, como `--jp-success-fill`.
4. **Aplicación** (`coverThemeApply.ts`, `styles/cover-theme.css`). Propiedades `--cover-l-*` y `--cover-d-*` en un
   solo elemento: la tarjeta del dashboard, la cabecera de `trip.html` o la barra del editor. El CSS las convierte en
   `--jp-accent*`, `--jp-on-accent` y `--jp-focus-ring` dentro de ese elemento. Nunca toca el chrome, el login ni los
   colores de error, éxito o advertencia.
   - El tema claro u oscuro elegido decide qué juego se usa, también si se cambia con la página abierta.
   - Con `prefers-contrast` distinto de `no-preference`, o con `forced-colors`, quedan los defaults.
   - `oklch()` donde el navegador lo soporta; hex sRGB en el piso (Chrome 100 a 110 no tienen `oklch()`).
5. **Caché.** La semilla se guarda por viaje y versión de portada en `localStorage` (60 como máximo) y se borra con la
   caché de portadas al cerrar sesión. Una portada nueva es una versión nueva y se vuelve a leer.
6. **Sin salto de layout.** Solo cambian custom properties y dos atributos, y solo después de conocer el color. La
   primera lectura funde solo el color (200 ms, `--jp-dur`); con `prefers-reduced-motion` no hay fundido. Una semilla
   guardada se aplica sin fundido.

## Garantías de contraste

Comprobadas en `frontend/tests/cover-theme.test.ts` sobre 14 semillas borde (gris, casi negro, casi blanco, amarillo y
azul saturados, primarios, marrón, cielo pálido) y un barrido de 720 semillas (36 tonos × 4 cromas × 5 luminosidades),
en el hex y en el `oklch()` escrito, contra cada superficie del tema (`--jp-bg`, `--jp-surface`, `--jp-surface-raised`;
el test las compara con `core.css`):

| Par | Mínimo |
|---|---|
| Acento y su hover sobre cada superficie (texto, links) | 4,5:1 |
| Acento sobre su tinte sutil (8 % claro, 15 % oscuro) | 4,5:1 |
| Relleno y su hover contra la superficie (no texto) | 3:1 |
| Tinta sobre el relleno y sobre su hover | 4,5:1 |

La búsqueda exige 0,05 más que cada mínimo, para que el redondeo no lo rompa.

## Qué medir

- **Costo:** tiempo de `seedFromPixels` más el dibujo en un Android de gama media. Objetivo: menos de 30 ms por portada
  nueva; cero con la semilla guardada.
- **Cobertura:** porcentaje de portadas reales que caen a los defaults. Si pasa del 40 %, revisar los umbrales.
- **Reconocimiento:** en la prueba con personas (ficha 10, paso 6), tiempo hasta abrir un viaje nombrado en un
  dashboard con cinco o más viajes, con el flag encendido y apagado.
- **Estabilidad:** CLS sin cambio (debe quedar en 0) e INP sin cambio en dashboard, `trip.html` y editor.

## Riesgos

- **Fotos de personas.** La piel suele ser el tono con más croma: muchos viajes quedarían terracota o naranja. Mitigación
  posible si la medición lo muestra: bajar el peso de la franja de tono 30 a 70 cuando la L es de piel.
- **Choque con la marca.** El índigo de TPlan desaparece en las vistas del viaje. El rojo de una portada puede leerse
  como error y el verde como éxito. El estado nunca va solo por color (`ui-standards.md`) y los tokens de estado no se
  tocan, pero conviene mirarlo con capturas antes de encender.
- **Consistencia.** Botones de la misma acción con colores distintos según el viaje. Por eso el tema queda acotado a
  tres elementos y no llega a hojas ni diálogos.
- **Portadas por link** (por ejemplo Wikimedia) no se leen: son de otro origen y ensuciarían el canvas. Quedan con los
  defaults.

## Pendiente

- Capturas, sin navegador en este entorno: dashboard con viajes con portada, `trip.html` con portada y editor
  (`trip-edit.html`), a 390, 768, 1280 y 1920 px, en claro y oscuro, con el flag encendido. Además una portada gris (debe
  verse igual que con el flag apagado) y una amarilla saturada.
- Medir en 20 portadas reales antes de proponer encenderlo.

## Lentes móvil y escritorio

- Sin cambio de layout, alturas ni objetivos táctiles: solo color. Mismo comportamiento a cualquier ancho.
- En pantallas anchas, la tarjeta sola en su grupo (horizontal) lleva el color igual que en la grilla.
