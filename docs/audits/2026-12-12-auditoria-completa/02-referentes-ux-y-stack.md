# Marco de referencia UX y decisión de stack (REF)

TPlan no es una app "de Web Components": tiene 4 custom elements (`travel-nav`, `SearchBar`, `BottomNav`, `AuthGuard`) y el resto es DOM imperativo más un mini-framework propio que creció adentro del editor. Ese mini-framework tiene signals (`signals.ts`), hyperscript (`h.ts`), reconciliación por clave (`reconcile.ts`) y un router dentro del documento (`appRouter.ts`). Sobre eso hay una plataforma web muy bien aprovechada: View Transitions entre documentos, Speculation Rules, popover, `@starting-style`, CSP con hashes, presupuestos de bundle y ratchets de tokens. El techo hoy no es la plataforma sino el costo de mantener dos paradigmas a mano siendo una sola persona, y el peso del editor: `trip-edit` carga 186 KB gzip de JS en 56 scripts, por encima del disparador de 150 KB que el propio repo fijó en `QWIK-EVALUATION.md:114`.

Frente a los líderes (Wanderlog, TripIt, Google Maps, Airbnb, Linear, Todoist), a TPlan le faltan cuatro piezas:

- crear el viaje empezando por el destino
- un banco de ideas sin día asignado
- optimización de ruta
- captura rápida en lenguaje natural o importación de reservas

La base de deshacer, modo offline, vista "hoy" y escritura de horas tipeadas ya está.

La recomendación de stack es **Svelte 5 adoptado como capa de componentes dentro del MPA Vite actual, con migración estrangulador por vista**, empezando por las primitivas compartidas y el dashboard, y dejando el editor para cuando el patrón esté probado. Gana en la matriz ponderada (90/100) y sigue primero en las tres variantes de pesos que probé. La decisión de SvelteKit queda para el final y no es necesaria para cobrar el beneficio. El esfuerzo estimado es de 10 a 16 semanas-persona.

Backend y base de datos:

- Se queda Hono sobre Node, con plan de subida a Hono 5 y retiro del runtime Workers.
- Se queda Postgres, con subida a 17/18.

---

## Hallazgos

Resumen por severidad: Crítico 0, Alto 0, Medio 4, Bajo 3, Info 3.

### Medio

#### REF-01: Dos paradigmas de UI a mano (DOM imperativo + mini-framework propio) para una sola persona

- **Dónde:**
  - `frontend/src/pages/trip-edit/signals.ts:1-88`: `signal`/`effect`/`computed`/`batch` propios; los efectos corren sincrónicos al escribir.
  - `frontend/src/pages/trip-edit/ui/h.ts:1-126`: fábrica de DOM.
  - `frontend/src/pages/trip-edit/ui/reconcile.ts:1-70`: reconciliación por clave.
  - `frontend/src/modules/appRouter.ts:1-20`: router dentro del documento para no repetir el check de Keycloak de unos 2,6 s.
  - Archivos de página imperativos gigantes:
    - `frontend/src/pages/tripDetail.ts` (1986 líneas)
    - `frontend/src/pages/aiPlanner.ts` (1752 líneas)
    - `frontend/src/styles/core.css` (2441 líneas)
  - La duplicación de fábricas de DOM ya figura en el informe de páginas (FP-45 / FP-22). Acá se suma la lectura de arquitectura.
- **Por qué importa:**
  - El repo tiene un framework reactivo casero sin documentación pública, sin herramientas (devtools, lint de dependencias reactivas, HMR por componente) y sin comunidad. Una sola persona tiene que mantenerlo.
  - Ese framework convive con otro estilo, el imperativo con `document.getElementById`: 102 de los 316 archivos de test del frontend consultan el DOM directamente.
  - Cada feature nueva tiene que elegir paradigma, y cada agente de IA que toca el código tiene que aprender ambos.
  - La deuda crece con el editor, que es justamente donde va a estar el trabajo de producto (banco de ideas, optimizar ruta, colaboración).
- **Cómo arreglarlo:**
  - Elegir un único modelo de componentes con reactividad de grano fino compilada. La recomendación es Svelte 5 (ver la sección de stack). Migrarlo por estrangulador, sin big bang.
  - El primer paso concreto es un adaptador que permita montar un componente Svelte dentro de cualquier página actual:

    ```ts
    // frontend/src/modules/island.ts (nuevo)
    import { mount, unmount, type Component } from 'svelte';
    export function mountIsland<P extends Record<string, unknown>>(
      target: HTMLElement, C: Component<P>, props: P,
    ): () => void {
      const inst = mount(C, { target, props });
      return () => unmount(inst);
    }
    ```

  - Los signals de `store.ts` pasan a runes en módulos `.svelte.ts`, que preservan la semántica de `signal`/`computed`.
  - `h()` + `reconcile()` se reemplazan por `{#each items as it (it.id)}`.
  - Lo agnóstico de framework se mantiene tal cual: auth, saveQueue, modelo, changeQueue, i18n, SW y los plugins de build.
- **Esfuerzo:** L (programa de 10 a 16 semanas; el primer paso es S).

#### REF-02: El editor ya cruzó el umbral de peso que el propio repo fijó para reconsiderar el stack

- **Dónde:**
  - `docs/design/QWIK-EVALUATION.md:114`, que dice "(e) a measured bundle problem appears (for example `trip-edit` above 150 KB gzip)".
  - Medición sobre `frontend/dist` (build del 2026-12-12 01:36), JS inicial por página con gzip -9:

    | Página | JS inicial gzip | Scripts | CSS gzip |
    |---|---|---|---|
    | index / ciudades | 65 KB | 30 | 10 KB |
    | dashboard | 79 KB | 33 | 16 KB |
    | trip | 114 KB | 48 | 19 KB |
    | trip-edit | **186 KB** (brotli 163 KB) | **56** | 28 KB |

  - Chunks mayores: `trip-edit` 47 KB gzip, `leaflet` 43 KB, `aiPlanner` 42 KB (ya diferido) y `tripDetail` 19 KB.
- **Por qué importa:**
  - En un teléfono de gama media, 186 KB gzip son unos 560 KB de JS para parsear y compilar.
  - 56 requests de módulo agregan cascada aunque haya modulepreload.
  - El INP del editor, que es la pantalla de más interacción, es la métrica que más va a sufrir (umbral bueno ≤200 ms en p75, ver web.dev más abajo).
  - El propio documento de decisión dice que este es el disparador para revisar.
- **Cómo arreglarlo:**
  1. Ya mismo, sin framework: en `vite.config.ts` agrupar los chunks chicos del editor en 3 o 4 grupos con `codeSplitting`, que ya se usa para leaflet. El objetivo es bajar de 56 a unos 15 scripts.
  2. Diferir lo que no está en el primer render: la pestaña Mapa (leaflet completo), el presupuesto y la hoja de compartir.
  3. Bajar el presupuesto de `trip-edit` en `build/bundle-budget.json` a 150 KB y dejar que el ratchet empuje.
  4. Al migrar a Svelte, el runtime cuesta unos pocos KB y las vistas compiladas suelen ser más chicas que el `h()` equivalente más la lógica de reconciliación. Medir en el spike de la fase 0.
  5. Medir INP real con `web-vitals` (atribución) en el editor antes y después.
- **Esfuerzo:** M.

#### REF-03: Crear un viaje empieza por el nombre, no por el destino

- **Dónde:**
  - `frontend/dashboard.html:158-162`: el primer campo es `Trip name *` (`#trip-name`, `required`).
  - Después vienen fechas opcionales con chips y una descripción, y el enlace a la IA está al final.
  - `docs/design/TRIP-CREATION-UX.md` ya anota que el modal del dashboard "still creates the trip directly".
  - Captura del flujo real: (entorno de la auditoría, no incluido).
- **Por qué importa:**
  - El nombre es un dato de administración. La decisión mental del usuario es "a dónde y cuándo".
  - Wanderlog ("Where to?") y Airbnb ("Where") arrancan por destino y derivan el nombre.
  - Pedir un nombre antes de tener contenido es fricción en el primer momento, que es el de mayor abandono. Lo explican:
    - la ley de Hick (decidir un nombre es una elección abierta)
    - el efecto de gradiente de meta (el primer campo debería acercar al resultado)
  - Además, con el destino primero se puede:
    - sugerir fechas
    - centrar el mapa
    - precargar ideas (Wikidata ya está integrado en `suggestions.ts`)
- **Cómo arreglarlo:**
  - Reordenar a: "¿A dónde vas?", con autocompletado de ciudad o país reutilizando el geocoder del editor; después duración (los chips actuales); y "Nombre" pasa a opcional, autogenerado como "Lisboa, mayo 2027" y editable inline después.
  - El esbozo en `dashboard.html`:

    ```html
    <div class="form-group">
      <label for="trip-dest" data-i18n="create.dest">Where to?</label>
      <input id="trip-dest" name="destination" required autocomplete="off" enterkeyhint="next"
             role="combobox" aria-expanded="false" aria-controls="trip-dest-list">
    </div>
    <!-- chips de duración (sin cambios) -->
    <details class="form-group">
      <summary data-i18n="create.nameOptional">Name (optional)</summary>
      <input id="trip-name" name="name" maxlength="255">
    </details>
    ```

  - En `dashboard.ts:653` (`createTrip`), si `name` viene vacío, componerlo con destino y mes.
- **Esfuerzo:** M.

#### REF-04: Faltan cuatro patrones de producto que los líderes consideran básicos

- **Dónde:** brechas de producto verificadas por búsqueda en `frontend/src`:
  - No hay bucket de lugares sin día.
  - No hay optimización de ruta. Solo `modules/intel/travel.ts` estima tiempos offline.
  - No hay importación de reservas.
  - No hay presencia ni colaboración en vivo: lo único es `BroadcastChannel` en `auth/crossTab.ts`, que sincroniza pestañas del mismo usuario.
  - El detalle con fuentes está en los patrones P-05, P-06, P-08 y P-10 más abajo.
- **Por qué importa:**
  - Son las cuatro cosas por las que la gente elige Wanderlog o TripIt:
    - juntar ideas antes de decidir
    - ordenar el día sin pensar
    - no tipear lo que ya está en un mail
    - planificar con otra persona
  - Sin el banco de ideas, el usuario tiene que asignar un día para guardar algo, lo que contradice cómo se planifica: primero recolectar, después ordenar.
- **Cómo arreglarlo, en orden de valor/esfuerzo:**
  1. **Banco de ideas:** un pseudo-día `unscheduled` en el modelo (columna `day_id NULL` en actividades), una sección fija arriba del plan y "mover a día" con el endpoint `/move` que ya existe.
  2. **Optimizar el día:** un TSP chico (≤25 paradas, nearest neighbour + 2-opt en un Worker) usando las distancias de `travel.ts`, con un banner "Ruta optimizada · Deshacer" (el snackbar ya existe).
  3. **Importar reserva pegando texto:** pegar el mail o el PDF en un campo, parsear con la IA BYOK que ya existe y devolver una tarjeta de confirmación. No hace falta casilla de correo propia en v1.
  4. **Presencia:** queda para cuando haya colaboración (ver Innovación: local-first).
- **Esfuerzo:** L en total (1 y 2 son M cada uno).

### Bajo

#### REF-05: `theme-color` y fondo crítico no coinciden con los tokens

- **Dónde:**
  - `frontend/build/mobileMetaPlugin.ts:22-23` (`#f5f5f7` / `#000000`, con un comentario que dice que coinciden con `--jp-bg`)
  - `frontend/src/modules/theme.ts:106` (mismos valores)
  - `frontend/index.html:6,28-29` (`theme-color #f5f5f7`, `html{background:#f5f5f7}` y `[data-theme=dark]{background:#000}`), y el mismo bloque crítico en las otras páginas
  - Los tokens reales:
    - `frontend/src/styles/core.css:163`: `--jp-bg: #f6f3ee`, el papel cálido de "Editorial Minimal"
    - `core.css:258`: `--jp-bg: #121214` en oscuro
- **Por qué importa:**
  - La barra del navegador en Android, la barra de estado en iOS y el primer pintado muestran un gris frío o un negro puro. Después la página pinta crema o gris carbón.
  - En oscuro se ve un salto de negro a #121214 en cada navegación y una franja de distinto color arriba.
  - Es justo lo que la guía de Liquid Glass y M3 piden evitar: que el chrome del sistema se integre con el contenido.
- **Cómo arreglarlo:** una sola fuente de verdad.

  ```ts
  // build/mobileMetaPlugin.ts
  export const THEME_COLOR_LIGHT = '#f6f3ee'; // = --jp-bg (core.css:163)
  export const THEME_COLOR_DARK  = '#121214'; // = --jp-bg dark (core.css:258)
  ```

  - `theme.ts:106` importa esas constantes en lugar de repetirlas, y el CSS crítico de cada HTML usa los mismos valores.
  - Agregar un test de ratchet que lea `core.css` y compare con las constantes.
- **Esfuerzo:** S.

#### REF-06: Los chips de opción única del planificador IA muestran un tilde de casilla

- **Dónde:** `frontend/src/pages/aiPlannerCards.ts:49-54`. `chipGroup` usa `radio` cuando `!o.multi`, pero siempre renderiza `checkIcon()`. En pantalla, los chips de días (3/5/7/10/14) parecen casillas múltiples ((entorno de la auditoría, no incluido)).
- **Por qué importa:** por la ley de Jakob, la gente espera que un control que se ve como casilla permita varias opciones. El lector de pantalla anuncia "radio" (bien), pero lo visual contradice al semántico. El usuario prueba tocar dos y ve que se desmarca el primero.
- **Cómo arreglarlo:**

  ```ts
  return el('label', { class: 'ai-chip', for: input.id },
    input, o.multi ? checkIcon() : null, el('span', {}, ...));
  ```

  - En los chips de opción única, el estado seleccionado se marca con relleno y borde, como los chips de duración del dashboard. Además hay que mantener una señal que no dependa del color (regla del dueño), por ejemplo borde de 2 px y peso tipográfico.
- **Esfuerzo:** S.

#### REF-07: Las páginas de ciudad son ocho copias a mano que ya divergieron

- **Dónde:**
  - `frontend/tokyo.html:57` tiene `aria-label="Center map on hotel"` en el botón "H".
  - `kyoto.html:55`, `osaka.html:53` y las demás solo tienen `title`.
  - Las leyendas y `role="list"` solo están en tokyo.
  - Los rangos de fechas dicen 2026 (por ejemplo `hakone.html:42`), mientras la cuenta regresiva de la demo apunta a 2027 (`index.html:410`). El desfase de fechas ya está reportado como FP-45, y la `tablist` sin paneles como FM1-09. Acá el foco es la causa.
- **Por qué importa:**
  - El botón "H" sin nombre accesible en 7 de 8 páginas incumple WCAG 4.1.2, porque `title` no es un nombre confiable.
  - La causa de fondo es que cada página se mantiene a mano. Cualquier arreglo hay que hacerlo ocho veces y alguna se olvida.
- **Cómo arreglarlo:** generar las ocho páginas desde `src/data/itinerary.ts` con un plugin de Vite, en la línea de los que ya existen (`todayManifest`, `mobileMeta`): una plantilla y datos por ciudad. Si se adopta Svelte o Astro, este es un caso natural de prerender estático. Mientras tanto, copiar el `aria-label` a las siete páginas que faltan.
- **Esfuerzo:** S (parche) / M (generación).

### Info

#### REF-08: Documentación de referencia desactualizada

- **Dónde:**
  - `README.md:21` dice "Vite 5 + TypeScript, Leaflet, Keycloak.js", pero el repo está en Vite 8 con Rolldown y no menciona MapLibre.
  - `README.md:73` y `:121` mencionan Railway como ruta.
  - `docs/design/DESIGN-TOKENS.md:3,40,111` ubica los tokens en `main.css`, pero viven en `core.css`.
- **Por qué importa:** los agentes de IA y quien llegue nuevo parten de esos documentos.
- **Cómo arreglarlo:** actualizar las tres referencias. Agregar a `DESIGN-TOKENS.md` una línea que apunte a `core.css:163`/`:258` como fuente de `--jp-bg`.
- **Esfuerzo:** S.

#### REF-09: View Transitions entre documentos ya es Baseline; quedan mejoras disponibles

- **Dónde:** `frontend/src/styles/core.css:2060` (`@view-transition { navigation: auto; }`) y `:2067-2068` (nombres `site-nav`, `site-map`).
- **Por qué importa:**
  - Con Firefox 162, las View Transitions entre documentos son Baseline "newly available" desde el 2026-12-08. Ya no son una mejora solo de Chromium y Safari.
  - Interop 2026 incluye `rel=expect` / `blocking=render`, que evita que la transición arranque antes de que el elemento destino exista. Eso es relevante porque el mapa se monta tarde.
- **Cómo arreglarlo:**
  - Agregar `<link rel="expect" href="#map" blocking="render">` en las páginas con mapa compartido, y medir que no empeore el LCP.
  - Revisar `types` de transición (`@view-transition { types: forward }`) para diferenciar ir y volver.
- **Esfuerzo:** S.

#### REF-10: Las versiones mayores del backend avanzaron

- **Dónde:** `backend/package.json` (`hono ^4.13.14`, zod 3, drizzle 0.45).
- **Por qué importa:** Hono 5.0 salió a principios de diciembre de 2026, con estos cambios:
  - solo ESM
  - Node ≥22.12
  - adaptadores separados
  - `c.req.json()` devuelve `unknown`
  - **las cookies firmadas de v4 no validan en v5**

  Si se sube sin plan, las sesiones firmadas se invalidan.
- **Cómo arreglarlo:** ver "Backend y base de datos" en Propuestas.
- **Esfuerzo:** S (planificar) / M (ejecutar).

---

## Lo que está bien

- **Uso de plataforma de primer nivel:**
  - View Transitions entre documentos y dentro del documento, con todas las promesas manejadas (`motion.ts`)
  - Speculation Rules limitadas a páginas públicas, sin `/api` ni `/auth`
  - popover, `@starting-style`, `content-visibility` y container queries

  Es más moderno que el promedio de apps con framework.
- **Rendimiento en las páginas públicas:**
  - landing con 65 KB gzip de JS
  - LCP de 120 a 340 ms en localhost
  - CLS 0 en landing y ciudad
  - preload de la imagen hero con `fetchpriority="high"` y `media` por tamaño, bien reescrito a la base `/PruebaMapJapan/`
- **Disciplina de ingeniería:**
  - presupuestos de bundle por página
  - ratchets de tokens
  - CSP estricta con hashes generada en build
  - 12.887 tests unitarios
  - cobertura de 87 % en el frontend
- **`appRouter`:** resuelve un problema real, los 2,6 s del check de Keycloak por documento, sin cambiar de stack. Es una decisión pragmática bien documentada.
- **Patrones de los líderes ya presentes:**
  - deshacer en vez de confirmar (snackbar + Cmd/Ctrl+Z)
  - vista "hoy" en el viaje
  - viaje offline
  - chips de duración (equivalente a Airbnb Flexible)
  - horas tipeadas en lenguaje natural (`typedTime.ts`)
  - estimación de tiempos entre lugares
  - estado de guardado en una región viva
- **Accesibilidad de base:**
  - chips sobre radios y checkboxes reales
  - `role="radiogroup"`
  - región viva de guardado
  - reglas del dueño: el estado nunca solo por color y sin emojis
- **Investigación previa de calidad:** `docs/design/mobile-ux-v2/research/02-leader-benchmark.md` (P1 a P20) y `ux-redesign-v4/00-research-and-audit.md`. Este marco las actualiza en lugar de reemplazarlas.

---

## Propuestas de mejora y modernización

### A. Benchmark UX: 22 patrones

Estado en TPlan: **Sí** / **Parcial** / **No**. Los que dicen No o Parcial son el backlog de producto. Las leyes UX siguen la formulación de lawsofux.com y las definiciones de NN/g.

| Id | Producto | Patrón | Por qué funciona | Ley UX | TPlan |
|---|---|---|---|---|---|
| P-01 | Wanderlog | Lista del día y mapa sincronizados, con tiempo y distancia entre paradas | Ver el costo de cada elección donde se decide | Proximidad (Gestalt), carga cognitiva | Parcial (estimación offline en `intel/travel.ts`; mapa en pestaña aparte) |
| P-02 | Wanderlog | "Optimize route" por día, eligiendo inicio y fin o sugiriéndolos, con banner para revertir | Delega la parte combinatoria y deja la reversión a mano | Tesler (complejidad conservada: la absorbe el sistema), control del usuario | **No** |
| P-03 | Wanderlog | Colaboración en tiempo real "like Google Docs" | Planificar es social; evita el ida y vuelta por chat | Jakob (modelo Docs) | **No** |
| P-04 | Wanderlog | Planes offline | Funciona donde más se necesita (avión, roaming) | Calm tech: "work even when it fails" | Sí |
| P-05 | Wanderlog / TripIt | Reenviar mails de confirmación para importar reservas (TripIt: `plans@tripit.com`) | Cero tipeo: el dato ya existe | Doherty, menor esfuerzo | **No** (ver REF-04) |
| P-06 | TripIt | Itinerario maestro único con alertas en tiempo real (vuelo, puerta, demora) y recordatorio de check-in (Pro) | Pasa de herramienta a acompañante | Pico-final, calm tech (periferia) | **No** (sin push) |
| P-07 | Wanderlog | Presupuesto con división de gastos | Cierra una tarea social que de otra forma va a una planilla | Gradiente de meta | Parcial (hay presupuesto; división sin verificar) |
| P-08 | Google Maps | Listas compartidas: cualquiera con el enlace agrega lugares y notas, y se vota con reacciones | Decidir en grupo sin reunión | Jakob, prueba social | **No** (sin votación) |
| P-09 | Google Maps / Airbnb | Guardar con un toque (corazón o bandera) sin decidir cuándo | Separa recolectar de decidir | Hick, efecto Zeigarnik (lo pendiente queda visible) | **No** (no hay banco de ideas; REF-04) |
| P-10 | Airbnb | Wishlists como lugar de llegada de lo guardado, después convertible en reserva | Un único destino para "me interesa" | Carga cognitiva | **No** |
| P-11 | Airbnb | Flexible dates: "un fin de semana / una semana / un mes" | Responde cómo piensa la gente al principio | Hick, valores por defecto razonables | Sí (chips 3 días / 1 semana / 2 semanas) |
| P-12 | Airbnb / Google Maps | Mapa + lista con hoja inferior de tres alturas | Mantiene contexto espacial y lista a la vez | Fitts (contenido en la zona del pulgar) | Parcial (`mapSheet.ts` detrás de `?layout=sheet`) |
| P-13 | Apple Maps Guides | Guías curadas y agregar de un toque a "Mis guías" | Arranque en frío resuelto con curaduría | Gradiente de meta, valor por defecto | Parcial (páginas de ciudad demo; sugerencias de Wikidata) |
| P-14 | Wanderlog / Airbnb | Crear empezando por el destino ("Where to?") | El primer dato es el que importa | Hick, gradiente de meta | **No** (REF-03) |
| P-15 | Linear | Cmd/Ctrl+K para "abrir páginas o ejecutar acciones sin dejar el teclado" | Un punto de entrada para todo; se descubre escribiendo | Hick (búsqueda en lugar de menú), Fitts (teclado) | Parcial (Cmd+K busca; no ejecuta acciones) |
| P-16 | Linear | Atajos secuenciales (`G` luego `I`) y `?` que muestra todos | Expertos rápidos sin penalizar novatos | Ley de práctica, divulgación progresiva | Parcial (Cmd+Z; sin `?` ni secuencias) |
| P-17 | Linear / Todoist | UI optimista: todo responde al instante y sincroniza después | Percepción de velocidad | Doherty (<400 ms) | Sí (saveQueue + estado de guardado) |
| P-18 | Notion | Comando `/` para insertar bloques dentro del texto | La paleta aparece donde está el cursor | Fitts, reconocimiento antes que recuerdo | **No** |
| P-19 | Things | Fechas en lenguaje natural en el campo ("17d", "next fri") | Tipear es más rápido que un selector | Fitts, Hick | Parcial (`typedTime.ts` para horas; sin fechas) |
| P-20 | Todoist | Quick Add: un campo parsea fecha, proyecto (`#`), etiqueta (`%`) y prioridad, con resaltado reversible tocando la palabra | Captura en un paso sin formulario; el error se deshace en un toque | Miller (no hay que recordar campos), tolerancia a errores | **No** |
| P-21 | Gmail / Linear / Todoist | Deshacer en lugar de "¿Seguro?" | Quita fricción sin quitar seguridad | Control del usuario (Nielsen #3) | Sí |
| P-22 | TripIt / Wanderlog | Vista "hoy" durante el viaje: lo próximo arriba, el resto colapsado | El contexto cambia de planificar a ejecutar | Calm tech, divulgación progresiva | Sí |

Fuentes del benchmark:

- Wanderlog, Optimize route: https://help.wanderlog.com/hc/en-us/articles/13545624787867-Optimize-route
- Wanderlog, ficha en App Store (colaboración en vivo, importar mails, offline, optimizador, presupuesto y división, guías): https://apps.apple.com/app/id1476732439
- TripIt, ficha en App Store (`plans@tripit.com`, alertas en tiempo real, recordatorios de check-in, precio Pro): https://apps.apple.com/us/app/-/id311035142
- Linear, navegación, Cmd+K, `G` luego tecla y `?`: https://linear.app/enablement/guides/navigating-linear
- Notion, slash commands: https://www.notion.com/help/guides/using-slash-commands
- Things, lenguaje natural en fechas: https://culturedcode.com/things/support/articles/9780167/
- Todoist, Quick Add: https://www.todoist.com/help/articles/use-task-quick-add-in-todoist-va4Lhpzz
- Airbnb, Flexible search (2021-02-24): https://news.airbnb.com/new-flexible-search/
- Google Maps, listas compartidas y reacciones (9to5Google, 2023-11-15) y ayuda: https://support.google.com/maps/answer/7280933
- Apple Maps Guides: https://support.apple.com/guide/iphone/iph0a53d4d7f/ios
- Leyes UX: https://lawsofux.com/
- Fuera de Wanderlog, el patrón mapa + lista con hoja de tres alturas de Airbnb (P-12) no tiene fuente primaria verificada. Lo dejo como observación de uso común.

Prioridad sugerida: P-14, después P-09/P-10 (banco de ideas), después P-02, después P-20 y P-19 (captura), después P-15 con acciones, después P-08 y P-03. P-05 y P-06 son de tamaño L y requieren backend nuevo.

### B. Checklist de trabajo: 52 ítems

Estado: **OK** = verificado en este trabajo; **Parcial**; **No**; **Verificar** = no medido acá (queda para las áreas de accesibilidad y rendimiento). Cada ítem tiene que poder probarse.

**Rendimiento y plataforma (web.dev).** Fuentes:

- https://web.dev/articles/vitals
- https://web.dev/articles/inp
- https://web.dev/articles/bfcache
- https://developer.chrome.com/docs/web-platform/view-transitions

| # | Ítem | Estado |
|---|---|---|
| 1 | LCP ≤2,5 s en p75 en teléfono real (no localhost) | Verificar (localhost 120 a 564 ms) |
| 2 | INP ≤200 ms en p75; >500 ms es malo. Medir el editor con `web-vitals/attribution` | Verificar |
| 3 | CLS ≤0,1 en p75 | Parcial (trip sin sesión 0,092, al límite) |
| 4 | JS inicial ≤100 KB gzip en páginas de app | No (trip 114, editor 186; REF-02) |
| 5 | ≤20 requests de módulo en el arranque | No (editor 56) |
| 6 | Tareas largas partidas (`scheduler.yield()` con fallback) en handlers pesados | Verificar |
| 7 | Imagen LCP con preload, `fetchpriority=high` y formato moderno | OK |
| 8 | Fuentes con preload y `font-display` adecuado | OK (Inter woff2 con preload) |
| 9 | Páginas elegibles para bfcache: sin `unload`; revisar el efecto de `Cache-Control: no-store` (Chrome las admite desde 2025, pero las desaloja si cambian cookies o auth) y de canales abiertos | Verificar (backend usa `no-store` con Authorization) |
| 10 | Speculation Rules solo en rutas seguras, con `eagerness` moderada | OK |
| 11 | View Transitions entre documentos con nombres estables y `rel=expect` donde hay elementos tardíos | Parcial (REF-09) |
| 12 | `prefers-reduced-motion` respetado en todas las transiciones | OK (regla documentada en DESIGN-TOKENS) |
| 13 | `theme-color` = fondo real, en claro y oscuro | No (REF-05) |
| 14 | Trabajo pesado (optimizar ruta, parseo) en Web Worker | No (no existe todavía) |

**Formularios y entrada móvil (NN/g).** Fuentes:

- https://www.nngroup.com/articles/mobile-input-checklist/
- https://www.nngroup.com/articles/web-form-design/

| # | Ítem | Estado |
|---|---|---|
| 15 | Etiqueta visible arriba del campo; el placeholder nunca reemplaza a la etiqueta | OK |
| 16 | Obligatorio u opcional marcado y explicado | Parcial ("*" sin leyenda) |
| 17 | Campos mínimos; lo derivable se deriva (nombre del viaje desde destino) | No (REF-03) |
| 18 | Valores por defecto razonables (fecha, duración) | OK |
| 19 | Teclado correcto (`inputmode`, `type`) y `enterkeyhint` | OK en creación; verificar en el editor |
| 20 | `autocomplete` correcto; autocorrección apagada en nombres propios | Parcial (`autocapitalize=sentences` en el nombre) |
| 21 | Aceptar cualquier formato razonable (horas, fechas, monedas) | Parcial (horas sí, fechas no) |
| 22 | Validación al salir del campo, con el error junto al campo y anunciado | OK (`field-error` + `role=alert`) |
| 23 | Usar capacidades del dispositivo: ubicación para "cerca mío", cámara para reservas o tickets, voz | No |
| 24 | Una columna en móvil y la acción principal en la zona del pulgar | OK |

**Material 3 y M3 Expressive.** Fuentes:

- https://m3.material.io/
- https://developer.android.com/design/ui/wear/guides/get-started/benefits

| # | Ítem | Estado |
|---|---|---|
| 25 | Objetivos táctiles ≥48×48 dp (o espacio equivalente) | Verificar (el botón "H" del mapa) |
| 26 | Barra de navegación con 3 a 5 destinos | OK (4) |
| 27 | Hoja inferior para tareas secundarias, con agarre y cierre por gesto | Parcial (Sheet modal; hoja no modal detrás de flag) |
| 28 | Snackbar con una sola acción (Deshacer), sin bloquear | OK |
| 29 | Chips: los de filtro marcan con tilde y los de elección no | No (REF-06) |
| 30 | Movimiento con propósito: transiciones que explican de dónde viene cada elemento | OK |
| 31 | Expressive solo donde suma claridad. Material reporta que una "minoría fuerte" prefiere lo calmo y que "No amount of emotion can compensate for a lack of clarity". Las métricas de preferencia (+100 %, hasta +170 % de estética) no miden eficiencia | OK (estilo editorial calmo coherente) |
| 32 | Esquinas cuadradas: divergencia deliberada de M3 y HIG (regla del dueño). Aceptable si es consistente | OK (documentar como decisión) |

**Apple HIG y Liquid Glass.** Fuentes:

- https://developer.apple.com/documentation/technologyoverviews/liquid-glass
- https://developer.apple.com/design/human-interface-guidelines/
- WWDC25 sesiones 219 y 356

| # | Ítem | Estado |
|---|---|---|
| 33 | Objetivos ≥44×44 pt | Verificar |
| 34 | El contenido es protagonista: los controles flotan y no compiten (hero de la landing ≈40 % de la primera pantalla) | Parcial |
| 35 | Usar el color con mesura en controles y navegación; el acento se reserva para la acción principal | OK (acento índigo único) |
| 36 | Iconografía estándar y posición de acciones predecible entre pantallas | Parcial (`h.ts` tiene su set de íconos; verificar consistencia con las páginas imperativas) |
| 37 | Respetar áreas seguras (`env(safe-area-inset-*)`) con `viewport-fit=cover` | Verificar |
| 38 | Transparencias y desenfoques solo con contraste garantizado y con fallback para "reducir transparencia" (`prefers-reduced-transparency`) | Verificar |
| 39 | Hojas con alturas (detents) y retorno al contexto anterior | Parcial |

**WCAG 2.2 AA.** Fuentes:

- https://www.w3.org/WAI/standards-guidelines/wcag/new-in-22/
- https://www.w3.org/TR/WCAG22/

| # | Ítem | Estado |
|---|---|---|
| 40 | 1.4.3 / 1.4.11: contraste de texto ≥4,5:1 y de componentes ≥3:1 en ambos temas | Verificar |
| 41 | 1.4.1: el estado nunca se comunica solo por color | OK (regla del dueño) |
| 42 | 2.1.1: todo operable con teclado, incluido el mapa (alternativa de lista) | Parcial |
| 43 | 2.4.7 y 2.4.11 (nuevo en 2.2): el foco es visible y no queda tapado por barras fijas ni por la hoja inferior | Verificar (barra inferior fija + snackbar) |
| 44 | 2.5.7 (nuevo): toda acción de arrastre tiene alternativa de un toque (reordenar, mover pin) | Verificar en el editor |
| 45 | 2.5.8 (nuevo): objetivos ≥24×24 CSS px o con espacio suficiente | Verificar |
| 46 | 3.2.6 (nuevo): la ayuda está en el mismo lugar en todas las páginas | Verificar |
| 47 | 3.3.7 (nuevo): no pedir de nuevo datos ya ingresados en el mismo proceso | Parcial (crear viaje y después configurar) |
| 48 | 3.3.8 (nuevo): autenticación accesible sin pruebas cognitivas; permitir pegar y gestores de contraseñas; passkeys | Verificar en el tema de Keycloak |
| 49 | 4.1.2: nombre, rol y valor correctos; patrones ARIA completos | No (REF-07, FM1-09) |
| 50 | 4.1.3: mensajes de estado en regiones vivas (guardado, deshacer) | OK |
| 51 | Orden de foco y retorno de foco al cerrar diálogos y hojas | Verificar |
| 52 | Idioma de la página (`lang`) actualizado al cambiar el i18n | Verificar |

### C. Decisión de stack frontend

#### Contexto que condiciona la elección

- **Tamaño del código:** unas 57.000 líneas de TS fuera de tests en 363 archivos, más 9.100 de CSS. No son las 65.000 de Web Components del enunciado; de componentes Web reales hay 4.
- **Arquitectura actual:**
  - MPA Vite 8 con 16 HTML
  - CSP con hashes generada en build
  - Keycloak con check-sso y PKCE
  - hosting estático propio
  - backend Hono separado
- **Lo que el MPA ya da:** las páginas públicas son livianas y estáticas, y eso hay que conservarlo.
- **Restricciones:**
  - una sola persona, con ayuda de agentes IA
  - 12.887 tests
  - presupuestos de bundle
  - reglas de diseño propias

#### Matriz ponderada

Escala de 1 a 5 por criterio. Total = Σ(peso × puntaje)/5, sobre 100. Pesos base:

| Criterio | Peso |
|---|---|
| Rendimiento móvil | 15 |
| Bundle | 10 |
| DX | 15 |
| Ecosistema | 5 |
| Testabilidad | 10 |
| Curva de migración | 15 |
| Mantenimiento por 1 persona | 10 |
| Longevidad | 10 |
| View Transitions y SSR/SSG | 5 |
| a11y | 5 |

| Opción (versión npm al 2026-12-12) | Rend | Bundle | DX | Eco | Test | Migr | 1 pers | Long | VT/SSR | a11y | **Total** |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **Svelte 5.60 (+ SvelteKit 3.5 opcional)** | 5 | 5 | 5 | 4 | 4 | 4 | 5 | 4 | 4 | 4 | **90** |
| Astro 7.5 + islas | 5 | 5 | 4 | 4 | 3 | 4 | 4 | 4 | 5 | 3 | 83 |
| Preact 11.3 + @preact/signals 2.12 | 4 | 5 | 4 | 5 | 4 | 4 | 4 | 4 | 3 | 3 | 81 |
| Vue 3.5 / Nuxt 4.7 | 4 | 3 | 4 | 4 | 4 | 3 | 4 | 4 | 4 | 3 | 74 |
| Vanilla + mejoras | 5 | 5 | 2 | 2 | 3 | 5 | 2 | 5 | 3 | 3 | 74 |
| Solid 2.0 / SolidStart 2.2 | 5 | 5 | 3 | 2 | 3 | 4 | 3 | 3 | 3 | 3 | 72 |
| React 19.3 + React Router 8 / Next 16 | 3 | 2 | 4 | 5 | 5 | 2 | 3 | 5 | 4 | 3 | 69 |
| Lit 3.3 (+ @lit-labs/signals) | 4 | 4 | 3 | 3 | 3 | 4 | 3 | 4 | 2 | 3 | 69 |
| Qwik 2.0 (todavía RC) | 4 | 4 | 3 | 2 | 2 | 2 | 2 | 2 | 3 | 3 | 55 |
| Leptos 0.8 (Rust/WASM) | 4 | 2 | 2 | 1 | 2 | 1 | 2 | 2 | 3 | 3 | 44 |
| Flutter web | 2 | 1 | 3 | 3 | 3 | 1 | 2 | 3 | 1 | 1 | 41 |

**Sensibilidad.** Probé tres juegos de pesos alternativos (script en (entorno de la auditoría, no incluido)):

| Variante de pesos | Svelte | Segundo |
|---|---|---|
| "Migración pesa más" (migración 25, 1 persona 15) | 89 | Preact 82 |
| "Rendimiento manda" (rendimiento 25, bundle 15) | 92 | Astro 86 |
| "Ecosistema y longevidad" (eco 15, test 15, longevidad 15) | 88 | Preact 83 |

El primer puesto no cambia en ninguna variante. Vanilla + mejoras solo se acerca cuando la migración domina, y aun así queda 13 puntos abajo.

#### Por qué cada opción quedó donde quedó

- **Svelte 5.**
  - La reactividad de runes es el mismo modelo que `signals.ts`, así que la traducción es casi mecánica: `signal`→`$state`, `computed`→`$derived`, `effect`→`$effect`. Los runes también funcionan en módulos `.svelte.ts`, fuera de componentes.
  - `{#each … (key)}` reemplaza `reconcile.ts`.
  - El compilador emite poco runtime y advierte problemas de a11y en compilación.
  - `mount`/`unmount` permite montar componentes dentro de páginas imperativas existentes, que es la clave del estrangulador: https://svelte.dev/docs/svelte/imperative-component-api
  - SvelteKit tiene configuración `csp` con hash o nonce, y en prerender usa meta con hashes, compatible con la política actual: https://svelte.dev/docs/kit/configuration#csp
  - View Transitions con `onNavigate`: https://svelte.dev/blog/view-transitions
  - Riesgo conocido: los agentes de IA a veces escriben sintaxis de Svelte 4 (`export let`, `$:`). Se mitiga con lint (`eslint-plugin-svelte`), `svelte-check` en CI y un archivo de convenciones para agentes.
- **Astro.** Es muy bueno como cáscara: islas, SSG y View Transitions nativas. Pero adentro de las islas igual hace falta una librería de UI (Svelte o Preact). Para TPlan sería Astro + Svelte, que tiene sentido recién si se migran también las páginas públicas. Queda como opción de la fase 5.
- **Preact + signals.** Es la alternativa más cercana. `h()` mapea directo a JSX y el ecosistema React queda disponible vía `preact/compat`. Pierde contra Svelte en DX y mantenimiento: hooks y reglas de dependencias, y más código por componente.
- **Vanilla + mejoras.**
  - Tiene la mejor curva de migración (no hay nada que migrar) y el mejor tamaño.
  - Mantiene el problema de fondo de REF-01: framework propio, sin herramientas, mantenido por una persona.
  - Es la opción si el dueño prioriza no cambiar nada. En ese caso, la mejora mínima es extraer `signals`/`h`/`reconcile` a un paquete interno documentado y reemplazar `signals.ts` por `@preact/signals-core` (probado, ~1,6 KB).
- **Lit.**
  - Respeta "Web Components", pero suma poco sobre lo que ya hay: la reactividad de signals en Lit sigue en Labs (`@lit-labs/signals`, polyfill TC39).
  - El Shadow DOM complica el CSS global de tokens y la CSP (estilos adoptados).
- **Solid 2.** Tiene excelente rendimiento, pero la 2.0 es reciente (eliminó `createResource`, `batch` y `startTransition`, entre otros). El ecosistema es chico. Hay señales contradictorias sobre SolidStart: npm muestra `@solidjs/start` 2.2.5 publicado el 2026-12-08, y una fuente secundaria lo da por retirado (no verificado). Es riesgo de longevidad.
- **React 19 / Next.** Tiene el mejor ecosistema y la mejor testabilidad, pero suma el runtime más pesado y la curva de migración más larga. Next empuja a SSR con servidor Node, que no encaja con el hosting estático y la CSP por hashes.
- **Vue 3 / Nuxt.** Es sólida, pero Vapor (sin VDOM) sigue en 3.6 RC, y la migración de `h()` a SFC es más larga que a Svelte.
- **Qwik.** El repo ya lo evaluó y lo descartó (`QWIK-EVALUATION.md`). `@qwik.dev/core` 2.0 sigue en RC, y su ventaja (resumability) no ataca el cuello real, que es el check de Keycloak. Sigue siendo no.
- **Leptos (Rust/WASM).**
  - El binario WASM más el glue suelen superar el JS actual en la primera carga.
  - Interop con Leaflet y Keycloak por FFI.
  - Reescritura total.
  - No se justifica para una app de formularios y mapas.
- **Flutter web.**
  - Renderiza en un canvas único.
  - La semántica de accesibilidad está apagada por defecto ("For performance reasons… not on by default").
  - Bundle de varios MB.
  - No hay SEO para las páginas públicas.

  Es no categórico para TPlan: https://docs.flutter.dev/ui/accessibility-and-internationalization/accessibility

#### Recomendación

Adoptar **Svelte 5 como capa de componentes dentro del MPA Vite actual**. No se cambia el router, el hosting, la CSP ni el auth. SvelteKit se decide al final y con datos.

#### Plan de migración incremental (estrangulador por vista)

| Fase | Qué | Criterio de salida | Esfuerzo |
|---|---|---|---|
| 0. Spike | Agregar `@sveltejs/vite-plugin-svelte` al `vite.config.ts` actual; portar `chipGroup` (de paso arregla REF-06); verificar que `cspPlugin` no necesite `unsafe-inline` (Svelte no inyecta `<style>` en runtime si se compila con `css: 'external'`); Vitest + `@testing-library/svelte`; medir el delta de bundle | CSP intacta, tests verdes, delta ≤5 KB gzip | 1 a 2 semanas |
| 1. Primitivas | `Sheet`, `Chip`, `Field`, `Toast/Snackbar`, `Button`, `Icon` como componentes Svelte, más el adaptador `mountIsland` (REF-01). Las páginas imperativas los montan | Las primitivas viejas quedan marcadas como deprecadas; el ratchet impide usos nuevos | 2 semanas |
| 2. Páginas chicas | `profile`, después `dashboard` + `tripCards` + creación de viaje rediseñada (REF-03) | Paridad de tests e2e; presupuesto igual o menor | 2 a 3 semanas |
| 3. Editor | Vistas de `trip-edit`: `store.ts` pasa a `.svelte.ts` con runes; `h()`+`reconcile` pasan a `{#each}`; banco de ideas (REF-04) ya en Svelte | Editor ≤150 KB gzip inicial (REF-02); INP p75 ≤200 ms medido | 3 a 5 semanas |
| 4. Detalle de viaje y planificador IA | `tripDetail.ts` (1986 líneas) y `aiPlanner.ts` (1752 líneas), partidos en componentes | Ningún archivo de vista >400 líneas | 2 a 3 semanas |
| 5. Decisión de shell | Una de dos: (a) seguir con MPA + `appRouter`; (b) SvelteKit con `adapter-static` para el área de app (router en cliente, que elimina `appRouter` y el check por documento) + páginas públicas prerenderizadas, con las ciudades generadas desde datos (REF-07). Elegir con medición | ADR escrito | 1 semana de decisión; (b) suma 2 a 3 semanas |

**Total:** 10 a 16 semanas-persona con ayuda de agentes. Sin la opción 5(b), unas 10 a 13.

**Qué no se migra** (queda en TS agnóstico de framework):

- `auth/keycloak.ts`, `auth/crossTab.ts`
- `saveQueue`, `changeQueue`, el modelo y la API client
- i18n
- service worker
- plugins de build (`cspPlugin`, `mobileMeta`, `speculationRules`, `todayManifest`)
- `motion.ts`
- `vectorBasemap.ts` y la capa Leaflet/MapLibre, envuelta por un componente delgado `<MapView>`

**Reglas del estrangulador:**

- Todo código nuevo de UI va en Svelte desde la fase 1.
- Un ratchet cuenta usos de `h(` y `document.getElementById` en `src/pages` y solo permite que bajen.
- Cada fase se mergea sola y se puede revertir.

### D. Backend y base de datos (versión corta)

**Backend: se queda Hono sobre Node.**

- Hono es liviano, tiene tipado de rutas, middleware maduro y ya está escrito (unas 18.700 líneas) con 90 % de cobertura.
- Ni Fastify 5.12 ni Elysia 1.4 (Bun) justifican una reescritura.
- Plan:
  1. Retirar el runtime dual Workers/Node (ya señalado en el informe anterior): un solo target Node 24 LTS.
  2. Subir a Hono 5 en una rama con un período de convivencia de cookies. Como las cookies firmadas de v4 no validan en v5, hay que hacer una de dos:
     - verificar primero con la lógica v4 y reemitir con la v5
     - aceptar un re-login forzado
  3. Sumar `c.req.json()` tipado con zod en cada handler, porque v5 devuelve `unknown`.
  4. Fuente de las notas de v5: https://newreleases.io/project/github/honojs/hono/release/v5.0.0
- Go (por ejemplo para un servicio aislado de parseo de reservas o de optimización de rutas) es razonable solo como servicio lateral opcional, si al dueño le sirve para practicar. No aporta al producto por sí mismo.

**Base de datos: sí a Postgres, se queda.**

- Es relacional (viajes, días, actividades, miembros) con 24 tablas y 36 migraciones Drizzle.
- Postgres 16 funciona, pero conviene subir a 17 o 18. PG18 salió el 2025-09-25 y trae:
  - `uuidv7()` nativo, con claves ordenables por tiempo y mejor localidad de índice que v4
  - I/O asíncrono
  - columnas generadas virtuales
  - skip scan en índices B-tree
  - autenticación OAuth (ver Innovación)

  Fuente: https://www.postgresql.org/about/news/postgresql-18-released-3142/
- Las portadas en `bytea` ya están reportadas (B5): moverlas a almacenamiento de objetos.
- No hace falta NoSQL ni una base vectorial. Si aparece búsqueda semántica de lugares, alcanza con `pgvector`.

### E. North Star (una página)

**Visión.** TPlan es el lugar donde un viaje pasa de idea a recuerdo sin cambiar de app. Es calmo cuando no hace falta y preciso cuando sí.

**Principios:**

1. **Recolectar antes de decidir.** Guardar algo nunca exige elegir un día (banco de ideas). Base: Hick, Zeigarnik.
2. **El sistema hace la aritmética.** Tiempos, rutas, husos horarios, presupuesto y división de gastos los calcula TPlan, nunca el usuario. Base: ley de Tesler.
3. **Tipear le gana a tocar.** Todo campo acepta lenguaje natural ("mañana 9am", "3 noches", "#Kioto"), y todo reconocimiento se deshace con un toque. Base: Fitts, tolerancia a errores.
4. **Deshacer en lugar de preguntar.** Ninguna acción reversible pide confirmación. Base: Nielsen #3.
5. **Funciona sin red.** El viaje entero está en el teléfono; la red solo sincroniza. Base: calm tech.
6. **Contenido primero, interfaz en la periferia.** Controles mínimos, un solo acento, y lo próximo arriba. Base: Liquid Glass, M3 claridad.
7. **Instantáneo o con avance visible.** Responder en menos de 100 ms y nunca dejar un spinner sin contexto. Base: Doherty, INP.
8. **Accesible por construcción.** WCAG 2.2 AA como piso, el estado nunca solo por color y teclado completo.

**Los cinco momentos ideales:**

| Momento | Hoy | Ideal |
|---|---|---|
| **Inspirarse** | Landing con demo de Japón y páginas de ciudad estáticas | "¿A dónde?" con guías curadas por destino (P-13) y "Guardar" de un toque al banco de ideas, desde la guía o pegando un enlace o una lista de Google Maps. Sin cuenta hasta que haga falta |
| **Planificar** | Formulario con el nombre primero; asignación por día obligatoria | Destino → duración → listo, con el nombre automático (REF-03). Las ideas se arrastran a días; "Optimizar día" con deshacer (P-02); IA opcional que propone un borrador visible y editable (UI generativa acotada a componentes propios) |
| **Ajustar** | Editor con deshacer y estado de guardado | Quick Add en lenguaje natural (P-20), Cmd/Ctrl+K con acciones (P-15), y votación y comentarios con compañeros de viaje (P-08) |
| **Viajar** | Vista "hoy" y viaje offline | "Ahora y lo próximo" en la pantalla de bloqueo (notificación silenciosa), tiempo hasta la próxima parada según ubicación, reservas importadas a mano o por mail con su código a un toque (P-05, P-06), y todo funcionando en modo avión |
| **Recordar** | No existe | Al volver: resumen automático (mapa recorrido, días, fotos opcionales, gasto total por persona) y "duplicar como plantilla" o "compartir como guía". El final memorable cierra el ciclo (pico-final) y alimenta la inspiración de otros |

---

## Innovación

Cada idea incluye su base teórica, cómo aplica a TPlan, un primer experimento acotado y el riesgo.

### 1. UI generativa acotada (A2UI)

- **Base:**
  - Google Research presentó Generative UI el 2025-11-18 (Gemini 3 Pro). En sus evaluaciones, los sitios hechos por expertos fueron los preferidos y la UI generativa quedó cerca, pero la generación "can sometimes take a minute or more": https://research.google/blog/generative-ui-a-rich-custom-visual-interactive-user-experience-for-any-prompt/
  - A2UI 1.0 (Google, 2026-11-11) es un protocolo estable donde el agente solo puede ubicar componentes registrados por la app, con renderizadores para React, Angular, Lit, Flutter, SwiftUI y Compose: https://a2ui.org/
- **Aplicación:** el planificador IA hoy devuelve texto y tarjetas fijas. Podría devolver una composición de componentes propios (tarjeta de día, comparación de hoteles, selector de barrio), siempre dentro del sistema de diseño y de la CSP, porque no hay HTML arbitrario.
- **Primer experimento:**
  - Definir un catálogo JSON de 5 componentes existentes.
  - Pedirle al modelo BYOK que responda "planificá 3 días en Lisboa" eligiendo de ese catálogo.
  - Renderizar con un intérprete de unas 100 líneas.
  - Comparar contra el flujo actual en tiempo hasta el primer día editable.
- **Riesgo:**
  - latencia (minutos en generación completa)
  - inconsistencia
  - dependencia de la clave del usuario

  Mitigación: streaming por componente y salida validada contra esquema.

### 2. Interfaces agénticas con control del usuario

- **Base:** NN/g, "Definition: AI agent" (2026-04-03), que dice que el agente actúa en nombre del usuario en varios pasos: https://www.nngroup.com/articles/ai-agent/. También la regla de Nielsen sobre control y libertad del usuario.
- **Aplicación:** tareas de varios pasos que hoy son manuales:
  - "Reorganizá el jueves para que no haya más de 30 min de traslado"
  - "Mové todo lo de lluvia al día de lluvia"

  El agente propone un diff visible (antes y después en el mapa) y el usuario aplica o deshace.
- **Primer experimento:** usar `changeQueue` (que ya existe) como formato de propuesta. El agente produce una lista de cambios, que se muestra como vista previa reversible. Medir tasa de aceptación.
- **Riesgo:** acciones no deseadas. Mitigación: nunca escribe sin vista previa, siempre con deshacer y con alcance limitado al viaje abierto.

### 3. Calm technology durante el viaje

- **Base:**
  - Weiser y Brown, "The Coming Age of Calm Technology" (1995).
  - Amber Case, *Calm Technology* (O'Reilly, 2015), con sus principios: "smallest possible amount of attention", "make use of the periphery", "work even when it fails" y "the right amount of technology is the minimum needed": https://calmtech.com/
- **Aplicación:** en el momento "viajar", TPlan debería informar en la periferia y no reclamar atención. Por ejemplo:
  - una notificación persistente silenciosa con "próximo: Fushimi Inari, 14:00, 25 min"
  - la pantalla "hoy" como widget
  - cero notificaciones de marketing
- **Primer experimento:**
  - Web Push con una sola notificación diaria configurable ("tu día de mañana") y otra 30 min antes de cada actividad con hora.
  - Medir tasa de desactivación: si supera el 20 %, es ruido.
  - En iOS, Web Push requiere PWA instalada (iOS ≥16.4).
- **Riesgo:**
  - fatiga de notificaciones
  - permisos negados para siempre si se piden mal

  Mitigación: pedir el permiso en contexto, recién al primer viaje con fechas.

### 4. Captura multimodal

- **Base:** checklist de NN/g, que pide usar cámara, voz y ubicación en móvil (https://www.nngroup.com/articles/mobile-input-checklist/), más la ley de Fitts (menos tipeo).
- **Aplicación:**
  - foto del cartel o del ticket → actividad o reserva
  - captura de pantalla de un post → lugar
  - nota de voz ("agregá ramen cerca del hotel el martes") → Quick Add
- **Primer experimento:** usar `<input type="file" accept="image/*" capture>` y mandar la imagen al modelo BYOK con un esquema de salida igual al de Quick Add. Usar 20 imágenes reales de reservas de prueba y medir el porcentaje de campos correctos.
- **Riesgo:**
  - privacidad: las imágenes pueden tener datos personales; procesar solo con la clave del usuario y no guardar la imagen
  - costo por llamada

### 5. Espacial y AR en viaje

- **Base:** la cognición espacial dice que la orientación en el mundo real es más fácil con referencias visuales que con mapas cenitales. Google Maps Live View es el patrón de referencia.
- **Aplicación:** limitada en la web. WebXR con AR no está disponible en Safari iOS, que es la mayoría del público viajero. Lo viable es "flecha y distancia" con `DeviceOrientationEvent` + geolocalización hacia la próxima parada.
- **Primer experimento:** una brújula a la próxima parada en la vista "hoy", detrás de un flag. Medir uso en un viaje real del dueño.
- **Riesgo:**
  - permisos de sensores en iOS
  - precisión de la brújula
  - consumo de batería

  Prioridad baja.

### 6. Personalización en el dispositivo

- **Base:** la privacidad por diseño y la ley de Doherty (sin ida y vuelta a la red).
- **Estado real:** la Prompt API de Chrome (Gemini Nano) está disponible en Chrome 148 de escritorio, pero no en Android ni iOS, y exige unos 22 GB de disco y GPU con más de 4 GB de VRAM o 16 GB de RAM: https://developer.chrome.com/docs/ai/prompt-api. Para un público móvil no es viable todavía.
- **Aplicación hoy, sin modelos:** heurísticas locales:
  - recordar el ritmo de cada usuario (cuántas actividades por día suele planear)
  - horarios habituales de comida
  - preferencias de transporte

  Con eso se ajustan sugerencias y valores por defecto, sin enviar nada al servidor.
- **Primer experimento:** un "ritmo sugerido" en el planificador calculado con los viajes anteriores del usuario, en el cliente.
- **Riesgo:** con pocos datos la personalización es ruido. Hay que mostrar siempre por qué se sugiere algo.

### 7. Local-first para colaboración

- **Base:** Kleppmann et al., "Local-first software" (Ink & Switch, 2019): https://www.inkandswitch.com/local-first/
- **Opciones actuales sobre Postgres:**
  - ElectricSQL (sync de shapes de Postgres)
  - Zero (Rocicorp)
  - PGlite (Postgres en WASM)
- **Aplicación:** resolvería de una sola vez tres cosas:
  - offline real con escritura
  - colaboración en tiempo real (P-03)
  - presencia

  Además puede reemplazar a mediano plazo a `saveQueue` y `changeQueue`.
- **Primer experimento:** sincronizar solo la tabla de actividades de un viaje con Electric en una rama descartable. Medir el tamaño del cliente y la latencia con dos navegadores editando a la vez.
- **Riesgo:**
  - complejidad nueva
  - permisos por fila que hay que replicar del backend
  - tamaño del cliente

  Hacerlo solo si la colaboración se confirma como prioridad.

### 8. Identidad: OAuth nativo de Postgres 18 y autorización para agentes

- **Base:**
  - PG18 suma autenticación OAuth en la base.
  - La especificación de autorización de MCP usa OAuth 2.1 y la metadata de recurso protegido (RFC 9728): https://modelcontextprotocol.io/specification/latest/basic/authorization
- **Aplicación:** TPlan ya tiene Keycloak. Exponer un servidor MCP de solo lectura ("mis viajes") protegido por el realm existente permitiría que el asistente del usuario consulte o proponga cambios con consentimiento explícito y alcances acotados. Es una conexión natural con la experiencia IAM del dueño (dato de la memoria del usuario).
- **Primer experimento:** un servidor MCP local con una sola herramienta `get_trip` y un client scope `trips:read` en Keycloak, sin tocar producción.
- **Riesgo:**
  - superficie de ataque nueva
  - los permisos de escritura requieren el mismo esquema de vista previa y deshacer que la idea 2

---

## Manifiesto de cobertura

**Leídos completos**

| Archivo | Líneas |
|---|---|
| brief común de la auditoría (no incluido) | (brief) |
| `README.md` | 125 |
| `package.json` | 25 |
| `frontend/package.json` | 49 |
| `backend/package.json` | 44 |
| `frontend/vite.config.ts` | 88 |
| `frontend/index.html` | 480 |
| `frontend/dashboard.html` | 201 |
| `frontend/trip.html` | 203 |
| `frontend/trip-edit.html` | 94 |
| `frontend/profile.html` | 125 |
| `frontend/recover.html` | 55 |
| `frontend/privacy.html` | 114 |
| `frontend/account-deleted.html` | 61 |
| `frontend/tokyo.html` | 71 |
| `frontend/hakone.html` (por diff contra tokyo) | 65 |
| `frontend/kyoto.html` (por diff) | 69 |
| `frontend/nagoya.html` (por diff) | 65 |
| `frontend/naoshima.html` (por diff) | 65 |
| `frontend/osaka.html` (por diff) | 67 |
| `frontend/takayama.html` (por diff) | 67 |
| `frontend/tokyo2.html` (por diff) | 65 |
| `frontend/src/pages/trip-edit/signals.ts` | 88 |
| `frontend/src/pages/trip-edit/ui/h.ts` | 126 |
| `frontend/src/pages/trip-edit/ui/reconcile.ts` | 70 |
| `frontend/src/modules/motion.ts` | 102 |
| `docs/design/QWIK-EVALUATION.md` | 146 |
| `docs/design/DESIGN-TOKENS.md` | 140 |
| `docs/practices/ui-standards.md` | 20 |
| `docs/practices/fluidity.md` | 29 |
| `docs/practices/mobile-lens.md` | 55 |
| `docs/design/TRIP-CREATION-UX.md` | 170 |
| `docs/design/mobile-ux-v2/research/02-leader-benchmark.md` | 167 |
| **Subtotal completos** | **3.311** |

**Leídos parcialmente**

| Archivo | Total | Leído |
|---|---|---|
| `docs/design/ux-redesign-v4/00-research-and-audit.md` | 278 | 35-120 (secciones 3 a 5) |
| `frontend/src/modules/appRouter.ts` | 361 | 1-80 |
| `frontend/src/pages/aiPlannerCards.ts` | 235 | 40-100 |
| `frontend/src/pages/aiPlanner.ts` | 1.752 | 270-300 |
| `frontend/src/modules/theme.ts` | 135 | 100-120 |
| `frontend/src/modules/countdown.ts` | 114 | 1-80 |
| `frontend/src/modules/vectorBasemap.ts` | 182 | encabezado (~30) |
| `frontend/build/mobileMetaPlugin.ts` | 100 | 1-30 y 55-85 |
| `frontend/src/styles/core.css` | 2.441 | 155-265 y 2055-2070 |
| `frontend/src/i18n/catalog/en/site.ts`, `src/data/itinerary.ts` | — | líneas puntuales (44 y 9) |
| `backend/src/middleware/security.ts`, `user.ts` | — | por búsqueda de `Cache-Control` |
| `frontend/dist/index.html` | — | preloads y speculation rules |

**Medidos sin leer línea por línea:**

- todo `frontend/dist/` (183 archivos JS, script (entorno de la auditoría, no incluido))
- conteos de `frontend/src`: 363 archivos TS fuera de tests y 57.119 líneas, más 9.092 de CSS; 316 archivos de test, 179 specs e2e y `backend/src` con 18.677 líneas
- búsquedas de presencia y ausencia de features en todo `frontend/src` (banco de ideas, optimización, notificaciones, realtime, paleta de comandos, Quick Add)

**Uso del entorno:**

- App en vivo con Playwright (iPhone 13 emulado, Chromium): landing, Tokio, dashboard y viaje sin sesión, más dashboard vacío, hoja de creación y diálogo IA con el usuario E2E de prueba.
- No se guardó ningún dato.
- Las teselas de OSM las bloquea el proxy del entorno, así que el mapa aparece sin imagen en las capturas.
- Capturas y scripts en (entorno de la auditoría, no incluido).

**Fuentes y verificación de enlaces:**

- Verificadas leyendo la página durante la investigación:
  - Wanderlog (ayuda y App Store), TripIt (App Store), Linear, Todoist, Things, Notion y Airbnb (noticia de Flexible)
  - Material (Wear benefits), Apple Liquid Glass y web.dev INP/bfcache
  - Svelte (`mount` y blog de View Transitions), configuración `csp` de SvelteKit y Flutter (accesibilidad apagada por defecto)
  - Google Research Generative UI, A2UI 1.0, Chrome Prompt API, notas de Hono 5 en newreleases.io, PostgreSQL 18 y MCP authorization
- El contenido de esas fuentes está verificado, pero varias rutas exactas (slugs) no se pudieron revalidar al final porque el proxy del entorno bloquea esos hosts. Conviene abrir cada enlace antes de citarlo hacia afuera:
  - nngroup.com (`ai-agent`, `mobile-input-checklist`, `web-form-design`)
  - research.google, a2ui.org, postgresql.org, docs.flutter.dev
  - calmtech.com, inkandswitch.com, support.apple.com
- El patrón mapa + lista de Airbnb (P-12) no tiene fuente primaria.

**Fuera de alcance, y por qué:**

- El resto de `frontend/src` (aproximadamente 56.000 líneas) y todo `backend/src` no se revisaron línea por línea: esta tarea es de marco de referencia y criterio, y otros agentes cubren la revisión por módulo (`frontend-pages.md`, `frontend-modules-a-l.md`, `frontend-modules-m-z.md`, `backend-db-auth.md`).
- No se leyeron `CLAUDE.md`, `AGENTS.md` ni `GEMINI.md`, que no hacían falta para el marco.
- No se reconstruyó `dist` para no afectar el `vite preview` compartido.
- Las métricas son de localhost y no reemplazan una medición en un dispositivo real (ítems 1 a 3 de la checklist).
