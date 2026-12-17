# Evaluación heurística y WCAG 2.2 por vista

Fecha: 2026-12-17. Ronda 4 de UX/UI, paso 2 del programa de
[10-ux-ui-profundizacion.md](../roadmap/10-ux-ui-profundizacion.md).

## Base y método

- **Código leído:** rama de la auditoría en b61b82ed, que es origin/main a78b64f5 más documentos. Producción corre
  8429984 (#241). Entre los dos solo entraron #242 (un E2E) y #243 (digests de imágenes), así que el frontend y el tema
  que se leyeron son los de producción.
- **Fuentes:** `frontend/*.html`, `frontend/src/pages`, `frontend/src/modules`, `frontend/src/styles`,
  `frontend/src/components` y el tema de login activo `keycloak/themes/japan-trip-v5` (`active_login_theme` en
  `terraform/keycloak/main.tf:19`).
- **Contexto:** los anexos [01](../../audits/2026-12-12-auditoria-completa/01-ux-ui-en-vivo.md),
  [03](../../audits/2026-12-12-auditoria-completa/03-frontend-design-system.md),
  [04](../../audits/2026-12-12-auditoria-completa/04-frontend-paginas.md) y
  [14](../../audits/2026-12-12-auditoria-completa/14-contraste-produccion.md), el estado de ejecución
  ([15](../../audits/2026-12-12-auditoria-completa/15-estado-ejecucion.md) y
  [17](../../audits/2026-12-12-auditoria-completa/17-estado-ronda-3.md)) y las observaciones P-01 a P-06 de la ficha 10.
- **Sin navegador:** esta evaluación sale de leer código. No hay capturas, no se corrió axe ni un lector de pantalla.
  Cada hallazgo dice dónde está en el código; los que dependen de cómo pinta un navegador real se marcan "a verificar en
  dispositivo".
- **Lo ya arreglado no se vuelve a reportar.** Cuando un hallazgo de la auditoría está cerrado en el código, la vista lo
  nombra en una línea con su commit o con la línea que lo prueba. Si la auditoría lo listó y el estado de ejecución no
  lo cierra, se verificó en el código: lo que sigue abierto aparece con su id original (UX-xx, DS-xx, FP-xx, PRD-xx).

### Escalas

Severidad de Nielsen:

| Valor | Significado |
|---|---|
| 0 | No es un problema de usabilidad |
| 1 | Cosmético: se arregla si sobra tiempo |
| 2 | Menor: prioridad baja |
| 3 | Mayor: prioridad alta |
| 4 | Catástrofe: hay que arreglarlo antes de publicar |

Alcance, usado solo para ordenar el top 10: **1** pocos usuarios o un caso raro, **2** una parte de los usuarios o una
vez por usuario, **3** todos los usuarios de una tarea núcleo, cada vez.

Heurísticas de Nielsen, con la sigla que usa este documento:

| Sigla | Heurística |
|---|---|
| H1 | Visibilidad del estado del sistema |
| H2 | Relación entre el sistema y el mundo real |
| H3 | Control y libertad del usuario |
| H4 | Consistencia y estándares |
| H5 | Prevención de errores |
| H6 | Reconocer antes que recordar |
| H7 | Flexibilidad y eficiencia de uso |
| H8 | Diseño estético y minimalista |
| H9 | Ayudar a reconocer, diagnosticar y recuperarse de errores |
| H10 | Ayuda y documentación |

Criterios nuevos de WCAG 2.2 AA evaluados en cada vista: **2.4.11** Foco no tapado (mínimo), **2.5.7** Movimientos de
arrastre, **2.5.8** Tamaño del objetivo (mínimo, 24 px), **3.2.6** Ayuda consistente, **3.3.7** Entrada redundante y
**3.3.8** Autenticación accesible (mínimo). Resultado: cumple, falla, no aplica o a verificar.

## Hallazgos comunes a todas las vistas

Se cuentan una vez acá y no se repiten en cada vista.

| Id | Hallazgo | Criterio | Sev. | Dónde | Arreglo corto |
|---|---|---|---|---|---|
| C-01 | **Texto en inglés antes de traducir (P-02).** El HTML trae el inglés y `applyI18n` lo cambia recién cuando corre `init()` del módulo principal, después de que bajan y se evalúan todas sus importaciones estáticas. En español se ve inglés durante ese tiempo: "Skip to main content", "Filter by day", "Sun 8", "Loading trip…". La hipótesis de la ficha 10 queda confirmada en el código; el tiempo exacto falta medirlo. | H4; WCAG 3.1.2 a verificar | 2 | `frontend/src/i18n/index.ts:127-149`, `frontend/src/main.ts:48-54`, `frontend/kyoto.html:2,42-45`, `frontend/trip.html:53` | Generar en el build una variante en español de cada HTML (Vite ya transforma los HTML) o, como mínimo, correr `initI18n` desde un módulo chico que se cargue primero, antes del bundle de la página. |
| C-02 | **La barra inferior del teléfono puede tapar el foco.** `<bottom-nav>` es fija (56 px más el área segura) y publica `--jp-bottomnav-h`, pero fuera del editor nada reserva ese alto en `scroll-padding-bottom`. Con teclado externo o acceso por switch, un control enfocado puede quedar debajo de la barra en la landing, el dashboard, la vista del viaje y el perfil. | 2.4.11 falla (a verificar en dispositivo) | 2 | `frontend/src/components/BottomNav.ts:13-19`, `frontend/src/styles/core.css:333` (solo `scroll-padding-top`) | Sumar en `core.css`: `html { scroll-padding-bottom: calc(var(--jp-bottomnav-h, 0px) + var(--jp-safe-bottom, 0px) + 16px); }`, como ya hace `trip-edit.css:14`. |
| C-03 | **Atajos de teclado en pantallas táctiles (UX-16, DS-22).** La búsqueda global muestra "↑↓ navegar, ↵ elegir, esc cerrar" también en un teléfono, donde no hay esas teclas. | H8, H2 | 1 | `frontend/src/components/searchPanel.ts:40-44,550-555`; `searchPanelStyles.ts:139-160` no lo oculta | Ocultar `.keyboard-hint` con `@media (hover: none), (pointer: coarse)`. |
| C-04 | **Con movimiento reducido los indicadores de carga quedan congelados (UX-22).** La regla global deja toda animación en una iteración de 0,01 ms, así que `.loader` y `.loading-bar` dejan de comunicar que algo pasa. | H1 | 1 | `frontend/src/styles/core.css:1923-1930` | Excluir los indicadores de carga y reemplazar el giro por un cambio de opacidad lento, o dejar solo el texto "Cargando…" visible. |
| C-05 | **No hay ayuda.** Ninguna vista tiene un enlace de ayuda, preguntas frecuentes o contacto. El pie tiene solo "Privacidad". Para 3.2.6 esto es "no aplica" (el criterio pide consistencia solo si hay ayuda), pero para H10 es un hueco: alguien trabado en compartir o en guardar sin conexión no tiene adónde ir. | H10; 3.2.6 no aplica | 1 | `frontend/index.html:485`, `frontend/profile.html` (pie) | Una página corta "Cómo funciona" con las cinco tareas núcleo, enlazada en el mismo lugar del pie de todas las vistas. Así 3.2.6 pasa a cumplir desde el primer día. |

Cumple en todas las vistas, verificado en código:

- **Foco visible:** hay un `:focus-visible` global con anillo (`core.css:1884-1887`).
- **Contraste:** DS-01 y DS-02 están cerrados (f9784a5, 93c57cb).
- **Esquinas rectas, sin emojis y estado nunca solo por color:** lo vigilan tests (`docs/practices/ui-standards.md`).

## 1. Landing (`index.html`)

Arreglado después de la auditoría:

- UX-13: fechas de la demo coherentes (`demoTripDates.ts`, 8f3333a).
- Landing en español (UX-09 y la parte de PRD de 14).
- La cuenta regresiva apunta al primer día del itinerario (DS-13).

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| L-01 | **CTA abajo del pliegue en teléfonos bajos (UX-04, sigue abierto).** La foto ocupa el 38 % del alto y el texto arranca debajo. En 320x568 (iPhone SE de primera generación) y en 375x667 con la barra del navegador, "Crear cuenta" queda abajo del pliegue. Producción lo reprodujo (anexo 14). | H8, H7 | 2 | `frontend/index.html:117-124` | `@media (max-height: 700px) { .landing-hero { padding-top: calc(24svh + 12px) } .landing-hero::before { height: 24svh } }` y un título con `clamp` más chico en esa banda. |
| L-02 | **Tres botones del mismo peso visual después del primario.** "Iniciar sesión" y "Ver un itinerario de ejemplo" usan el mismo estilo secundario. El ejemplo es un ancla dentro de la página, pero se ve como otra acción de cuenta. | H4 | 1 | `frontend/index.html:395-399` | Pasar "Ver un itinerario de ejemplo" a enlace de texto debajo de los dos botones (la práctica de controles ya define el enlace de texto como tercer nivel). |

Sin hallazgos en H1, H3, H5, H6, H9 y H10 (fuera de C-05).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | Falla parcial por C-02 |
| 2.5.7 | Cumple: el mapa de la demo tiene la misma información en la lista de ciudades, que son enlaces |
| 2.5.8 | Cumple: los botones de la portada son de 44 px o más, y los controles de Leaflet son de 32 px (UX-15), por encima de 24 |
| 3.2.6 | No aplica (C-05) |
| 3.3.7 | No aplica: no hay formularios |
| 3.3.8 | No aplica: el login es la vista 10 |

## 2. Página de ciudad de la demo (`kyoto.html` y las otras siete)

Arreglado después de la auditoría: UX-13 (fechas) y el país en el idioma de la app (UX-09).

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| D-01 | **Datos de la demo en dos idiomas (P-01).** El itinerario mezcla nombres en español ("Parque Maruyama") con nombres y notas en inglés ("Pontocho Alley", "Kamo River", "Free day", "To be defined", "Very crowded"), y no se traducen. | H4, H2 | 2 | `frontend/src/data/itinerary.ts:113,182-213,273` | Decisión pendiente del dueño en la ficha 10. Si el demo sigue el idioma de la app, llevar notas y nombres genéricos a claves del catálogo, como hizo el backend con `seed-notes.ts`. Si no, escribirlo entero en un idioma y decirlo ("Ejemplo escrito en inglés"). |
| D-02 | **Inglés al primer pintado (P-02).** Es C-01. En esta vista se nota más porque los chips de día ("Sun 8") y "6 days" están en el HTML estático. | H4 | 2 | `frontend/kyoto.html:42-45` | Ver C-01. |
| D-03 | **Noticias y eventos dependen de proxies CORS públicos (P-03, a confirmar).** Las noticias pasan por `allorigins` o `corsproxy`, servicios gratuitos que fallan seguido. Es una explicación probable del "no disponible" en menos de 2 s que se vio en producción; falta probarlo desde un dispositivo propio. El estado de error sí está bien: dice qué falló y ofrece Reintentar. | H1 | 2 | `frontend/src/modules/widgets.ts:173,232-241` | Pasar las noticias por el proxy propio del backend (`/api/city-feed`, que la vista del viaje ya usa) y dejar los proxies públicos solo como respaldo. Si no hay noticias, ocultar el widget en vez de mostrar "no disponible". |
| D-04 | **Botón del hotel que se anuncia como "H" (UX-20, sigue abierto en la demo).** El botón tiene solo `title`, así que el nombre accesible es la letra. La vista del viaje ya lo resolvió con `aria-label` (`trip.html:139`). | H6; WCAG 4.1.2 | 2 | `frontend/kyoto.html:55` (y las otras siete) | Copiar el `aria-label` y la clave `tripPage.centerHotel` de `trip.html:139`. |
| D-05 | **Números de todos los días mezclados en el mapa (P-04).** Sin filtro de día, varios marcadores "1", "2" y "3" se superponen. El color ayuda, pero no alcanza. | H8, H6 | 1 | `frontend/src/modules/map.ts:28` (marcador numerado) | Sin filtro, atenuar al 40 % los marcadores de los días que no se están mirando, o mostrar el número de día ("2·1") en vez del orden. |
| D-06 | **Atribución del mapa en inglés (P-05).** | H4 | 1 | `frontend/src/data/tiles.ts:31,147` | Armar la atribución con una clave del catálogo ("colaboradores de OpenStreetMap"), conservando el enlace. |

Sin hallazgos en H3, H5, H9 y H10 (fuera de C-05).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | Falla parcial por C-02 |
| 2.5.7 | Cumple: la lista del día tiene todo lo que muestra el mapa; Leaflet tiene botones de zoom |
| 2.5.8 | Cumple: marcadores de 28 px y filtros de día de 29 px en puntero fino (UX-15), por encima de 24 |
| 3.2.6 | No aplica |
| 3.3.7 | No aplica |
| 3.3.8 | No aplica |

## 3. Dashboard "Mis viajes" (`dashboard.html`, `pages/dashboard.ts`)

Arreglado después de la auditoría:

- UX-08: el saludo ya no muestra el email. El backend nunca guarda un email como nombre (`backend/src/middleware/user.ts:26`, SV-05, cc9926a).
- UX-14: un solo aviso sin conexión (885cf9d).
- Esqueleto estático en el primer pintado (WP-01).
- El estado vacío solo aparece sin viajes ni invitaciones.

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| B-01 | **Enlace de recuperación con el azul del navegador (UX-19, sigue abierto).** No hay color de enlace global, así que "¿No podés usar tu passkey? Recuperá tu cuenta" sale `#0000ee` en claro. Es el único enlace de la app que se ve así. | H4 | 1 | `frontend/dashboard.html:54-57,108`; `core.css` no define `a { color }` | Un `a { color: var(--jp-accent-text) }` global, o una regla para `.login-prompt-help a`. |
| B-02 | **LCP de unos 3 s con sesión en un móvil medio (UX-07), sin volver a medir.** El esqueleto ya evita el salto, pero el primer contenido real sigue esperando la sesión y `GET /trips`. La lista guardada en el dispositivo (`tripCache().saveList`) no se pinta antes de la respuesta. | H1 | 2 | `frontend/src/pages/dashboard.ts:396` (guarda la lista), `:1199-1208` (espera la sesión) | Pintar la lista guardada apenas se conoce el sujeto del token (stale-while-revalidate) y reemplazarla en silencio. Medir antes y después (paso 1 de la ficha 10). |

Sin hallazgos en H2, H3, H5, H6, H8, H9 y H10 (fuera de C-05).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | Falla parcial por C-02 |
| 2.5.7 | No aplica: no hay arrastre |
| 2.5.8 | Cumple: los botones del aviso de sesión miden 44 px (`dashboard.html:66-69`) |
| 3.2.6 | No aplica. La recuperación aparece en el aviso sin sesión y en el login, en el mismo lugar relativo (debajo de las acciones) |
| 3.3.7 | No aplica |
| 3.3.8 | No aplica: la verificación por código usa `autocomplete=one-time-code` y acepta pegar (`modules/codeInput.ts:64,116`) |

## 4. Creación del viaje (hoja "Nuevo viaje" del dashboard)

Arreglado después de la auditoría:

- REF-03 y UX-03, flag `VITE_FEATURE_DEST_FIRST`, prendido por defecto: el campo "¿A dónde vas?" va primero, el nombre se completa solo y deja de ser obligatorio cuando hay un lugar (`dashboard.ts:536-538`).
- Atajo "5 días" (`modules/dateShortcuts.ts:22`).
- Un resumen visible de las fechas aplicadas (`dateShortcuts.ts:196-204`).
- "Populares en X" debajo del campo.
- UX-02: espera real del rate limit.
- La primera parada se crea con las fechas del viaje y el editor abre en esa ciudad (`dashboard.ts:725-741`).

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| N-01 | **"Redactarlo con IA" tira lo que ya se escribió.** El enlace cierra la hoja y abre el planificador sin pasarle el destino ni las fechas, que hay que volver a cargar. | 3.3.7 falla; H3 | 2 | `frontend/src/pages/dashboard.ts:1193-1197`; `aiPlanner.ts:1926` (`openAiPlanner()` sin argumentos) | Pasar `{ destination, start, end }` a `openAiPlanner` y precargar el primer paso. |
| N-02 | **La fila fija de "Crear viaje" puede tapar el campo enfocado.** La fila de acciones es `sticky` al pie del cuerpo de la hoja. Solo el error del formulario tiene `scroll-margin-bottom`, así que un campo enfocado con Tab (descripción, fechas) puede quedar debajo de la fila. | 2.4.11 falla (a verificar) | 2 | `frontend/src/styles/dashboard.css:17-26`; `sheet.css:119` (cuerpo con scroll) | `scroll-padding-bottom: 84px` en el cuerpo de la hoja de creación, el mismo valor que ya usa `#create-trip-error`. |
| N-03 | **Un campo de más.** "Descripción" está siempre visible, aunque es opcional y no se usa para crear el viaje ni para la primera parada. En 390 px suma un campo más entre las fechas y el botón. | H8 | 1 | `frontend/dashboard.html:192-196` | Plegarla detrás de "Agregar una descripción", o sacarla de la creación (se edita en el editor). |
| N-04 | **El inicio del viaje queda en "hoy" si solo se toca la duración.** "5 días" arranca hoy cuando no hay fecha de inicio, y los atajos de inicio ("Hoy", "Próximo lunes", "Mes que viene") están plegados detrás de "Elegir fechas". El resumen lo dice, pero es fácil crear un viaje que empieza hoy sin querer. | H5 | 1 | `frontend/src/modules/dateShortcuts.ts:126-129,172-192` | Mostrar los tres atajos de inicio en la misma fila que la duración, sin plegarlos: es un toque, no tres. |

Sin hallazgos en H1, H2, H4, H6, H7, H9 y H10 (fuera de C-05).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | Falla parcial por N-02 |
| 2.5.7 | No aplica |
| 2.5.8 | Cumple: chips y botones con `--jp-target` de 44 px (`dashboard.css:28-30`) |
| 3.2.6 | No aplica |
| 3.3.7 | Falla por N-01. Dentro de la hoja cumple: las fechas pasan a la primera parada y el nombre sale del lugar |
| 3.3.8 | No aplica |

## 5. Editor del viaje (`trip-edit.html`, `pages/trip-edit/`)

Arreglado después de la auditoría:

- UX-12 / FP-01: cola persistida en IndexedDB.
- FP-03: Idempotency-Key en altas.
- UX-03: foco al buscador del día al tocar un día vacío (`cityView.ts:421-430`).
- UX-09 (días y país en el idioma de la app).
- V4-04: el selector Plan | Mapa ya no aparece en Compartir ni en Presupuesto.
- Objetivos de 44 px en táctil (`trip-edit-activity.css:261-274`).
- Modo reordenar con botones (WP-14).

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| E-01 | **El selector flotante Plan | Mapa tapa controles (UX-05, sigue abierto).** Es fijo sobre la barra inferior y se oculta solo con un campo enfocado, la barra de deshacer o el modo reordenar. Un botón enfocado ("Detalles", "Más", el asa) puede quedar debajo: `scroll-padding-bottom` reserva la barra inferior y el teclado, pero no los unos 58 px del selector. Producción lo reprodujo sobre la sección Hotel (anexo 14). La práctica de acciones en el teléfono dice "nada flota sobre el contenido". | 2.4.11 falla; H8 | 2 | `frontend/src/styles/trip-edit.css:14,134-147,164-168` | Pasar el selector a la barra fija `.te-bar` como control segmentado (opción del anexo 01). Si se queda flotante, sumar su alto a `scroll-padding-bottom` y ocultarlo al bajar con el dedo. |
| E-02 | **"+ Agregar" de una sugerencia abre el teclado.** `addPlace` siempre devuelve el foco al buscador. Eso sirve después de buscar, pero no después de tocar una sugerencia: en un teléfono aparece el teclado y tapa las sugerencias que siguen. Lo mismo pasa al tocar un día vacío (E-03). Las dos ayudas para bajar toques chocan entre sí. | H7 | 2 | `frontend/src/pages/trip-edit/views/cityView.ts:243` (foco), `:282-283` (botón de sugerencia) | Pasar `how` a `addPlace` y enfocar el buscador solo cuando el alta vino del buscador; después de una sugerencia, dejar el foco en la sugerencia siguiente. |
| E-03 | **Las sugerencias quedan debajo del buscador y de la lista del día.** El orden es días, panel del día (lista y buscador), sugerencias, hotel. Para usar una sugerencia hay que bajar más allá del compositor, y con el teclado abierto (E-02) no se ven. | H6, H7 | 1 | `frontend/src/pages/trip-edit/views/cityView.ts:202-211` | Mostrar las sugerencias dentro del buscador cuando está vacío (patrón "Populares en Kioto" del anexo 01), con un "+" de un toque. |
| E-04 | **Compartir y Presupuesto son íconos sin texto en el teléfono.** Debajo del ancho de teléfono el texto queda oculto y solo se ve el ícono de 24 px. El nombre accesible está, pero quien ve el ícono tiene que adivinar. La práctica del recorrido de usuario nuevo pregunta justo por los botones de solo ícono. | H6 | 2 | `frontend/trip-edit.html:51-52`; `frontend/src/styles/trip-edit.css:543-548` | Mostrar la palabra debajo del ícono (como la barra inferior), o pasar las dos acciones a una fila de texto bajo el título. |
| E-05 | **El rol de una invitación arranca en "Lector".** Para invitar a alguien que edita hace falta abrir un select nativo: dos toques, tres en iOS con "Listo". El orden de `ROLES` decide el valor por defecto. | H7 | 1 | `frontend/src/pages/trip-edit/views/collaboratorsPanel.ts:19,79-80` | Un control segmentado de dos opciones ("Puede ver", "Puede editar") en vez del select: un toque y las dos opciones a la vista. El valor por defecto puede seguir siendo el seguro. |
| E-06 | **La hora sin rótulo visible (UX-11, sigue abierto).** El campo muestra "--:--" sin etiqueta visible; solo tiene `aria-label`. | H6 | 1 | `frontend/src/pages/trip-edit/views/activityRow.ts:80`; `trip-edit-activity.css:123-133` | Un texto fantasma "Hora" en el campo vacío, o la palabra "Hora" encima en la vista ancha. |
| E-07 | **El nombre de cada lugar es un campo siempre editable.** Un toque en el nombre, que en otras apps abre el lugar, acá abre el teclado y deja editar sin querer. El modo reordenar lo resuelve solo mientras está activo. | H5, H4 | 1 | `frontend/src/pages/trip-edit/views/activityRow.ts:79` | Nombre como texto con un toque que abre "Detalles"; editar el nombre dentro de Detalles. Necesita una prueba con personas antes de cambiar. |
| E-08 | **El foco del nombre solo cambia el color del borde.** `.te-act-name:focus` quita el anillo y deja un borde de 1 px. Alcanza para 2.4.7, pero es el indicador más débil de la app. | H1 | 1 | `frontend/src/styles/trip-edit-activity.css:122` | Usar `:focus-visible` con el anillo global, como el resto de los campos. |

Sin hallazgos en H2, H3 (deshacer en altas, bajas y movimientos), H9 (cola con estado en palabras, conflictos 409/412) y
H10 (fuera de C-05).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | Falla por E-01 |
| 2.5.7 | Cumple: "Subir" y "Bajar" en cada fila (`activityRow.ts:88-89,100-104`), el modo reordenar con botones de 44 px (`reorderMode.ts:1-14`), "Mover a otro día" con un select y la hoja del mapa con un toque en el asa (`trip-edit/ui/mapSheet.ts:13`). Un pin se suelta con un toque, no arrastrando |
| 2.5.8 | Cumple: 44 px en táctil y en ventanas de menos de 640 px; 36 px con puntero fino (`trip-edit-activity.css:39-41,95,261-274`) |
| 3.2.6 | No aplica |
| 3.3.7 | Cumple: la hora tipeada y el día recordado no se vuelven a pedir (`lastDay`, WP-13) |
| 3.3.8 | No aplica |

## 6. Planificador con IA (`pages/aiPlanner*.ts`)

Arreglado después de la auditoría:

- FP-02: errores visibles con reintento.
- FP-09: el flujo sobrevive a una recarga.
- La clave sigue AI-BYOK-01 (cb8d240).
- El enlace avisa que hace falta una clave propia.

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| P-1 | **"Hoy" en UTC (FP-16, sigue abierto).** La fecha mínima se calcula con `toISOString()`. En Buenos Aires, después de las 21, "hoy" ya es mañana y no se puede elegir el día actual. | H5, H2 | 2 | `frontend/src/pages/aiPlanner.ts:207-208,277` | Usar `todayIso()` de `modules/dateShortcuts.ts`, que usa el día local. |
| P-2 | **Los chips de "Días" son radios dibujados como casillas (UX-17, sigue abierto).** El mismo ícono de tilde se usa para elegir uno o varios, así que no se distingue el caso de opción única del de varias. | H4 | 1 | `frontend/src/pages/aiPlannerCards.ts:20,49-55` | Un `radioIcon()` (círculo con punto) para `type: 'radio'`. |
| P-3 | **Se piden de nuevo el destino y las fechas cuando se llega desde "Nuevo viaje".** Es N-01. | 3.3.7 | 2 | ver N-01 | ver N-01 |

Sin hallazgos en H1, H3, H6, H7, H8, H9 y H10 (fuera de C-05).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | A verificar: el diálogo tiene `scroll-padding-bottom: 96px` (`ai-planner.css:219`), que debería alcanzar |
| 2.5.7 | No aplica |
| 2.5.8 | Cumple: chips sobre radios y casillas reales, con la etiqueta como objetivo |
| 3.2.6 | No aplica |
| 3.3.7 | Falla por N-01 |
| 3.3.8 | Cumple: la clave se puede pegar y recordar en el dispositivo (WP-17) |

## 7. Vista del viaje y enlace compartido (`trip.html`, `pages/tripDetail.ts`)

Arreglado después de la auditoría:

- PRD-01: los días de estadía.
- PRD-03: una sola acción "Dejar de compartir".
- UX-18 / DS-13: cuenta regresiva.
- Hotel con `aria-label` (`trip.html:139`).
- FP-05: la cola sin reconstruir todo.
- Copia guardada sin conexión (WP-10, OFFLINE-02).

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| V-01 | **Una dirección mal formada culpa al servidor (UX-23, sigue abierto).** Con `?tripId=abc` el backend responde 400 `invalid_id`. En modo dueño, `describeTripError` solo trata 401, 403 y 404, así que el 400 cae en "El servidor tuvo un problema" con Reintentar, que nunca va a funcionar. | H9 | 2 | `frontend/src/modules/tripView.ts:384-421`; `backend/src/routes/trips.ts:289-291` | Tratar 400 igual que 404 en modo dueño ("No encontramos este viaje", sin Reintentar, con enlace a Mis viajes). |
| V-02 | **"Guardar para el viaje" está al final de la página.** Es la acción para la tarea núcleo sin conexión, y está después del mapa, las ciudades, el clima, las noticias y los eventos. En un teléfono son varias pantallas de scroll. El lugar es una decisión del dueño (pasada en dispositivo del 2026-11-19, comentario en `trip.html:180-181`: es una acción de una vez y no debe empujar la cuenta regresiva ni el mapa), así que el arreglo no la mueve. | H6, H7 | 2 | `frontend/trip.html:180-189` | Dejar la sección donde está y sumar un camino corto: un ítem "Guardar para el viaje" en el menú "Más" del encabezado que baje a la sección, y en la semana anterior al viaje una línea de una sola fila arriba ("Tu viaje empieza el lunes: guardalo para usarlo sin conexión"). Si la línea arriba choca con la decisión, queda solo el ítem del menú. |
| V-03 | **La vista pública no invita a nada (UX-21, sigue abierto).** Quien abre un enlace compartido ve el viaje, pero no tiene ningún "Planificá el tuyo" ni "Copiar a mis viajes". | H7 | 1 | `frontend/src/pages/tripDetail.ts:1599-1603` | Un pie discreto en modo público con "Planificá tu propio viaje con TPlan" hacia la landing. Copiar el viaje es una función nueva y necesita decisión de producto. |
| V-04 | **"Loading trip…" en inglés al primer pintado.** Es C-01. | H4 | 1 | `frontend/trip.html:53` | Ver C-01. |
| V-05 | **No hay una acción "Imprimir" ni "Guardar como PDF".** El documento de impresión está bien hecho (vista 9), pero solo se llega a él desde el menú del navegador. En un teléfono está escondido en la hoja de compartir del sistema. | H6, H10 | 1 | `frontend/src/modules/printDoc.ts:1-11`; no hay clave `print.action` en el catálogo | Un ítem "Imprimir o guardar como PDF" en el menú "Más" que llame a `window.print()`. |

Sin hallazgos en H1 (estado de la cola y de la copia guardada en palabras), H2, H3, H5, H8 y H10 (fuera de C-05 y V-05).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | Falla parcial por C-02 |
| 2.5.7 | Cumple: el filtro por día y la lista reemplazan al mapa |
| 2.5.8 | Cumple; el botón "Más" es de 44 px (V4-02) |
| 3.2.6 | No aplica |
| 3.3.7 | No aplica |
| 3.3.8 | No aplica |

## 8. Perfil (`profile.html`, `pages/profile.ts`)

Arreglado después de la auditoría:

- FP-14: el token se refresca antes de llamar a la cuenta.
- PRD-05: un solo término, "passkey".
- Los botones arrancan deshabilitados y se habilitan al tener su manejador.
- Borrar la cuenta (UX-25) estaba bien y sigue igual.

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| R-01 | **El email repetido hasta cinco veces y el salto de diseño (UX-06, sigue abierto).** Sin nombre, `shown` toma `preferredUsername`, que en este realm es el email (`registration_email_as_username = true`, `terraform/keycloak/main.tf:133`). El mismo email va al `h1`, a la bajada, a Nombre, a Email y a Usuario. El HTML arranca con "Mi perfil", sin bajada y con guiones, y después cambia: es el CLS de 0,27 a 0,32 que midió el anexo 01. | H8, H1 | 2 | `frontend/profile.html:42-60`; `frontend/src/pages/profile.ts:466-473` | Sin nombre: `h1` "Tu cuenta", email una sola vez, Nombre "Sin nombre · Agregar" y Usuario oculto cuando es igual al email. Reservar dos líneas en la cabecera (`min-height: 2lh`). |

Sin hallazgos en H2, H3, H4, H5, H6, H7, H9 y H10 (fuera de C-05).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | Falla parcial por C-02 |
| 2.5.7 | No aplica |
| 2.5.8 | Cumple: "Cerrar sesión" de 44 px en todo puntero (`account.css:384-390`) |
| 3.2.6 | No aplica |
| 3.3.7 | Cumple: el email de la cuenta llega solo al diálogo de borrado, que pide escribirlo a propósito (confirmación, permitido por la excepción "esencial") |
| 3.3.8 | Cumple: el cambio de contraseña usa código con `autocomplete=one-time-code` (`modules/passwordChangeDialog.ts:118`); agregar una passkey no pide recordar nada |

## 9. Impresión (`modules/printDoc.ts`, `styles/print-doc.css`)

Sin hallazgos de severidad 2 o más:

- Imprime un documento armado desde los datos, no desde la pantalla: todas las ciudades, no solo la visible.
- Negro sobre blanco sin depender de imprimir fondos.
- Filas y días que no se cortan entre páginas (`print-doc.css:1-8,68-82`).

El único hallazgo es V-05: no hay un botón que lleve a imprimir.

Sin hallazgos en H1 a H9. H10: ver V-05. Los seis criterios de WCAG 2.2 no aplican al papel.

## 10. Login de Keycloak (`japan-trip-v5`) y recuperación (`recover.html`)

Arreglado después de la auditoría:

- PRD-02: "Recordarme" sin tildar (`login-username.ftl:33-42`).
- PRD-05: "passkey".
- IDP-01: recuperar ya no agrega contraseña a una cuenta solo con passkey.
- La recuperación precarga el email y vuelve al login con `login_hint` (`recoverView.ts:63-66,99-102`, V4-06).
- El teclado del teléfono no se abre solo sobre la passkey (`jp-login.js:51-58`).

| Id | Hallazgo | Heur. / criterio | Sev. | Dónde | Arreglo |
|---|---|---|---|---|---|
| K-01 | **El registro pide campos de más y no abre el teclado de email (UX-10, sigue abierto).** El atributo `email` del perfil no tiene `inputType` `html5-email`, así que la plantilla base de Keycloak lo pinta como texto. `firstName` y `lastName` aparecen en el alta aunque sean opcionales. Lo ve cada persona nueva. | H8, H7 | 2 | `terraform/keycloak/main.tf:377-418` | Anotar `inputType = "html5-email"` y `autocomplete = "email"` en `email`. Ocultar `firstName` y `lastName` en el alta (permiso `view` sin `user` en el contexto de registro, o `annotations` con `kc.registration.hidden`, a verificar en Keycloak 26). Es un cambio de realm: va por Terraform y lo aplica el dueño. |
| K-02 | **Orden de tabulación roto en la pantalla de contraseña.** La plantilla usa `tabindex` positivos (2, 4 y 5) en contraseña, ingresar y "¿Olvidaste tu contraseña?". Los controles sin `tabindex` quedan al final: "Mostrar contraseña", que está pegado al campo, se alcanza después del enlace de olvido, y la salida "Volver a TPlan" también. | WCAG 2.4.3 (A); H4 | 2 | `keycloak/themes/japan-trip-v5/login/login-password.ftl:17,36,40`; también `login.ftl:15,24,47,54,59,67` | Quitar todos los `tabindex` positivos y dejar el orden del documento. Es un cambio del tema: clonar como `japan-trip-v6`, según `docs/practices/keycloak-theme-flow-versioning.md`. |
| K-03 | **El título de la pestaña es el mismo en todas las pantallas.** Siempre dice `loginTitle` ("Iniciar sesión en TPlan"), también en el registro, en la contraseña y en la passkey. El anexo 14 lo vio en el registro. | WCAG 2.4.2 (cumple al mínimo); H1 | 1 | `keycloak/themes/japan-trip-v5/login/template.ftl:25` | Usar el mismo texto que el `h1` de cada pantalla: `<title><#nested "header"> · TPlan</title>`. |
| K-04 | **El email del primer paso no pasa al registro.** Quien escribe su email en "Iniciá sesión" y después toca "Crear cuenta" lo tiene que escribir de nuevo. | 3.3.7 (posible; el criterio aplica dentro de un mismo proceso); H7 | 1 | `keycloak/themes/japan-trip-v5/login/login-username.ftl:59-62` | En el clon v6, armar el enlace de registro con `login_hint` o copiar el valor con `jp-login.js`. A verificar que la plantilla base de registro lo lea. |
| K-05 | **La recuperación no deja historial entre pasos (FP-08, sigue abierto).** Email, código y contraseña nueva son un solo documento sin `pushState`. "Atrás" en el paso del código sale de la página y pierde lo cargado. | H3 | 1 | `frontend/src/pages/recoverView.ts:63-66` (solo `replaceState` para el email) | Una entrada de historial por paso, y `popstate` vuelve al paso anterior con el email puesto. |
| K-06 | **Reautenticación en inglés (IDP-14), sin cerrar en el estado de ejecución.** El anexo 14 vio "Enter your password" al borrar la cuenta con la app en español. No se encontró en 15 ni en 17 que se haya cerrado. | H4 | 1 | flujo de reautenticación (anexo 14) | Verificar en vivo con `ui_locales=es` en la llamada de step-up. Si sigue, pasar `ui_locales` en `kc.login({ prompt: 'login' })`. |

Sin hallazgos en H2, H5, H6, H9 y H10:

- La recuperación está en el mismo lugar en cada paso con passkey (`footer.ftl:1-35`).
- No hay selector de idioma, a propósito (KC-I18N-01).

| WCAG 2.2 | Resultado |
|---|---|
| 2.4.11 | Cumple: la tarjeta del login no tiene nada fijo encima |
| 2.5.7 | No aplica |
| 2.5.8 | Cumple: los botones del tema son de bloque y 44 px |
| 3.2.6 | Cumple: la ayuda que hay (recuperar la cuenta) aparece en el mismo orden relativo en cada paso de passkey y en la pantalla del usuario |
| 3.3.7 | Cumple en la recuperación. Posible falla por K-04 |
| 3.3.8 | Cumple: passkey; contraseña con `autocomplete=current-password` y pegar permitido; usuario repetido en un campo oculto para el gestor de contraseñas (`login-password.ftl:10-13`); códigos con `one-time-code` y pegar (`otpInput.ts:44,124`). Ninguna prueba cognitiva |

## Top 10 entre todas las vistas

Puntaje = severidad × alcance. A igual puntaje va primero lo que toca una tarea núcleo
([tareas-nucleo.md](tareas-nucleo.md)).

| # | Id | Hallazgo | Sev. | Alcance | Puntaje | Tarea núcleo |
|---|---|---|---|---|---|---|
| 1 | E-02 | "+ Agregar" de una sugerencia abre el teclado y tapa las sugerencias siguientes | 2 | 3 | 6 | (b) |
| 2 | E-01 | El selector Plan \| Mapa tapa controles y el foco (2.4.11) | 2 | 3 | 6 | (b), (c) |
| 3 | K-01 | Registro con nombre y apellido opcionales y sin teclado de email | 2 | 3 | 6 | antes de (a) |
| 4 | C-01 | Inglés en el primer pintado de todas las vistas en español (P-02) | 2 | 3 | 6 | todas |
| 5 | V-02 | "Guardar para el viaje" al final de la página | 2 | 2 | 4 | (e) |
| 6 | E-04 | Compartir y Presupuesto solo con íconos en el teléfono | 2 | 2 | 4 | (d) |
| 7 | R-01 | Perfil con el email repetido y salto de diseño | 2 | 2 | 4 | - |
| 8 | L-01 | CTA de la landing abajo del pliegue en teléfonos bajos | 2 | 2 | 4 | - |
| 9 | D-01 | Datos de la demo en dos idiomas (P-01) | 2 | 2 | 4 | - |
| 10 | K-02 | `tabindex` positivos en el login: orden de foco roto (2.4.3) | 2 | 2 | 4 | - |

Fuera del top por poco: N-01 / P-3 (la IA tira el destino y las fechas, 3.3.7), N-02 (fila fija que tapa el foco en
la hoja), P-1 (fecha en UTC), V-01 (400 que culpa al servidor) y C-02 (barra inferior que tapa el foco).

**Lectura honesta:** no se encontró nada de severidad 3 o 4. La auditoría y las tres rondas cerraron los problemas
grandes de estado (UX-01, UX-02), de pérdida de datos (UX-12, FP-01) y de costo de la tarea central (UX-03, en buena
parte). Lo que queda es fricción repartida:

- dos ayudas de UX-03 que chocan (E-02 contra E-03);
- controles flotantes o fijos que tapan el foco (E-01, N-02, C-02);
- idioma (C-01, D-01);
- acciones clave escondidas (V-02, E-04).

Todo esto es de esfuerzo chico y ninguno cambia el contrato público.

## Lo que esta evaluación no cubre

- **Lector de pantalla real:** VoiceOver en iOS y TalkBack en Android.
- **Pasada completa de teclado:** está en la ficha 10, paso 2.
- **Entrada en japonés con IME:** FM2-01 y FM2-02.
- **Capturas en 390, 768, 1280 y 1920, en claro y oscuro:** siguen pendientes de ui-review. Las vistas a capturar para
  confirmar estos hallazgos:
  - E-01 en 390.
  - L-01 en 320x568 y 375x667.
  - R-01 en 390 con una cuenta sin nombre.
  - N-02 en 390 con el teclado abierto.
  - K-01 en 390.
- **Medición de CLS y LCP:** UX-06, UX-07 y el `VITE_VT_EXPECT_MAP` pendiente. Va en el paso 1, con el protocolo de
  [tareas-nucleo.md](tareas-nucleo.md).
